package admin

import (
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"

	"orangecheesepizza/bot/services"
)

// ListIntegrationInbox returns recent channel-ingestion rows (diagnostics).
func (h *AdminHandler) ListIntegrationInbox(c *gin.Context) {
	limit, _ := strconv.Atoi(c.Query("limit"))
	channel, _ := c.GetQuery("channel")
	rows, err := services.ListInbox(channel, c.Query("status"), limit)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"rows": rows})
}

// MarkIntegrationInbox sets an inbox row's terminal status after handling.
func (h *AdminHandler) MarkIntegrationInbox(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid id"})
		return
	}
	var req struct {
		Status string `json:"status"`
		Error  string `json:"error"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid JSON"})
		return
	}
	switch req.Status {
	case "processed", "failed", "dead":
	default:
		c.JSON(http.StatusBadRequest, gin.H{"error": "status must be processed, failed or dead"})
		return
	}
	if err := services.MarkInbox(id, req.Status, req.Error); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

// RefreshSalesDaily recomputes one day of the reporting read model.
func (h *AdminHandler) RefreshSalesDaily(c *gin.Context) {
	var req struct {
		Day string `json:"day"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid JSON"})
		return
	}
	if _, err := time.Parse("2006-01-02", req.Day); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "day must be YYYY-MM-DD"})
		return
	}
	rid, oid := c.GetInt("restaurantID"), c.GetInt("outletID")
	if err := services.RefreshDailySales(rid, oid, req.Day); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "refresh_sales_daily", "daily sales read model refreshed", map[string]any{"day": req.Day})
	c.JSON(http.StatusOK, gin.H{"ok": true})
}
