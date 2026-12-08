package handlers

import (
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	"orangecheesepizza/bot/services"
)

// SyncHandler exposes device-facing offline-sync endpoints (Phase 2).
// Devices authenticate with the per-device token issued at pairing time.
type SyncHandler struct{}

func NewSyncHandler() *SyncHandler { return &SyncHandler{} }

// DeviceAuth resolves X-Device-Token to a paired device and stashes it in context.
func (h *SyncHandler) DeviceAuth() gin.HandlerFunc {
	return func(c *gin.Context) {
		dev, err := services.AuthenticateDeviceToken(c.GetHeader("X-Device-Token"))
		if err != nil {
			c.JSON(http.StatusUnauthorized, gin.H{"error": "invalid device token"})
			c.Abort()
			return
		}
		if dev.Locked {
			c.JSON(http.StatusForbidden, gin.H{"error": "device locked by administrator"})
			c.Abort()
			return
		}
		c.Set("device", dev)
		c.Next()
	}
}

func deviceFrom(c *gin.Context) services.Device {
	if v, ok := c.Get("device"); ok {
		if d, ok := v.(services.Device); ok {
			return d
		}
	}
	return services.Device{}
}

// Pair exchanges a pairing code for a device token (called once per device).
func (h *SyncHandler) Pair(c *gin.Context) {
	var req struct {
		Code string `json:"code"`
		Name string `json:"name"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.Code == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "code is required"})
		return
	}
	dev, token, err := services.ExchangePairingCode(req.Code, req.Name)
	if err != nil {
		c.JSON(http.StatusUnauthorized, gin.H{"error": "invalid pairing code"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"device": dev, "token": token})
}

// Batch applies a device's queued offline ops idempotently.
func (h *SyncHandler) Batch(c *gin.Context) {
	dev := deviceFrom(c)
	var req struct {
		Ops []services.SyncOp `json:"ops"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid batch"})
		return
	}
	if len(req.Ops) > 500 {
		c.JSON(http.StatusRequestEntityTooLarge, gin.H{"error": "batch too large (max 500 ops)"})
		return
	}
	if !services.OfflineSyncEnabled(dev.RestaurantID) {
		c.JSON(http.StatusForbidden, gin.H{"error": "offline sync is not enabled for this restaurant"})
		return
	}
	results, err := services.ApplySyncBatch(dev, req.Ops)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "sync failed"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"results": results})
}

// Pull returns domain events after the client's cursor for delta sync.
func (h *SyncHandler) Pull(c *gin.Context) {
	dev := deviceFrom(c)
	afterID, _ := strconv.ParseInt(c.Query("cursor"), 10, 64)
	limit, _ := strconv.Atoi(c.Query("limit"))
	events, next, err := services.PullDomainEvents(dev.RestaurantID, dev.OutletID, afterID, limit)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "pull failed"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"events": events, "next_cursor": next})
}

// Heartbeat stamps device liveness and accepts its catalog version.
func (h *SyncHandler) Heartbeat(c *gin.Context) {
	dev := deviceFrom(c)
	var req struct {
		CatalogVersion int64 `json:"catalog_version"`
	}
	_ = c.ShouldBindJSON(&req)
	if err := services.HeartbeatDevice(dev.ID, req.CatalogVersion); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "heartbeat failed"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true, "locked": dev.Locked})
}
