package admin

import (
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	"orangecheesepizza/bot/services"
)

// CreatePairingCode issues a 10-minute pairing code for a POS device.
func (h *AdminHandler) CreatePairingCode(c *gin.Context) {
	restaurantID := c.GetInt("restaurantID")
	outletID := c.GetInt("outletID")
	code, err := services.CreatePairingCode(restaurantID, outletID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "create_device_pairing", "pairing code issued", map[string]any{"restaurant_id": restaurantID, "outlet_id": outletID})
	c.JSON(http.StatusCreated, gin.H{"code": code, "expires_in_seconds": 600})
}

// ListDevices returns paired devices for the caller's restaurant.
func (h *AdminHandler) ListDevices(c *gin.Context) {
	devices, err := services.ListDevices(c.GetInt("restaurantID"), c.GetInt("outletID"))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"devices": devices})
}

// RevokeDevice permanently disables a device token.
func (h *AdminHandler) RevokeDevice(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid id"})
		return
	}
	if err := services.RevokeDevice(id, c.GetInt("restaurantID")); err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "device not found"})
		return
	}
	auditLog(c, "revoke_device", "device revoked", map[string]any{"device_id": id})
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

// LockDevice toggles the remote lock enforced at next sync/heartbeat.
func (h *AdminHandler) LockDevice(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid id"})
		return
	}
	var req struct {
		Locked bool `json:"locked"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid JSON"})
		return
	}
	if err := services.SetDeviceLocked(id, c.GetInt("restaurantID"), req.Locked); err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "device not found"})
		return
	}
	auditLog(c, "lock_device", "device lock changed", map[string]any{"device_id": id, "locked": req.Locked})
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

// ListFeatureFlags returns all tenant flags.
func (h *AdminHandler) ListFeatureFlags(c *gin.Context) {
	flags, err := services.ListFeatureFlags(c.GetInt("restaurantID"))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"flags": flags})
}

// SetFeatureFlag upserts one tenant flag (e.g. offline_sync rollout gate).
func (h *AdminHandler) SetFeatureFlag(c *gin.Context) {
	var req struct {
		Key     string `json:"key"`
		Enabled bool   `json:"enabled"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.Key == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "key is required"})
		return
	}
	if err := services.SetFeatureFlag(c.GetInt("restaurantID"), req.Key, req.Enabled); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "set_feature_flag", "feature flag changed", map[string]any{"key": req.Key, "enabled": req.Enabled})
	c.JSON(http.StatusOK, gin.H{"ok": true})
}
