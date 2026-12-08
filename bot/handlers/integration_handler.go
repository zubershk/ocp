package handlers

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"

	"github.com/gin-gonic/gin"

	"orangecheesepizza/bot/services"
)

// IntegrationHandler ingests external-channel webhooks (Phase 5) into the
// idempotent inbox. Signature: hex HMAC-SHA256 of the raw body in the
// X-Signature header, keyed by INTEGRATION_<CHANNEL>_SECRET (fail-closed).
type IntegrationHandler struct{}

func NewIntegrationHandler() *IntegrationHandler { return &IntegrationHandler{} }

func channelSecret(channel string) string {
	key := "INTEGRATION_" + strings.ToUpper(strings.ReplaceAll(channel, "-", "_")) + "_SECRET"
	return os.Getenv(key)
}

func verifyHMAC(secret string, body []byte, sig string) bool {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	expected := hex.EncodeToString(mac.Sum(nil))
	return hmac.Equal([]byte(strings.ToLower(sig)), []byte(expected))
}

func externalIDOf(body []byte) string {
	dec := json.NewDecoder(strings.NewReader(string(body)))
	dec.UseNumber()
	var m map[string]any
	if err := dec.Decode(&m); err != nil {
		return ""
	}
	for _, k := range []string{"external_id", "id", "order_id"} {
		switch v := m[k].(type) {
		case string:
			if v != "" {
				return v
			}
		case json.Number:
			// Preserve the exact digits (no float64 exponent mangling).
			return v.String()
		}
	}
	return ""
}

// HandleWebhook verifies, dedupes and stores one channel payload (202).
func (h *IntegrationHandler) HandleWebhook(c *gin.Context) {
	channel := c.Param("channel")
	secret := channelSecret(channel)
	if secret == "" {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "channel not configured"})
		return
	}
	body, err := io.ReadAll(io.LimitReader(c.Request.Body, 1<<20))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "unreadable body"})
		return
	}
	if !verifyHMAC(secret, body, c.GetHeader("X-Signature")) {
		c.JSON(http.StatusUnauthorized, gin.H{"error": "invalid signature"})
		return
	}
	externalID := externalIDOf(body)
	if externalID == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "missing external_id"})
		return
	}
	duplicate, err := services.RecordInbox(channel, externalID, body)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "ingest failed"})
		return
	}
	c.JSON(http.StatusAccepted, gin.H{"accepted": true, "duplicate": duplicate})
}
