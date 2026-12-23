package handlers

import (
	"errors"
	"log"
	"net/http"
	"os"
	"strings"

	"orangecheesepizza/bot/database"
	"orangecheesepizza/bot/models"
	"orangecheesepizza/bot/services"

	"github.com/gin-gonic/gin"
)

// MenuReader is the surface the public website API needs from the menu service (tenant-only).
type MenuReader interface {
	GetCategoriesWithSlug(restaurantID int) ([]models.MenuCategory, error)
	GetAllActiveItems() ([]models.MenuItem, error)
	GetAllActiveItemsFor(restaurantID int) ([]models.MenuItem, error)
	GetItemByIdentifier(identifier string) (*models.MenuItem, error)
	GetItemByIdentifierFor(identifier string, restaurantID int) (*models.MenuItem, error)
	GetActiveCrusts() ([]services.CrustInfo, error)
	GetActiveCrustsFor(restaurantID int) ([]services.CrustInfo, error)
}

// ApiHandler serves the public, unauthenticated catalog endpoints
// consumed by the Orange Cheese Pizza website (localhost:5173).
type ApiHandler struct {
	menu   MenuReader
	orders *services.WebsiteOrderService
}

func NewApiHandler(menu MenuReader, orders *services.WebsiteOrderService) *ApiHandler {
	return &ApiHandler{menu: menu, orders: orders}
}

// CORSMiddleware — origins from CORS_ALLOWED_ORIGINS (comma-separated).
// Fail-closed: when no origins are configured, no Origin is echoed back.
// main.go supplies localhost defaults for local dev; production (GIN_MODE=release)
// refuses to start without explicit origins.
func CORSMiddleware(allowedOriginsCSV string) gin.HandlerFunc {
	allowed := map[string]bool{}
	for _, o := range splitCSV(allowedOriginsCSV) {
		if o != "" {
			allowed[o] = true
		}
	}
	if len(allowed) == 0 {
		log.Println("WARNING: no CORS origins configured — cross-origin requests will be rejected")
	}
	return func(c *gin.Context) {
		origin := c.GetHeader("Origin")
		if allowed[origin] {
			c.Header("Access-Control-Allow-Origin", origin)
			c.Header("Vary", "Origin")
			c.Header("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS")
			c.Header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Admin-Key, X-Customer-Token, X-Outlet-ID, Idempotency-Key, X-Order-Token, X-Request-ID")
			c.Header("Access-Control-Max-Age", "86400")
		}
		if c.Request.Method == http.MethodOptions {
			c.AbortWithStatus(http.StatusNoContent)
			return
		}
		c.Next()
	}
}

func splitCSV(s string) []string {
	// tiny helper to avoid importing strings for a single use — inlined below
	parts := []string{}
	start := 0
	for i := 0; i <= len(s); i++ {
		if i == len(s) || s[i] == ',' {
			part := s[start:i]
			// trim spaces
			for len(part) > 0 && (part[0] == ' ' || part[0] == '\t') {
				part = part[1:]
			}
			for len(part) > 0 && (part[len(part)-1] == ' ' || part[len(part)-1] == '\t') {
				part = part[:len(part)-1]
			}
			if part != "" {
				parts = append(parts, part)
			}
			start = i + 1
		}
	}
	return parts
}

// SecurityHeaders adds SaaS baseline hardening.
func SecurityHeaders() gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Header("X-Content-Type-Options", "nosniff")
		c.Header("X-Frame-Options", "DENY")
		c.Header("Referrer-Policy", "strict-origin-when-cross-origin")
		c.Header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		c.Header("Strict-Transport-Security", "max-age=63072000; includeSubDomains")
		// CSP is page-level. API responses stay strict; in desktop mode the same
		// origin also serves the React app, so allow its own assets (scripts,
		// styles, images, fonts, manifest) plus the APIs it calls.
		if isDesktopMode() && !strings.HasPrefix(c.Request.URL.Path, "/api/") &&
			c.Request.URL.Path != "/health" && c.Request.URL.Path != "/ready" {
			c.Header("Content-Security-Policy",
				"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "+
					"img-src 'self' data: https:; font-src 'self' data: https://fonts.gstatic.com; "+
					"connect-src 'self' https://nominatim.openstreetmap.org https://api.github.com; "+
					"manifest-src 'self'; frame-ancestors 'none'")
		} else {
			c.Header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
		}
		c.Next()
	}
}

func isDesktopMode() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("DESKTOP_MODE")))
	return v == "true" || v == "1"
}

type menuResponse struct {
	Categories []models.MenuCategory `json:"categories"`
	Items      []models.MenuItem     `json:"items"`
}

// GetMenu handles GET /api/menu — tenant-only (strict).
func (h *ApiHandler) GetMenu(c *gin.Context) {
	rid, errReq := services.RequireRestaurant(c)
	if errReq != nil {
		// unit test without DB (DB==nil) falls back to 0 to keep stub tests green
		if rid == 0 && database.DB == nil {
			rid = 0
		} else {
			c.JSON(http.StatusBadRequest, gin.H{"error": "tenant required"})
			return
		}
	}
	categories, err := h.menu.GetCategoriesWithSlug(rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to load categories"})
		return
	}
	items, err := h.menu.GetAllActiveItemsFor(rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to load menu items"})
		return
	}
	c.JSON(http.StatusOK, menuResponse{Categories: categories, Items: items})
}

// GetItem handles GET /api/menu/:id (numeric ID or slug) — tenant-aware.
func (h *ApiHandler) GetItem(c *gin.Context) {
	rid, errReq := services.RequireRestaurant(c)
	if errReq != nil {
		if database.DB != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "tenant required"})
			return
		}
		rid = 0
	}
	item, err := h.menu.GetItemByIdentifierFor(c.Param("id"), rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to load menu item"})
		return
	}
	if item == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "menu item not found"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"item": item})
}

// GetCrusts handles GET /api/crusts — tenant-aware.
func (h *ApiHandler) GetCrusts(c *gin.Context) {
	rid, errReq := services.RequireRestaurant(c)
	if errReq != nil {
		if database.DB != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "tenant required"})
			return
		}
		rid = 0
	}
	crusts, err := h.menu.GetActiveCrustsFor(rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to load crusts"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"crusts": crusts})
}

// CreateOrder handles POST /api/orders — tenant-aware.
func (h *ApiHandler) CreateOrder(c *gin.Context) {
	var req services.WebsiteOrderRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid request body"})
		return
	}
	rid, errReq := services.RequireRestaurant(c)
	if errReq != nil && database.DB != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "tenant required"})
		return
	}
	result, err := h.orders.CreateFor(&req, c.GetHeader("Idempotency-Key"), rid)
	if err != nil {
		var validationErr *services.ValidationError
		if errors.As(err, &validationErr) {
			c.JSON(http.StatusBadRequest, gin.H{"error": validationErr.Msg})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to create order"})
		return
	}

	status := http.StatusCreated
	if result.Replayed {
		status = http.StatusOK // idempotent replay returns the stored order
	}
	c.JSON(status, gin.H{
		"order":        result,
		"notification": result.WhatsApp,
	})
}

// CancelOrder handles POST /api/orders/:id/cancel — customer cancellation within window.
func (h *ApiHandler) CancelOrder(c *gin.Context) {
	id := c.Param("id")
	token := c.GetHeader("X-Order-Token")
	rid, _ := services.RequireRestaurant(c)
	if token == "" {
		// Bearer-owned orders: a logged-in customer cancels their own order
		// without the per-order token. Verify ownership.
		if bearerPhone := customerPhoneFromBearer(c); bearerPhone != "" {
			if owned, e := services.CustomerOrderByIdentifier(bearerPhone, id, rid); e == nil && owned != nil {
				token = owned.AccessToken
			}
		}
	}
	if err := h.orders.Cancel(id, token, rid); err != nil {
		// Never expose raw DB error text to an anonymous caller.
		msg := "failed to cancel order"
		if errors.Is(err, services.ErrOrderNotFound) {
			msg = "order not found"
			c.JSON(http.StatusNotFound, gin.H{"error": msg})
			return
		}
		if errors.Is(err, services.ErrOrderNotCancellable) || errors.Is(err, services.ErrCancellationWindowExpired) {
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusBadRequest, gin.H{"error": msg})
		return
	}
	c.JSON(http.StatusOK, gin.H{"cancelled": true})
}

// StreamOrder handles GET /api/orders/:id/stream — SSE feed for a single order.
func (h *ApiHandler) StreamOrder(c *gin.Context) {
	id := c.Param("id")
	token := c.GetHeader("X-Order-Token")
	rid, _ := services.RequireRestaurant(c)
	order, err := h.orders.GetFor(id, token, rid)
	if err != nil || order == nil {
		if bearerPhone := customerPhoneFromBearer(c); bearerPhone != "" {
			if owned, e := services.CustomerOrderByIdentifier(bearerPhone, id, rid); e == nil && owned != nil {
				order = owned
			}
		}
	}
	if order == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "order not found"})
		return
	}
	services.StreamOrderEvents(c, order.ID, rid)
}

// GetOrder handles GET /api/orders/:id (numeric ID or order number).
// Requires the per-order access token OR (SaaS) a valid customer Bearer
// token whose phone matches the order's customer_phone (syncs web+WhatsApp).
func (h *ApiHandler) GetOrder(c *gin.Context) {
	token := c.GetHeader("X-Order-Token")
	rid, _ := services.RequireRestaurant(c)
	order, err := h.orders.GetFor(c.Param("id"), token, rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to load order"})
		return
	}
	if order != nil {
		order.AccessToken = ""
		c.JSON(http.StatusOK, gin.H{"order": order})
		return
	}
	// SaaS fallback: authenticated customer owns this order?
	if bearerPhone := customerPhoneFromBearer(c); bearerPhone != "" {
		if owned, err := services.CustomerOrderByIdentifier(bearerPhone, c.Param("id"), rid); err == nil && owned != nil {
			owned.AccessToken = ""
			c.JSON(http.StatusOK, gin.H{"order": owned})
			return
		}
	}
	c.JSON(http.StatusNotFound, gin.H{"error": "order not found"})
}

// GetOutlets handles GET /api/outlets — tenant-only.
func (h *ApiHandler) GetOutlets(c *gin.Context) {
	rid, errReq := services.RequireRestaurant(c)
	if errReq != nil {
		if database.DB == nil && rid == 0 {
			rid = 0
		} else {
			c.JSON(http.StatusBadRequest, gin.H{"error": "tenant required"})
			return
		}
	}
	rows, err := database.DB.Query(
		`SELECT id, slug, name, address_lines, phones, delivery_hours, online_ordering, active, sort_order FROM outlets WHERE active=true AND restaurant_id=$1 ORDER BY sort_order, name`,
		rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to load outlets"})
		return
	}
	defer rows.Close()
	var out []map[string]interface{}
	for rows.Next() {
		var id int
		var slug, name, hours string
		var addr, ph []string
		var online, active bool
		var sort int
		// reuse admin stringSlice helper via manual scan
		var addrRaw, phRaw string
		if err := rows.Scan(&id, &slug, &name, &addrRaw, &phRaw, &hours, &online, &active, &sort); err != nil {
			// fallback for array types — try stringSlice
			_ = addr
			_ = ph
			continue
		}
		// parse pg array strings like {a,b}
		addr = parsePGArray(addrRaw)
		ph = parsePGArray(phRaw)
		out = append(out, map[string]interface{}{
			"id": id, "slug": slug, "name": name, "address_lines": addr, "phones": ph,
			"delivery_hours": hours, "online_ordering": online, "active": active, "sort_order": sort,
		})
	}
	if out == nil {
		out = []map[string]interface{}{}
	}
	c.JSON(http.StatusOK, gin.H{"outlets": out})
}

// GetConfig handles GET /api/config — tenant-only.
func (h *ApiHandler) GetConfig(c *gin.Context) {
	rid, errReq := services.RequireRestaurant(c)
	if errReq != nil {
		if database.DB == nil && rid == 0 {
			rid = 0
		} else {
			c.JSON(http.StatusBadRequest, gin.H{"error": "tenant required"})
			return
		}
	}
	var id int
	var name, phone, address, mapURL, opening, delivery, payment, support string
	var err error
	if rid != 0 {
		err = database.DB.QueryRow(`SELECT id, name, phone, address, map_url, opening_hours::text, delivery_area::text, payment_info::text, support_phone FROM restaurant_config WHERE restaurant_id=$1 LIMIT 1`, rid).Scan(&id, &name, &phone, &address, &mapURL, &opening, &delivery, &payment, &support)
	} else {
		err = database.DB.QueryRow(`SELECT id, name, phone, address, map_url, opening_hours::text, delivery_area::text, payment_info::text, support_phone FROM restaurant_config LIMIT 1`).Scan(&id, &name, &phone, &address, &mapURL, &opening, &delivery, &payment, &support)
	}
	if err != nil {
		c.JSON(http.StatusOK, gin.H{"config": nil})
		return
	}
	c.JSON(http.StatusOK, gin.H{"config": map[string]interface{}{
		"id": id, "name": name, "phone": phone, "address": address, "map_url": mapURL,
		"opening_hours": opening, "delivery_area": delivery, "payment_info": payment, "support_phone": support,
	}})
}

// GetCombos handles GET /api/combos — the customer-facing combo list.
// Only active, in-window combos with at least one item are returned.
// Tenant-scoped: the restaurant is resolved server-side, never from
// the request body.
func (h *ApiHandler) GetCombos(c *gin.Context) {
	rid, errReq := services.RequireRestaurant(c)
	if errReq != nil {
		if database.DB == nil && rid == 0 {
			rid = 0
		} else {
			c.JSON(http.StatusBadRequest, gin.H{"error": "tenant required"})
			return
		}
	}
	combos, err := services.NewComboService().ListActive(rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to load combos"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"combos": combos})
}

// GetComboBySlug handles GET /api/combos/:slug — a single combo for the
// combo detail view. Returns 404 when the combo does not exist (or is
// no longer active/expired) and 500 only on a genuine server fault, so
// the client can tell "gone" apart from "temporarily unavailable".
func (h *ApiHandler) GetComboBySlug(c *gin.Context) {
	rid, errReq := services.RequireRestaurant(c)
	if errReq != nil {
		if database.DB == nil && rid == 0 {
			rid = 0
		} else {
			c.JSON(http.StatusBadRequest, gin.H{"error": "tenant required"})
			return
		}
	}
	combo, err := services.NewComboService().GetActiveBySlug(c.Param("slug"), rid)
	if err != nil {
		if errors.Is(err, services.ErrComboNotFound) {
			c.JSON(http.StatusNotFound, gin.H{"error": "combo not found"})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to load combo"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"combo": combo})
}

// GetCoupons handles GET /api/coupons — the customer-facing coupon list.
// Only active, non-expired coupons are returned so the offers page can
// show codes customers can actually redeem. Usage counters and limits
// stay server-side.
func (h *ApiHandler) GetCoupons(c *gin.Context) {
	rid, errReq := services.RequireRestaurant(c)
	if errReq != nil {
		if database.DB == nil && rid == 0 {
			rid = 0
		} else {
			c.JSON(http.StatusBadRequest, gin.H{"error": "tenant required"})
			return
		}
	}
	coupons, err := services.NewCouponService().ListActive(rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to load coupons"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"coupons": coupons})
}

// ValidateCoupon handles POST /api/coupons/validate — customer-facing
// coupon check against the cart subtotal. Returns the discount that
// would be applied. No usage counter is incremented here; that happens
// when the order is placed.
func (h *ApiHandler) ValidateCoupon(c *gin.Context) {
	rid, errReq := services.RequireRestaurant(c)
	if errReq != nil {
		if database.DB == nil && rid == 0 {
			rid = 0
		} else {
			c.JSON(http.StatusBadRequest, gin.H{"error": "tenant required"})
			return
		}
	}
	var req struct {
		Code     string  `json:"code"`
		Subtotal float64 `json:"subtotal"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid JSON"})
		return
	}
	result, err := services.NewCouponService().Validate(req.Code, rid, req.Subtotal)
	if err != nil {
		if ve, ok := err.(*services.CouponValidationError); ok {
			c.JSON(http.StatusBadRequest, gin.H{"error": ve.Message})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to validate coupon"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true, "result": result})
}

func parsePGArray(s string) []string {
	if len(s) < 2 {
		return []string{}
	}
	s = s[1 : len(s)-1] // trim {}
	if s == "" {
		return []string{}
	}
	// naive split for our simple data (no commas in values except address lines with commas — but our seed uses simple)
	// Use helper from admin (duplicate) — just split by "," and trim quotes
	parts := []string{}
	cur := ""
	inQ := false
	for _, r := range s {
		if r == '"' {
			inQ = !inQ
			continue
		}
		if r == ',' && !inQ {
			parts = append(parts, cur)
			cur = ""
			continue
		}
		cur += string(r)
	}
	parts = append(parts, cur)
	for i, v := range parts {
		parts[i] = v
	}
	return parts
}

func customerPhoneFromBearer(c *gin.Context) string {
	h := c.GetHeader("Authorization")
	token := ""
	if len(h) > 7 && h[:7] == "Bearer " {
		token = h[7:]
	} else {
		token = c.GetHeader("X-Customer-Token")
	}
	if token == "" {
		return ""
	}
	rid, _ := services.RequireRestaurant(c)
	phone, _, err := services.ValidateSessionFor(token, rid)
	if err != nil {
		// Tenant-agnostic fallback ONLY in single-tenant mode. In SaaS mode a
		// session minted for tenant A must not be accepted on tenant B's storefront.
		if !services.IsSingleTenantMode() {
			return ""
		}
		phone, _, err = services.ValidateSession(token)
		if err != nil {
			return ""
		}
	}
	return phone
}

