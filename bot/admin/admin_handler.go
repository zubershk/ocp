package admin

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"orangecheesepizza/bot/config"
	"orangecheesepizza/bot/database"
	"orangecheesepizza/bot/models"
	"orangecheesepizza/bot/services"
)

type AdminHandler struct {
	menuService     *services.MenuService
	orderService    *services.OrderService
	posOrderService *services.POSOrderService
	evolutionClient *services.EvolutionClient
	config          *config.Config
	failedAuth      *failedAuthLimiter
}

func NewAdminHandler(menuService *services.MenuService, orderService *services.OrderService, posOrderService *services.POSOrderService, evolutionClient *services.EvolutionClient, cfg *config.Config) *AdminHandler {
	return &AdminHandler{
		menuService:     menuService,
		orderService:    orderService,
		posOrderService: posOrderService,
		evolutionClient: evolutionClient,
		config:          cfg,
		failedAuth:      newFailedAuthLimiter(),
	}
}

// failedAuthLimiter counts only REJECTED admin-key attempts per IP, so a
// brute-forcer is throttled while legitimate dashboard polling (which sends
// a valid key on every request) is never limited. Reuses Gin's trusted-proxy
// aware c.ClientIP() via the caller.
type failedAuthLimiter struct {
	mu      sync.Mutex
	windows map[string]*struct{ count int; start time.Time }
	limit   int
	window  time.Duration
	maxIPs  int // maximum number of tracked IPs to prevent unbounded growth
}

func newFailedAuthLimiter() *failedAuthLimiter {
	limit, _ := strconv.Atoi(os.Getenv("ADMIN_FAILED_AUTH_LIMIT"))
	if limit <= 0 {
		limit = 10
	}
	secs, _ := strconv.Atoi(os.Getenv("ADMIN_FAILED_AUTH_WINDOW_SECS"))
	if secs <= 0 {
		secs = 60
	}
	maxIPs, _ := strconv.Atoi(os.Getenv("ADMIN_FAILED_AUTH_MAX_IPS"))
	if maxIPs <= 0 {
		maxIPs = 10000
	}
	l := &failedAuthLimiter{
		windows: make(map[string]*struct{ count int; start time.Time }),
		limit:   limit,
		window:  time.Duration(secs) * time.Second,
		maxIPs:  maxIPs,
	}
	go func() {
		for range time.Tick(10 * time.Minute) {
			l.mu.Lock()
			cutoff := time.Now().Add(-l.window)
			for ip, w := range l.windows {
				if w.start.Before(cutoff) {
					delete(l.windows, ip)
				}
			}
			l.mu.Unlock()
		}
	}()
	return l
}

// record returns false when this IP has exhausted its failed-attempt budget.
func (l *failedAuthLimiter) record(ip string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	w, ok := l.windows[ip]
	if !ok {
		// Evict oldest entry if map is full to prevent unbounded growth
		if len(l.windows) >= l.maxIPs {
			var oldestIP string
			var oldestTime time.Time
			for ip2, w2 := range l.windows {
				if oldestIP == "" || w2.start.Before(oldestTime) {
					oldestIP = ip2
					oldestTime = w2.start
				}
			}
			delete(l.windows, oldestIP)
		}
		l.windows[ip] = &struct{ count int; start time.Time }{count: 1, start: now}
		return true
	}
	if now.Sub(w.start) >= l.window {
		w.count = 1
		w.start = now
		return true
	}
	if w.count >= l.limit {
		return false
	}
	w.count++
	return true
}

// pgFailedAuthAllow mirrors the shared rate-limit counter for admin auth
// failures (same table as handlers.pgAllow, different key namespace).
func pgFailedAuthAllow(key string) bool {
	if database.DB == nil {
		return true
	}
	var count int
	err := database.DB.QueryRow(`
		INSERT INTO rate_limit_counters (key, window_start, count) VALUES ($1, NOW(), 1)
		ON CONFLICT (key) DO UPDATE SET
			count = CASE WHEN EXTRACT(EPOCH FROM (NOW() - rate_limit_counters.window_start)) >= $2
				THEN 1 ELSE rate_limit_counters.count + 1 END,
			window_start = CASE WHEN EXTRACT(EPOCH FROM (NOW() - rate_limit_counters.window_start)) >= $2
				THEN NOW() ELSE rate_limit_counters.window_start END
		RETURNING count
	`, key, 60).Scan(&count)
	if err != nil {
		return false // F9: fail closed on admin failed-auth limiter error
	}
	limit, _ := strconv.Atoi(os.Getenv("ADMIN_FAILED_AUTH_LIMIT"))
	if limit <= 0 {
		limit = 10
	}
	return count <= limit
}

func hashAdminKey(k string) string {
	h := sha256.Sum256([]byte(k))
	return hex.EncodeToString(h[:])
}

type adminUserCtx struct {
	ID    int
	Name  string
	Role  string
	OrgID int
}

func getAdminUserByKey(key string) (*adminUserCtx, error) {
	if key == "" {
		return nil, nil
	}
	h := hashAdminKey(key)
	// New users table first (populated by migration 021 backfill).
	var u adminUserCtx
	err := database.DB.QueryRow(
		`SELECT id, name, role, organization_id FROM users WHERE key_hash=$1 AND active=true`,
		h).Scan(&u.ID, &u.Name, &u.Role, &u.OrgID)
	if err == nil {
		// Throttle: one write per minute per user (admin polls hit this on every
		// request). SQL predicate works across replicas without shared state.
		_, _ = database.DB.Exec(`UPDATE users SET last_seen_at=CURRENT_TIMESTAMP WHERE id=$1 AND (last_seen_at IS NULL OR last_seen_at < CURRENT_TIMESTAMP - INTERVAL '1 minute')`, u.ID)
		return &u, nil
	}
	if err != sql.ErrNoRows {
		return nil, err
	}
	// Backstop: pre-cutover admin_users rows (e.g. keys created after 021
	// by the still-unmigrated Team page). Org resolves at middleware time.
	var legacy adminUserCtx
	err = database.DB.QueryRow(`SELECT id, name, role FROM admin_users WHERE key_hash=$1 AND active=true`, h).Scan(&legacy.ID, &legacy.Name, &legacy.Role)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	// touch last_seen (throttled â€” see above)
	_, _ = database.DB.Exec(`UPDATE admin_users SET last_seen_at=CURRENT_TIMESTAMP WHERE id=$1 AND (last_seen_at IS NULL OR last_seen_at < CURRENT_TIMESTAMP - INTERVAL '1 minute')`, legacy.ID)
	return &legacy, nil
}

// EnsureOwnerSeed creates an owner from BOT_ADMIN_KEY if no admins exist (SaaS bootstrap).
func EnsureOwnerSeed(cfg *config.Config) {
	var cnt int
	if err := database.DB.QueryRow(`SELECT COUNT(*) FROM admin_users`).Scan(&cnt); err != nil || cnt > 0 {
		return
	}
	if cfg.BotAdminKey == "" {
		return
	}
	h := hashAdminKey(cfg.BotAdminKey)
	_, _ = database.DB.Exec(`INSERT INTO admin_users (name, key_hash, role) VALUES ($1,$2,'owner') ON CONFLICT (key_hash) DO NOTHING`, "Owner", h)
}

func auditLog(c *gin.Context, action, target string, details interface{}) {
	u, _ := c.Get("adminUser")
	var adminID *int
	var adminName string
	if au, ok := u.(*adminUserCtx); ok && au != nil {
		adminID = &au.ID
		adminName = au.Name
	} else {
		// fallback to header key name
		adminName = "env_owner"
	}
	b, _ := json.Marshal(details)
	ip := c.ClientIP()
	orgID := c.GetInt("orgID")
	if orgID <= 0 {
		orgID = 1 // bootstrap org until every caller carries tenant context
	}
	if adminID != nil && *adminID > 0 {
		// Real DB-backed admin user â€” admin_user_id has a FK to admin_users(id).
		_, _ = database.DB.Exec(`INSERT INTO admin_audit_log (admin_user_id, admin_name, action, target, details, ip, organization_id) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7)`, *adminID, adminName, action, target, string(b), ip, orgID)
	} else {
		// Env owner (adminUserCtx.ID == 0) or no user context. Writing id=0
		// would violate the FK to admin_users(id) and silently drop EVERY
		// audit entry â€” omit the column entirely for these callers.
		_, _ = database.DB.Exec(`INSERT INTO admin_audit_log (admin_name, action, target, details, ip, organization_id) VALUES ($1,$2,$3,$4::jsonb,$5,$6)`, adminName, action, target, string(b), ip, orgID)
	}
}

// safeError returns a generic message for internal errors, logging the real error server-side.
func safeError(err error) string {
	log.Printf("[admin-error] %v", err)
	// Known/safe errors can be surfaced to the client; everything else stays
	// generic to avoid leaking internal details.
	if errors.Is(err, services.ErrInvalidOrderTransition) ||
		errors.Is(err, services.ErrOrderNotFound) ||
		errors.Is(err, services.ErrOrderTenantMismatch) ||
		errors.Is(err, services.ErrOrderHasPayments) ||
		errors.Is(err, services.ErrOrderHasDue) ||
		errors.Is(err, services.ErrOrderOverpaid) ||
		errors.Is(err, services.ErrPaymentExceedsDue) {
		return err.Error()
	}
	return "internal error"
}

// posStatusError maps POS domain errors to HTTP statuses: absent resources
// are 404, state/financial conflicts are 409, everything else is 500.
// Callers surface err.Error() for 4xx (safe, human-readable) and safeError
// for 500s.
func posStatusError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, services.ErrOrderNotFound) || errors.Is(err, services.ErrOrderTenantMismatch):
		c.JSON(http.StatusNotFound, gin.H{"error": "order not found"})
	case errors.Is(err, services.ErrInvalidOrderTransition) ||
		errors.Is(err, services.ErrOrderHasDue) ||
		errors.Is(err, services.ErrOrderOverpaid) ||
		errors.Is(err, services.ErrOrderHasPayments) ||
		errors.Is(err, services.ErrPaymentExceedsDue):
		c.JSON(http.StatusConflict, gin.H{"error": safeError(err)})
	default:
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
	}
}

func (h *AdminHandler) RequireAdminKey() gin.HandlerFunc {
	return func(c *gin.Context) {
		// Resolve client IP (Gin trusted-proxy aware) for the failed-auth budget.
		ip := c.ClientIP()
		if ip == "" {
			ip = c.Request.RemoteAddr
		}
		if ip == "" {
			ip = "unknown"
		}

		apiKey := c.GetHeader("X-Admin-Key")
		// Query param removed for SaaS â€” header only to avoid log leakage
		if apiKey == "" {
			h.failedAuth.record(ip)
			c.JSON(http.StatusUnauthorized, gin.H{"error": "Unauthorized â€” X-Admin-Key header required"})
			c.Abort()
			return
		}
		// Check DB first (hashed SaaS users)
		if u, err := getAdminUserByKey(apiKey); err == nil && u != nil {
			c.Set("adminUser", u)
			c.Set("adminRole", u.Role)
			c.Next()
			return
		}
		// Fallback to env owner (legacy single-tenant) â€” constant-time compare to prevent timing attacks
		if h.config.BotAdminKey != "" && subtle.ConstantTimeCompare([]byte(apiKey), []byte(h.config.BotAdminKey)) == 1 {
			c.Set("adminUser", &adminUserCtx{ID: 0, Name: "env_owner", Role: "owner"})
			c.Set("adminRole", "owner")
			c.Next()
			return
		}
		// Invalid key: consume one failed-attempt token. Shared PG counter when
		// RATE_LIMIT_BACKEND=postgres, so brute-force can't hop between replicas.
		allowed := h.failedAuth.record(ip)
		desktopMode := os.Getenv("DESKTOP_MODE") == "true" || os.Getenv("DESKTOP_MODE") == "1"
		if allowed && !desktopMode && strings.EqualFold(strings.TrimSpace(os.Getenv("RATE_LIMIT_BACKEND")), "local") == false {
			allowed = pgFailedAuthAllow("admin_auth|" + ip)
		}
		if !allowed {
			c.Header("Retry-After", strconv.Itoa(int(h.failedAuth.window.Seconds())))
			c.JSON(http.StatusTooManyRequests, gin.H{"error": "too many failed login attempts â€” please slow down"})
			c.Abort()
			return
		}
		c.JSON(http.StatusUnauthorized, gin.H{"error": "Unauthorized"})
		c.Abort()
	}
}

// RequireRole restricts to given roles (owner/manager/kitchen/viewer). Owner bypasses all.
func (h *AdminHandler) RequireRole(roles ...string) gin.HandlerFunc {
	allowed := map[string]bool{}
	for _, r := range roles {
		allowed[r] = true
	}
	return func(c *gin.Context) {
		role := c.GetString("adminRole")
		if role == "owner" {
			c.Next()
			return
		}
		if allowed[role] {
			c.Next()
			return
		}
		c.JSON(http.StatusForbidden, gin.H{"error": "forbidden â€” requires " + strings.Join(roles, "/")})
		c.Abort()
	}
}

func (h *AdminHandler) Health(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{"status": "ok"})
}

// ListCustomers returns all customers from the database for campaign runner integration.
func (h *AdminHandler) ListCustomers(c *gin.Context) {
	limit := 50
	if l := c.Query("limit"); l != "" {
		if v, err := strconv.Atoi(l); err == nil && v > 0 && v <= 100 {
			limit = v
		}
	}
	offset := 0
	if o := c.Query("offset"); o != "" {
		if v, err := strconv.Atoi(o); err == nil && v >= 0 {
			offset = v
		}
	}
	search := c.Query("search")

	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	query := `SELECT id, whatsapp_number, COALESCE(name,''), COALESCE(email,''),
	                 total_orders, total_spent, created_at, last_seen_at
	          FROM customers WHERE restaurant_id = $1`
	args := []interface{}{rid}
	argN := 2
	if search != "" {
		query += ` AND (whatsapp_number ILIKE $` + strconv.Itoa(argN) + ` OR name ILIKE $` + strconv.Itoa(argN) + `)`
		args = append(args, "%"+search+"%")
		argN++
	}
	query += ` ORDER BY last_seen_at DESC NULLS LAST LIMIT $` + strconv.Itoa(argN) + ` OFFSET $` + strconv.Itoa(argN+1)
	args = append(args, limit, offset)

	rows, err := database.DB.Query(query, args...)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	defer rows.Close()

	type custResp struct {
		ID          int     `json:"id"`
		Phone       string  `json:"phone"`
		Name        string  `json:"name"`
		Email       string  `json:"email"`
		TotalOrders int     `json:"total_orders"`
		TotalSpent  float64 `json:"total_spent"`
		CreatedAt   string  `json:"created_at"`
		LastSeenAt  *string `json:"last_seen_at"`
	}
	var list []custResp
	for rows.Next() {
		var cr custResp
		if err := rows.Scan(&cr.ID, &cr.Phone, &cr.Name, &cr.Email, &cr.TotalOrders, &cr.TotalSpent, &cr.CreatedAt, &cr.LastSeenAt); err != nil {
			continue
		}
		list = append(list, cr)
	}
	var total int
	_ = database.DB.QueryRow(`SELECT COUNT(*) FROM customers WHERE restaurant_id = $1`, rid).Scan(&total)
	c.JSON(http.StatusOK, gin.H{"customers": list, "total": total})
}

// GetCustomer returns a single customer's profile, tenant-scoped.
func (h *AdminHandler) GetCustomer(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid customer id"})
		return
	}
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	customer, err := services.GetCustomerByID(id, rid)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			c.JSON(http.StatusNotFound, gin.H{"error": "customer not found"})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"customer": gin.H{
		"id":             customer.ID,
		"whatsapp_number": customer.WhatsAppNumber,
		"name":           customer.Name.String,
		"email":          customer.Email.String,
		"default_address": customer.DefaultAddress.String,
		"landmark":       customer.Landmark.String,
		"total_orders":   customer.TotalOrders,
		"total_spent":    customer.TotalSpent,
	}})
}

// UpdateCustomer updates a customer's name/address/landmark, tenant-scoped.
// Empty values are ignored so existing data is never blanked out.
func (h *AdminHandler) UpdateCustomer(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid customer id"})
		return
	}
	var req struct {
		Name          string `json:"name"`
		DefaultAddress string `json:"default_address"`
		Landmark      string `json:"landmark"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid body"})
		return
	}
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	if _, err := services.GetCustomerByID(id, rid); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			c.JSON(http.StatusNotFound, gin.H{"error": "customer not found"})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	fields := map[string]string{}
	if v := strings.TrimSpace(req.Name); v != "" {
		fields["name"] = v
	}
	if v := strings.TrimSpace(req.DefaultAddress); v != "" {
		fields["default_address"] = v
	}
	if v := strings.TrimSpace(req.Landmark); v != "" {
		fields["landmark"] = v
	}
	if err := services.UpdateCustomerProfileByID(id, rid, fields); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	customer, err := services.GetCustomerByID(id, rid)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			c.JSON(http.StatusNotFound, gin.H{"error": "customer not found"})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"customer": gin.H{
		"id":             customer.ID,
		"whatsapp_number": customer.WhatsAppNumber,
		"name":           customer.Name.String,
		"email":          customer.Email.String,
		"default_address": customer.DefaultAddress.String,
		"landmark":       customer.Landmark.String,
		"total_orders":   customer.TotalOrders,
		"total_spent":    customer.TotalSpent,
	}})
}

// DeleteCustomer hard-deletes a customer, tenant-scoped.
func (h *AdminHandler) DeleteCustomer(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid customer id"})
		return
	}
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	if err := services.DeleteCustomer(id, rid); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			c.JSON(http.StatusNotFound, gin.H{"error": "customer not found"})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "delete_customer", strconv.Itoa(id), nil)
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

// ListCustomerOrders returns paginated order history for a customer, tenant-scoped.
// Orders are keyed by customer phone, so the customer is resolved first to get the phone.
func (h *AdminHandler) ListCustomerOrders(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid customer id"})
		return
	}
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	customer, err := services.GetCustomerByID(id, rid)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			c.JSON(http.StatusNotFound, gin.H{"error": "customer not found"})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	limit := 20
	if l := c.Query("limit"); l != "" {
		if v, err := strconv.Atoi(l); err == nil && v > 0 && v <= 100 {
			limit = v
		}
	}
	offset := 0
	if o := c.Query("offset"); o != "" {
		if v, err := strconv.Atoi(o); err == nil && v >= 0 {
			offset = v
		}
	}
	total, err := services.CountCustomerOrders(customer.WhatsAppNumber, rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	rows, err := database.DB.Query(`
		SELECT id, order_number, customer_name, customer_phone, order_type,
		       payment_method, subtotal, delivery_fee, discount, total, status,
		       created_at, updated_at
		FROM orders
		WHERE customer_phone = $1 AND restaurant_id = $2
		ORDER BY id DESC LIMIT $3 OFFSET $4
	`, customer.WhatsAppNumber, rid, limit, offset)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	defer rows.Close()
	type orderResp struct {
		ID            int       `json:"id"`
		OrderNumber   string    `json:"order_number"`
		CustomerName  string    `json:"customer_name"`
		CustomerPhone string    `json:"customer_phone"`
		OrderType     string    `json:"order_type"`
		PaymentMethod string    `json:"payment_method"`
		Subtotal      float64   `json:"subtotal"`
		DeliveryFee   float64   `json:"delivery_fee"`
		Discount      float64   `json:"discount"`
		Total         float64   `json:"total"`
		Status        string    `json:"status"`
		CreatedAt     time.Time `json:"created_at"`
		UpdatedAt     time.Time `json:"updated_at"`
	}
	var orders []orderResp
	for rows.Next() {
		var o orderResp
		if err := rows.Scan(&o.ID, &o.OrderNumber, &o.CustomerName, &o.CustomerPhone,
			&o.OrderType, &o.PaymentMethod, &o.Subtotal, &o.DeliveryFee, &o.Discount,
			&o.Total, &o.Status, &o.CreatedAt, &o.UpdatedAt); err != nil {
			continue
		}
		orders = append(orders, o)
	}
	if orders == nil {
		orders = []orderResp{}
	}
	c.JSON(http.StatusOK, gin.H{"orders": orders, "total": total})
}

// BroadcastSend sends a text message to multiple phone numbers via Evolution GO.
//
// Idempotency: callers may pass idempotency_base (e.g. campaign ID); the key
// base+"|"+phone is remembered for 1h, so retried batches replay stored
// results instead of re-sending. In-memory only (restart clears it).
var broadcastIdem = struct {
	sync.Mutex
	m map[string]broadcastIdemEntry
}{m: make(map[string]broadcastIdemEntry)}

type broadcastIdemEntry struct {
	Phone string
	OK    bool
	Error string
	at    time.Time
}

func broadcastIdemGet(key string) (broadcastIdemEntry, bool) {
	if key == "" {
		return broadcastIdemEntry{}, false
	}
	broadcastIdem.Lock()
	defer broadcastIdem.Unlock()
	e, ok := broadcastIdem.m[key]
	if !ok {
		return broadcastIdemEntry{}, false
	}
	if time.Since(e.at) > time.Hour {
		delete(broadcastIdem.m, key)
		return broadcastIdemEntry{}, false
	}
	return e, true
}

func broadcastIdemSet(key string, e broadcastIdemEntry) {	if key == "" {
		return
	}
	broadcastIdem.Lock()
	defer broadcastIdem.Unlock()
	if len(broadcastIdem.m) > 20000 {
		for k, v := range broadcastIdem.m {
			if time.Since(v.at) > time.Hour {
				delete(broadcastIdem.m, k)
			}
		}
		if len(broadcastIdem.m) > 20000 {
			broadcastIdem.m = make(map[string]broadcastIdemEntry)
		}
	}
	e.at = time.Now()
	broadcastIdem.m[key] = e
}

func idemKeyFor(base, phone string) string {
	if strings.TrimSpace(base) == "" || strings.TrimSpace(phone) == "" {
		return ""
	}
	return strings.TrimSpace(base) + "|" + strings.TrimSpace(phone)
}

func (h *AdminHandler) BroadcastSend(c *gin.Context) {
	var req struct {
		Phones         []string `json:"phones" binding:"required"`
		Message        string   `json:"message" binding:"required"`
		ImageURL       string   `json:"image_url"`
		IdempotencyBase string  `json:"idempotency_base"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		if strings.Contains(err.Error(), "request body too large") {
			c.JSON(http.StatusRequestEntityTooLarge, gin.H{"error": "request too large â€” image must be under ~5MB"})
			return
		}
		c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
		return
	}
	if len(req.Phones) > 200 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "max 200 recipients per request"})
		return
	}
	if len(req.Message) > 4096 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "message too long (max 4096 chars)"})
		return
	}
	if req.ImageURL != "" {
		if err := services.ValidateExternalImageURL(req.ImageURL); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
			return
		}
	}

	// Async durable queue (default): persist the job and return 202 immediately.
	// Prevents 60s request truncation, serial sends, and in-memory idem loss.
	if services.BroadcastAsyncEnabled() {
		phonesJSON, _ := json.Marshal(req.Phones)
		rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
		orgID := c.GetInt("orgID")
		var jobID int64
		err := database.DB.QueryRow(`
			INSERT INTO broadcast_jobs (restaurant_id, org_id, phones, message, image_url, idempotency_base, total)
			VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id
		`, rid, orgID, string(phonesJSON), req.Message, req.ImageURL, req.IdempotencyBase, len(req.Phones)).Scan(&jobID)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to queue broadcast"})
			return
		}
		auditLog(c, "broadcast_queued", "campaign", map[string]interface{}{"job_id": jobID, "total": len(req.Phones)})
		c.JSON(http.StatusAccepted, gin.H{"accepted": true, "job_id": jobID, "status": "queued"})
		return
	}

	type result struct {
		Phone string `json:"phone"`
		OK    bool   `json:"ok"`
		Error string `json:"error,omitempty"`
	}
	var results []result
	success, failed := 0, 0

	for _, raw := range req.Phones {
		phone := strings.TrimSpace(raw)
		if phone == "" {
			continue
		}
		// ensure 10-digit
		phone = strings.ReplaceAll(phone, "+", "")
		if len(phone) > 10 {
			phone = phone[len(phone)-10:]
		}
		if idemKey := idemKeyFor(req.IdempotencyBase, phone); idemKey != "" {
			if prev, ok := broadcastIdemGet(idemKey); ok {
				results = append(results, result{Phone: prev.Phone, OK: prev.OK, Error: prev.Error})
				if prev.OK {
					success++
				} else {
					failed++
				}
				continue
			}
		}
		dest := phone
		if len(phone) == 10 {
			dest = "91" + phone
		}

		var sendErr error
		if req.ImageURL != "" {
			sendErr = h.evolutionClient.SendMedia(dest, req.ImageURL, "image", req.Message)
		} else {
			sendErr = h.evolutionClient.SendText(dest, req.Message)
		}

		if sendErr != nil {
			results = append(results, result{Phone: phone, OK: false, Error: sendErr.Error()})
			failed++
		} else {
			// persist outgoing message
			_ = services.SaveWhatsAppMessage(phone, "out", req.Message, "")
			results = append(results, result{Phone: phone, OK: true})
			success++
		}
		if idemKey := idemKeyFor(req.IdempotencyBase, phone); idemKey != "" {
			last := results[len(results)-1]
			// Cache successes only: a cached failure would replay as failed
			// and mask genuine retries (notably timeout-marked rows that may
			// have been delivered). Uncached failures are re-attempted for real.
			if last.OK {
				broadcastIdemSet(idemKey, broadcastIdemEntry{Phone: last.Phone, OK: last.OK, Error: last.Error})
			}
		}
	}
	auditLog(c, "broadcast_send", "campaign", map[string]interface{}{"total": len(req.Phones), "success": success, "failed": failed})
	c.JSON(http.StatusOK, gin.H{"success": success, "failed": failed, "results": results})
}

// BroadcastJobStatus handles GET /admin/broadcast/jobs/:id â€” poll an async job.
func (h *AdminHandler) BroadcastJobStatus(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid job id"})
		return
	}
	var status string
	var success, failed, total int
	var results, errorText sql.NullString
	// Tenant-scoped: a caller may only read jobs belonging to its restaurant.
	err = database.DB.QueryRow(`
		SELECT status, success, failed, total, COALESCE(results::text,''), COALESCE(error,'')
		FROM broadcast_jobs WHERE id=$1 AND restaurant_id=$2`, id, services.ResolveRestaurant(c.GetInt("restaurantID"))).Scan(&status, &success, &failed, &total, &results, &errorText)
	if err == sql.ErrNoRows {
		c.JSON(http.StatusNotFound, gin.H{"error": "job not found"})
		return
	}
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to load job"})
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"job_id": id, "status": status, "success": success, "failed": failed, "total": total,
		"results": json.RawMessage(results.String), "error": errorText.String,
	})
}

type broadcastJob struct {
	ID              int64
	RestaurantID    int
	Phones          []string
	Message         string
	ImageURL        string
	IdempotencyBase string
}

// StartBroadcastWorker claims queued jobs with FOR UPDATE SKIP LOCKED and
// processes them with bounded concurrency. Safe with any number of replicas.
func (h *AdminHandler) StartBroadcastWorker() {
	if !services.BroadcastAsyncEnabled() {
		return
	}
	go func() {
		for {
			job, ok := h.claimBroadcastJob()
			if !ok {
				time.Sleep(services.BroadcastPollInterval())
				continue
			}
			h.processBroadcastJob(job)
		}
	}()
}

func (h *AdminHandler) claimBroadcastJob() (broadcastJob, bool) {
	var job broadcastJob
	var phonesJSON string
	var imageURL, idemBase sql.NullString
	// Claim atomically inside ONE transaction: SELECT ... FOR UPDATE SKIP
	// LOCKED + conditional UPDATE + COMMIT. A bare SELECT ... FOR UPDATE
	// outside a tx releases the lock immediately and lets two workers send
	// the same campaign twice.
	tx, err := database.DB.Begin()
	if err != nil {
		return job, false
	}
	defer tx.Rollback()
	err = tx.QueryRow(`
		SELECT id, restaurant_id, phones, message, COALESCE(image_url,''), COALESCE(idempotency_base,''), status
		FROM broadcast_jobs WHERE status='queued' ORDER BY id
		FOR UPDATE SKIP LOCKED LIMIT 1
	`).Scan(&job.ID, &job.RestaurantID, &phonesJSON, &job.Message, &imageURL, &idemBase, new(string))
	if err != nil {
		return job, false
	}
	res, err := tx.Exec(`UPDATE broadcast_jobs SET status='processing', started_at=NOW(), updated_at=NOW() WHERE id=$1 AND status='queued'`, job.ID)
	if err != nil {
		return job, false
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return job, false
	}
	if err := tx.Commit(); err != nil {
		return job, false
	}
	job.ImageURL = imageURL.String
	job.IdempotencyBase = idemBase.String
	_ = json.Unmarshal([]byte(phonesJSON), &job.Phones)
	return job, true
}

func (h *AdminHandler) processBroadcastJob(job broadcastJob) {
	type result struct {
		Phone string `json:"phone"`
		OK    bool   `json:"ok"`
		Error string `json:"error,omitempty"`
	}
	results := make([]result, 0, len(job.Phones))
	success, failed := 0, 0
	sem := make(chan struct{}, services.BroadcastWorkers())
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, raw := range job.Phones {
		phone := strings.TrimSpace(strings.ReplaceAll(raw, "+", ""))
		if len(phone) > 10 {
			phone = phone[len(phone)-10:]
		}
		if phone == "" {
			continue
		}
		idemKey := idemKeyFor(job.IdempotencyBase, phone)
		wg.Add(1)
		go func(phone, idemKey string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()

			// DB-backed idempotency: INSERT ... ON CONFLICT DO NOTHING RETURNING.
			// Only the winner sends; replayed jobs return the stored outcome.
			if idemKey != "" {
				var prevOK bool
				var prevErr sql.NullString
				err := database.DB.QueryRow(`SELECT ok, COALESCE(error,'') FROM broadcast_idem WHERE key=$1`, idemKey).Scan(&prevOK, &prevErr)
				if err == nil {
					mu.Lock()
					r := result{Phone: phone, OK: prevOK, Error: prevErr.String}
					results = append(results, r)
					if prevOK { success++ } else { failed++ }
					mu.Unlock()
					return
				}
			}

			dest := phone
			if len(phone) == 10 {
				dest = "91" + phone
			}
			var sendErr error
			// Send on the job's tenant WhatsApp instance, not the global default.
			evo := h.evolutionClient.ForRestaurant(job.RestaurantID)
			if job.ImageURL != "" {
				sendErr = evo.SendMedia(dest, job.ImageURL, "image", job.Message)
			} else {
				sendErr = evo.SendText(dest, job.Message)
			}
			r := result{Phone: phone, OK: sendErr == nil}
			if sendErr != nil {
				r.Error = sendErr.Error()
			} else {
				_ = services.SaveWhatsAppMessageFor(phone, "out", job.Message, "", job.RestaurantID)
			}
			if idemKey != "" && r.OK {
				_, _ = database.DB.Exec(`INSERT INTO broadcast_idem (key, job_id, phone, ok, error) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, idemKey, job.ID, phone, r.OK, r.Error)
			}
			mu.Lock()
			results = append(results, r)
			if r.OK { success++ } else { failed++ }
			mu.Unlock()
		}(phone, idemKey)
	}
	wg.Wait()
	resultsJSON, _ := json.Marshal(results)
	status := "done"
	_, _ = database.DB.Exec(`
		UPDATE broadcast_jobs SET status=$1, success=$2, failed=$3, results=$4::jsonb, updated_at=NOW(), finished_at=NOW() WHERE id=$5
	`, status, success, failed, string(resultsJSON), job.ID)
}

func (h *AdminHandler) GetMenu(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	categories, err := h.menuService.GetCategories(rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}

	// One bulk query + one batched options query, then group in Go â€” instead
	// of the old 1+2*categories query N+1 that every open admin tab polled.
	allItems, err := h.menuService.GetAllMenuItemsWithOptionsFor(rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	byCategory := make(map[int][]models.MenuItem, len(categories))
	for _, it := range allItems {
		byCategory[it.CategoryID] = append(byCategory[it.CategoryID], it)
	}
	result := make(map[string]interface{}, len(categories))
	for _, cat := range categories {
		result[cat.Name] = byCategory[cat.ID]
	}

	c.JSON(http.StatusOK, result)
}

func (h *AdminHandler) CreateMenuItem(c *gin.Context) {
	var req struct {
		CategoryID       int      `json:"category_id" binding:"required"`
		Name             string   `json:"name" binding:"required"`
		Description      string   `json:"description"`
		Price            float64  `json:"price" binding:"required"`
		PriceRegular     *float64 `json:"price_regular"`
		PriceMedium      *float64 `json:"price_medium"`
		PriceLarge       *float64 `json:"price_large"`
		ImageURL         string   `json:"image_url"`
		SortOrder        int      `json:"sort_order"`
		Slug             string   `json:"slug"`
		Dietary          string   `json:"dietary"`
		PizzaSubcategory string   `json:"pizza_subcategory"`
		PizzaType        string   `json:"pizza_type"`
		IsSpicy          *bool    `json:"is_spicy"`
		IsJain           *bool    `json:"is_jain"`
		IsNew            *bool    `json:"is_new"`
		NoCrust          *bool    `json:"no_crust"`
		Available        *bool    `json:"available"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
		return
	}
	if req.Price <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "price must be greater than zero"})
		return
	}
	if len(req.Name) > 200 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "name too long (max 200 characters)"})
		return
	}
	if len(req.Description) > 2000 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "description too long (max 2000 characters)"})
		return
	}
	slug := strings.TrimSpace(req.Slug)
	if slug == "" {
		slug = slugify(req.Name)
	}
	// Default dietary
	dietary := strings.TrimSpace(req.Dietary)
	if dietary == "" {
		dietary = "veg"
	}
	// Category must belong to the caller's restaurant.
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	var catOK int
	if err := database.DB.QueryRow(
		`SELECT id FROM menu_categories WHERE id = $1 AND restaurant_id = $2`,
		req.CategoryID, rid).Scan(&catOK); err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "category not found"})
		return
	}
	// Build website-ready insert with extended columns (idempotent for SaaS)
	var id int
	isSpicy := false
	if req.IsSpicy != nil {
		isSpicy = *req.IsSpicy
	}
	isJain := false
	if req.IsJain != nil {
		isJain = *req.IsJain
	}
	isNew := false
	if req.IsNew != nil {
		isNew = *req.IsNew
	}
	noCrust := false
	if req.NoCrust != nil {
		noCrust = *req.NoCrust
	}
	available := true
	if req.Available != nil {
		available = *req.Available
	}
	err := database.DB.QueryRow(`
		INSERT INTO menu_items
		(category_id, name, slug, description, price, price_regular, price_medium, price_large,
		 image_url, available, sort_order, active, dietary, pizza_subcategory, pizza_type, is_spicy, is_jain, is_new, no_crust, restaurant_id)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,true,$12,$13,$14,$15,$16,$17,$18,$19)
		RETURNING id
	`, req.CategoryID, req.Name, slug, req.Description, req.Price,
		req.PriceRegular, req.PriceMedium, req.PriceLarge,
		req.ImageURL, available, req.SortOrder,
		dietary, req.PizzaSubcategory, req.PizzaType, isSpicy, isJain, isNew, noCrust, rid).Scan(&id)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	item, _ := h.menuService.GetItemByID(id, rid)
	auditLog(c, "create_menu_item", req.Name, map[string]interface{}{"id": id, "slug": slug})
	c.JSON(http.StatusCreated, item)
}

func slugify(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	var b strings.Builder
	prevDash := false
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			prevDash = false
		} else if !prevDash {
			b.WriteRune('-')
			prevDash = true
		}
	}
	res := strings.Trim(b.String(), "-")
	if res == "" {
		b2 := make([]byte, 4)
		if _, err := rand.Read(b2); err != nil {
			res = "item-" + hex.EncodeToString([]byte("xxxx"))
		} else {
			res = "item-" + hex.EncodeToString(b2)[:6]
		}
	}
	return res
}

func (h *AdminHandler) UpdateMenuItem(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid ID"})
		return
	}
	var req struct {
		CategoryID       *int     `json:"category_id"`
		Name             *string  `json:"name"`
		Description      *string  `json:"description"`
		Price            *float64 `json:"price"`
		PriceRegular     *float64 `json:"price_regular"`
		PriceMedium      *float64 `json:"price_medium"`
		PriceLarge       *float64 `json:"price_large"`
		ImageURL         *string  `json:"image_url"`
		Available        *bool    `json:"available"`
		SortOrder        *int     `json:"sort_order"`
		Slug             *string  `json:"slug"`
		Dietary          *string  `json:"dietary"`
		PizzaSubcategory *string  `json:"pizza_subcategory"`
		PizzaType        *string  `json:"pizza_type"`
		IsSpicy          *bool    `json:"is_spicy"`
		IsJain           *bool    `json:"is_jain"`
		IsNew            *bool    `json:"is_new"`
		NoCrust          *bool    `json:"no_crust"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
		return
	}
	if req.Price != nil && *req.Price <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "price must be greater than zero"})
		return
	}
	if req.Name != nil && len(*req.Name) > 200 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "name too long (max 200 characters)"})
		return
	}
	if req.Description != nil && len(*req.Description) > 2000 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "description too long (max 2000 characters)"})
		return
	}
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	existing, err := h.menuService.GetItemByID(id, rid)
	if err != nil || existing == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "item not found"})
		return
	}
	// merge
	name := existing.Name
	if req.Name != nil && strings.TrimSpace(*req.Name) != "" {
		name = strings.TrimSpace(*req.Name)
	}
	desc := existing.Description
	if req.Description != nil {
		desc = *req.Description
	}
	price := existing.Price
	if req.Price != nil {
		price = *req.Price
	}
	img := existing.ImageURL
	if req.ImageURL != nil {
		img = *req.ImageURL
	}
	available := existing.Available
	if req.Available != nil {
		available = *req.Available
	}
	catID := existing.CategoryID
	if req.CategoryID != nil {
		catID = *req.CategoryID
	}
	sortOrder := existing.SortOrder
	if req.SortOrder != nil {
		sortOrder = *req.SortOrder
	}
	slug := existing.Slug
	if req.Slug != nil && strings.TrimSpace(*req.Slug) != "" {
		slug = strings.TrimSpace(*req.Slug)
	}
	dietary := existing.Dietary
	if req.Dietary != nil && strings.TrimSpace(*req.Dietary) != "" {
		dietary = strings.TrimSpace(*req.Dietary)
	}
	subcat := existing.PizzaSubcategory
	if req.PizzaSubcategory != nil {
		subcat = *req.PizzaSubcategory
	}
	ptype := existing.PizzaType
	if req.PizzaType != nil {
		ptype = *req.PizzaType
	}
	isSpicy := existing.IsSpicy
	if req.IsSpicy != nil {
		isSpicy = *req.IsSpicy
	}
	isJain := existing.IsJain
	if req.IsJain != nil {
		isJain = *req.IsJain
	}
	isNew := existing.IsNew
	if req.IsNew != nil {
		isNew = *req.IsNew
	}
	noCrust := existing.NoCrust
	if req.NoCrust != nil {
		noCrust = *req.NoCrust
	}
	// price variants â€” keep existing if not provided; BuildPriceBySize will handle nil vs 0
	var pr, pm, pl *float64
	if req.PriceRegular != nil {
		pr = req.PriceRegular
	} else {
		pr = existing.PriceRegular
	}
	if req.PriceMedium != nil {
		pm = req.PriceMedium
	} else {
		pm = existing.PriceMedium
	}
	if req.PriceLarge != nil {
		pl = req.PriceLarge
	} else {
		pl = existing.PriceLarge
	}
	// If moving categories, the target must belong to this restaurant.
	if req.CategoryID != nil && catID != existing.CategoryID {
		var catOK int
		if err := database.DB.QueryRow(
			`SELECT id FROM menu_categories WHERE id = $1 AND restaurant_id = $2`,
			catID, rid).Scan(&catOK); err != nil {
			c.JSON(http.StatusNotFound, gin.H{"error": "category not found"})
			return
		}
	}
	_, err = database.DB.Exec(`
		UPDATE menu_items SET
		category_id=$2, name=$3, slug=$4, description=$5, price=$6,
		price_regular=$7, price_medium=$8, price_large=$9,
		image_url=$10, available=$11, sort_order=$12, dietary=$13,
		pizza_subcategory=$14, pizza_type=$15, is_spicy=$16, is_jain=$17, is_new=$18, no_crust=$19,
		updated_at=CURRENT_TIMESTAMP
		WHERE id=$1 AND restaurant_id=$20
	`, id, catID, name, slug, desc, price, pr, pm, pl, img, available, sortOrder, dietary, subcat, ptype, isSpicy, isJain, isNew, noCrust, rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	updated, _ := h.menuService.GetItemByID(id, rid)
	// Field-level diff so the audit log shows what actually changed.
	diff := map[string]map[string]interface{}{}
	diffField := func(field string, from, to interface{}) {
		if fmt.Sprintf("%v", from) != fmt.Sprintf("%v", to) {
			diff[field] = map[string]interface{}{"from": from, "to": to}
		}
	}
	if existing != nil {
		diffField("name", existing.Name, name)
		diffField("slug", existing.Slug, slug)
		diffField("description", existing.Description, desc)
		diffField("price", existing.Price, price)
		diffField("category_id", existing.CategoryID, catID)
		diffField("available", existing.Available, available)
		diffField("image_url", existing.ImageURL, img)
		diffField("is_spicy", existing.IsSpicy, isSpicy)
		diffField("is_jain", existing.IsJain, isJain)
		diffField("is_new", existing.IsNew, isNew)
		diffField("no_crust", existing.NoCrust, noCrust)
	}
	auditLog(c, "update_menu_item", strconv.Itoa(id), map[string]interface{}{"name": name, "changes": diff})
	c.JSON(http.StatusOK, updated)
}

func (h *AdminHandler) DeleteMenuItem(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid ID"})
		return
	}

	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	// A menu item that is part of a combo cannot be deleted â€” the
	// combo_items FK is RESTRICT on purpose so bundles are never
	// silently emptied. Report it clearly instead of surfacing a
	// raw foreign-key error as "internal error".
	comboNames, err := services.NewComboService().CountMenuItemCombos(id, rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	if len(comboNames) > 0 {
		c.JSON(http.StatusConflict, gin.H{
			"error": fmt.Sprintf("This item is part of %d combo(s). Remove it from the combo first.", len(comboNames)),
			"combos": comboNames,
		})
		return
	}

	if err := h.menuService.DeleteItem(id, rid); err != nil {
		if err == sql.ErrNoRows {
			c.JSON(http.StatusNotFound, gin.H{"error": "item not found"})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "delete_menu_item", strconv.Itoa(id), nil)
	c.JSON(http.StatusOK, gin.H{"message": "deleted"})
}

// GetItemStock returns the current stock for one menu item.
// GET /admin/menu/:id/stock
func (h *AdminHandler) GetItemStock(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid item id"})
		return
	}
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	quantity, err := h.menuService.GetItemStock(id, rid)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			c.JSON(http.StatusNotFound, gin.H{"error": "item not found"})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"item_id": id, "stock_quantity": quantity})
}

// SetItemStock sets the absolute stock quantity for one menu item.
// PUT /admin/menu/:id/stock  body: { "stock_quantity": 100 }
func (h *AdminHandler) SetItemStock(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid item id"})
		return
	}
	var req struct {
		StockQuantity int `json:"stock_quantity"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid body"})
		return
	}
	if req.StockQuantity < 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "stock_quantity must be non-negative"})
		return
	}
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	if err := h.menuService.SetItemStock(id, rid, req.StockQuantity); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			c.JSON(http.StatusNotFound, gin.H{"error": "item not found"})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "update_item_stock", strconv.Itoa(id), map[string]interface{}{"stock_quantity": req.StockQuantity})
	c.JSON(http.StatusOK, gin.H{"ok": true, "item_id": id, "stock_quantity": req.StockQuantity})
}

// GetLowStockItems returns menu items at or below the stock threshold.
// GET /admin/menu/low-stock?threshold=5
func (h *AdminHandler) GetLowStockItems(c *gin.Context) {
	threshold := 5
	if t := c.Query("threshold"); t != "" {
		if v, err := strconv.Atoi(t); err == nil && v >= 0 {
			threshold = v
		}
	}
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	items, err := h.menuService.GetLowStockItems(rid, threshold)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	if items == nil {
		items = []models.MenuItem{}
	}
	c.JSON(http.StatusOK, gin.H{"items": items, "threshold": threshold})
}

func (h *AdminHandler) CreateCategory(c *gin.Context) {
	var req struct {
		Name        string `json:"name" binding:"required"`
		Description string `json:"description"`
		SortOrder   int    `json:"sort_order"`
	}

	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
		return
	}
	if len(req.Name) > 100 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "name too long (max 100 characters)"})
		return
	}
	if len(req.Description) > 1000 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "description too long (max 1000 characters)"})
		return
	}

	cat, err := h.menuService.CreateCategory(req.Name, req.Description, req.SortOrder, services.ResolveRestaurant(c.GetInt("restaurantID")))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "create_category", req.Name, map[string]interface{}{"id": cat.ID})
	c.JSON(http.StatusCreated, cat)
}

// UploadImage handles POST /admin/upload â€” strict tenant-only.
func (h *AdminHandler) UploadImage(c *gin.Context) {
	rid, _, errStrict := services.RequireTenant(c)
	if errStrict != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "tenant required"})
		return
	}
	file, header, err := c.Request.FormFile("image")
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "image file required (field 'image')"})
		return
	}
	defer file.Close()
	if header.Size > 5<<20 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "image too large â€” max 5MB"})
		return
	}
	// sniff type
	buf := make([]byte, 512)
	n, _ := file.Read(buf)
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "cannot read image"})
		return
	}
	ct := http.DetectContentType(buf[:n])
	allowed := map[string]string{
		"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp",
		"image/gif": ".gif",
	}
	// block SVG (stored XSS) and all non-standard image types
	if ct == "image/svg+xml" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "SVG uploads are not allowed"})
		return
	}
	ext, ok := allowed[ct]
	if !ok {
		c.JSON(http.StatusBadRequest, gin.H{"error": "file is not a supported image (jpeg/png/webp/gif only)"})
		return
	}
	rnd := make([]byte, 8)
	if _, err := rand.Read(rnd); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "cannot generate filename"})
		return
	}
	name := hex.EncodeToString(rnd) + ext
	// Object key is tenant-scoped; the storage layer chooses local disk or S3.
	key := fmt.Sprintf("%d/%s", rid, name)
	url, err := services.PutObject(c.Request.Context(), key, header.Size, file, ct)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "cannot save image"})
		return
	}
	auditLog(c, "upload_image", name, map[string]interface{}{"url": url, "restaurant_id": rid})
	c.JSON(http.StatusOK, gin.H{"url": url, "filename": name})
}

// tenantUploadDir is the only way to build an upload path (fail-closed).
func tenantUploadDir(rid int) (string, error) {
	if rid <= 0 {
		return "", fmt.Errorf("tenant required")
	}
	return fmt.Sprintf("./uploads/%d", rid), nil
}

// ListUploads returns the media library (files in ./uploads/<restaurant_id>).
func (h *AdminHandler) ListUploads(c *gin.Context) {
	rid, _, err := services.RequireTenant(c)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "tenant required"})
		return
	}
	objects, err := services.ListObjects(c.Request.Context(), strconv.Itoa(rid))
	if err != nil || objects == nil {
		objects = []services.StorageObject{}
	}
	out := make([]map[string]interface{}, 0, len(objects))
	for _, o := range objects {
		out = append(out, map[string]interface{}{
			"name": o.Name, "size": o.Size, "modified": o.Modified,
			"url":        o.URL,
			"referenced": h.uploadReferenced(o.Name, rid),
		})
	}
	c.JSON(http.StatusOK, gin.H{"files": out})
}

// uploadReferenced reports whether a file is still pointed at by any
// menu item, offer, banner, page, or brand setting (best effort).
func (h *AdminHandler) uploadReferenced(name string, restaurantID int) bool {
	url := "/uploads/" + name
	var n int
	_ = database.DB.QueryRow(`
		SELECT (
			(SELECT COUNT(*) FROM menu_items WHERE image_url LIKE '%' || $1 || '%' AND restaurant_id = $2) +
			(SELECT COUNT(*) FROM site_settings WHERE value::text LIKE '%' || $1 || '%' AND restaurant_id = $2)
		)`, url, services.ResolveRestaurant(restaurantID)).Scan(&n)
	return n > 0
}

// DeleteUpload removes an uploaded file (DB references left for admin to fix).
func (h *AdminHandler) DeleteUpload(c *gin.Context) {
	name := c.Param("name")
	if name == "" || filepath.Base(name) != name || strings.Contains(name, "..") {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid filename"})
		return
	}
	rid, _, errStrict := services.RequireTenant(c)
	if errStrict != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "tenant required"})
		return
	}
	key := fmt.Sprintf("%d/%s", rid, name)
	if err := services.DeleteObject(c.Request.Context(), key); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to delete file"})
		return
	}
	auditLog(c, "delete_upload", name, map[string]interface{}{"restaurant_id": rid})
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

// GetCategoriesAdmin returns website categories with slug for the dashboard.
func (h *AdminHandler) GetCategoriesAdmin(c *gin.Context) {
	cats, err := h.menuService.GetCategoriesWithSlug(services.ResolveRestaurant(c.GetInt("restaurantID")))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"categories": cats})
}

func (h *AdminHandler) GetOrders(c *gin.Context) {
	limit := 50
	offset := 0

	if l := c.Query("limit"); l != "" {
		if v, err := strconv.Atoi(l); err == nil {
			if v < 1 {
				v = 1
			}
			if v > 50 {
				v = 50
			}
			limit = v
		}
	}
	if o := c.Query("offset"); o != "" {
		if v, err := strconv.Atoi(o); err == nil {
			if v < 0 {
				v = 0
			}
			if v > 10000 {
				v = 10000
			}
			offset = v
		}
	}

	orders, err := h.orderService.GetAllOrders(limit, offset, services.ResolveRestaurant(c.GetInt("restaurantID")))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}

	// Embed items so the restaurant board renders full tickets (batched to avoid N+1).
	ids := make([]int, 0, len(orders))
	for i := range orders {
		ids = append(ids, orders[i].ID)
	}
	if itemsByOrder, err := h.orderService.GetOrderItemsByOrderIDs(ids); err == nil {
		for i := range orders {
			if its, ok := itemsByOrder[orders[i].ID]; ok {
				orders[i].Items = its
			}
		}
	}

	// Attach has_payments so the admin UI can hide Cancel on paid orders
	// (backend CancelOrder rejects them with ErrOrderHasPayments).
	raw := make([]map[string]interface{}, 0, len(orders))
	orderBytes, err := json.Marshal(orders)
	if err == nil {
		if err := json.Unmarshal(orderBytes, &raw); err == nil {
			decorateOrderPaymentFlags(raw)
			c.JSON(http.StatusOK, raw)
			return
		}
	}
	c.JSON(http.StatusOK, orders)
}

func (h *AdminHandler) GetOrder(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid ID"})
		return
	}

	order, err := h.orderService.GetOrderByID(id, services.ResolveRestaurant(c.GetInt("restaurantID")))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	if order == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "Order not found"})
		return
	}

	c.JSON(http.StatusOK, order)
}

func (h *AdminHandler) UpdateOrderStatus(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid ID"})
		return
	}

	var req struct {
		Status string `json:"status" binding:"required"`
	}

	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
		return
	}

	if !services.ValidStatus[req.Status] {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid status"})
		return
	}

	// Explicit lifecycle + post-commit customer WhatsApp notification.
	order, notification, err := services.ApplyStatusChange(id, req.Status, h.evolutionClient, h.config, services.ResolveRestaurant(c.GetInt("restaurantID")))
	if err != nil {
		var transitionErr *services.TransitionError
		if errors.As(err, &transitionErr) {
			c.JSON(http.StatusConflict, gin.H{
				"error":         transitionErr.Error(),
				"current":       transitionErr.From,
				"allowed_nexts": transitionErr.Allowed,
			})
			return
		}
		if errors.Is(err, sql.ErrNoRows) {
			c.JSON(http.StatusNotFound, gin.H{"error": "Order not found"})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	if order == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "Order not found"})
		return
	}

	c.JSON(http.StatusOK, gin.H{
		"message":      "status updated",
		"order_number": order.OrderNumber,
		"status":       order.Status,
		"notification": notification,
	})
	auditLog(c, "update_order_status", order.OrderNumber, map[string]interface{}{"status": req.Status, "id": id})
}

// GetPOSMenu returns the POS menu for the current restaurant.
func (h *AdminHandler) GetPOSMenu(c *gin.Context) {
	restaurantID := c.GetInt("restaurantID")
	items, err := services.GetMenuItems(restaurantID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"menu": items})
}

// ---------- POS order endpoints ----------

// CreatePOSOrder creates a new POS order draft.
// Tenant is taken from middleware context, never from the body: a
// caller cannot forge restaurant/outlet IDs, and the source is always
// stamped pos on this endpoint. Hardening: transports customer, financial, and addon fields.
// Idempotency: Idempotency-Key header (or body field) ensures duplicate POSTs create one order.
func (h *AdminHandler) CreatePOSOrder(c *gin.Context) {
	var draft services.DraftOrder
	if err := c.ShouldBindJSON(&draft); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
		return
	}
	restaurantID := c.GetInt("restaurantID")
	outletID := c.GetInt("outletID")
	// enforce source server-side
	draft.Source = services.SourcePOS
	if len(draft.Items) == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "order must contain at least one item"})
		return
	}
	// F3: complimentary orders are a discount, not a create-time field. Require
	// pos.apply_discount + the Complimentary feature; never trust the body alone.
	if draft.IsComplimentary {
		role := c.GetString("adminRole")
		orgID := c.GetInt("orgID")
		if role != "owner" && !h.hasPermissions(orgID, role, []string{"pos.apply_discount"}) {
			c.JSON(http.StatusForbidden, gin.H{"error": "forbidden â€” complimentary requires pos.apply_discount"})
			return
		}
		if !services.LoadPOSConfigFor(restaurantID).Features.Complimentary {
			c.JSON(http.StatusForbidden, gin.H{"error": "complimentary feature is disabled"})
			return
		}
	}
	key := c.GetHeader("Idempotency-Key")
	if key == "" {
		key = c.GetHeader("idempotency-key")
	}
	if key == "" {
		key = draft.IdempotencyKey
	}
	draft.IdempotencyKey = key
	order, err := h.posOrderService.CreateOrderWithDraft(restaurantID, outletID, draft)
	if err != nil {
		if errors.Is(err, services.ErrIdempotencyKeyTooLong) {
			c.JSON(http.StatusBadRequest, gin.H{"error": "idempotency key exceeds 120 characters"})
			return
		}
		msg := err.Error()
		if isPOSValidationError(msg) {
			c.JSON(http.StatusBadRequest, gin.H{"error": msg})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"order": order})
}

func isPOSValidationError(msg string) bool {
	msgLower := msg
	// quick heuristic without importing strings lower
	return containsValidation(msgLower)
}
func containsValidation(msg string) bool {
	// avoid extra imports: check substrings that are validation errors (from createOrderInternal)
	for _, sub := range []string{
		"quantity must be", "too many addons", "addon group", "addon item", "phone too long", "name too long",
		"address too long", "locality too long", "guest_count", "container_charge", "tip_amount",
		"invalid advance_at", "requires", "selections",
		"table not found", "does not belong",
	} {
		if len(msg) >= len(sub) {
			// simple contains without strings import (use manual)
			for i := 0; i <= len(msg)-len(sub); i++ {
				if msg[i:i+len(sub)] == sub {
					return true
				}
			}
		}
	}
	return false
}

// GetPOSOrder returns a POS order by ID.
func (h *AdminHandler) GetPOSOrder(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid ID"})
		return
	}
	order, err := h.orderService.GetOrderByID(id, services.ResolveRestaurant(c.GetInt("restaurantID")))
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "order not found"})
		return
	}
	if order == nil {
		// Tenant-scoped miss (including cross-tenant IDs): same 404,
		// never a 200 with a null body.
		c.JSON(http.StatusNotFound, gin.H{"error": "order not found"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"order": order})
}

// GetPOSOrderPayments returns the server-authoritative payment ledger of
// an order: rows plus paid/refunded/due/overpaid in paise. Read-only; the
// POST/complete paths revalidate under the order lock.
func (h *AdminHandler) GetPOSOrderPayments(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid ID"})
		return
	}
	summary, err := h.posOrderService.GetPaymentLedger(id, c.GetInt("restaurantID"), c.GetInt("outletID"))
	if err != nil {
		if errors.Is(err, services.ErrOrderNotFound) || errors.Is(err, services.ErrOrderTenantMismatch) {
			c.JSON(http.StatusNotFound, gin.H{"error": "order not found"})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ledger": summary})
}

// UpdatePOSOrder updates a mutable POS order's fulfillment type.
// Body: {order_type: dine_in | takeaway | delivery}.
func (h *AdminHandler) UpdatePOSOrder(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid ID"})
		return
	}
	var req struct {
		OrderType string `json:"order_type"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
		return
	}
	if err := h.posOrderService.UpdateOrder(id, c.GetInt("restaurantID"), c.GetInt("outletID"), req.OrderType); err != nil {
		posStatusError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"updated": true})
}

// HoldPOSOrder holds a POS order.
func (h *AdminHandler) HoldPOSOrder(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid ID"})
		return
	}
	au, _ := c.Get("adminUser")
	userID := 0
	if a, ok := au.(*adminUserCtx); ok && a != nil {
		userID = a.ID
	}
	ok, err := h.posOrderService.HoldOrder(id, c.GetInt("restaurantID"), c.GetInt("outletID"), userID, "manual")
	if err != nil {
		posStatusError(c, err)
		return
	}
	if !ok {
		c.JSON(http.StatusConflict, gin.H{"error": "order already held or could not be held"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"held": true})
}

// ResumePOSOrder resumes a held POS order.
func (h *AdminHandler) ResumePOSOrder(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid ID"})
		return
	}
	err = h.posOrderService.ResumeOrder(id, c.GetInt("restaurantID"), c.GetInt("outletID"))
	if err != nil {
		posStatusError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"resumed": true})
}

// ConfirmPOSOrder moves a draft/held POS order to confirmed.
// draftâ†’completed stays invalid; confirm first, then complete when due==0.
// Confirm and payment stay separate: TakePayment never confirms.
func (h *AdminHandler) ConfirmPOSOrder(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid ID"})
		return
	}
	if err := h.posOrderService.ConfirmOrder(id, c.GetInt("restaurantID"), c.GetInt("outletID")); err != nil {
		// Absent resources are 404; tenant mismatch stays indistinguishable
		// from not-found for security (same 404, never a 200/null body).
		if errors.Is(err, services.ErrOrderNotFound) || errors.Is(err, services.ErrOrderTenantMismatch) {
			c.JSON(http.StatusNotFound, gin.H{"error": "order not found"})
			return
		}
		if errors.Is(err, services.ErrInvalidOrderTransition) {
			c.JSON(http.StatusConflict, gin.H{"error": safeError(err)})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "confirm_pos_order", strconv.Itoa(id), nil)
	c.JSON(http.StatusOK, gin.H{"confirmed": true})
}

// ListHeldPOSOrders returns server-backed held orders for the HoldDrawer.
// The frontend local held list is a cache only; this is the source of truth.
func (h *AdminHandler) ListHeldPOSOrders(c *gin.Context) {
	held, err := h.posOrderService.ListHeldOrders(c.GetInt("restaurantID"), c.GetInt("outletID"))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"held": held})
}

// CompletePOSOrder completes a fully-paid POS order.
// Rejects terminal states and any order with outstanding due.
// Only confirmedâ†’completed is allowed; draft must confirm first.
func (h *AdminHandler) CompletePOSOrder(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid ID"})
		return
	}
	if err := h.posOrderService.CompleteOrder(id, c.GetInt("restaurantID"), c.GetInt("outletID")); err != nil {
		if errors.Is(err, services.ErrOrderHasDue) || errors.Is(err, services.ErrOrderOverpaid) || errors.Is(err, services.ErrInvalidOrderTransition) || errors.Is(err, services.ErrOrderNotFound) || errors.Is(err, services.ErrOrderTenantMismatch) {
			c.JSON(http.StatusConflict, gin.H{"error": safeError(err)})
			return
		}
		c.JSON(http.StatusConflict, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"completed": true})
}

// CancelPOSOrder cancels a non-terminal POS order.
// Cancelling an order with ledger payments is rejected (409): refund first.
func (h *AdminHandler) CancelPOSOrder(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid ID"})
		return
	}
	if err := h.posOrderService.CancelOrder(id, c.GetInt("restaurantID"), c.GetInt("outletID")); err != nil {
		posStatusError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"cancelled": true})
}

// TakePaymentPOSOrder records a payment for a POS order.
// Idempotent: pass Idempotency-Key (header, preferred) or
// idempotency_key (body); a replayed key returns the original
// payment with replayed=true instead of a second ledger row.
func (h *AdminHandler) TakePaymentPOSOrder(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid ID"})
		return
	}
	var req services.PaymentRecord
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
		return
	}
	key := c.GetHeader("Idempotency-Key")
	if key == "" {
		key = req.IdempotencyKey
	}
	// Attribute the payment to the calling cashier when the body omits
	// it: received_by is a FK to users, so a bare 0 would violate it.
	receivedBy := req.ReceivedBy
	sessionReceivedBy := func() int {
		if au, _ := c.Get("adminUser"); au != nil {
			if a, ok := au.(*adminUserCtx); ok && a != nil {
				return a.ID
			}
		}
		return 0
	}
	if receivedBy == 0 {
		receivedBy = sessionReceivedBy()
	} else if receivedBy > 0 {
		// F7: received_by (cashier attribution) must belong to caller's org.
		var uorg int
		if e := database.DB.QueryRow(`SELECT organization_id FROM users WHERE id=$1`, receivedBy).Scan(&uorg); e != nil || uorg != c.GetInt("orgID") {
			receivedBy = sessionReceivedBy()
		}
	}
	restaurantID := c.GetInt("restaurantID")
	outletID := c.GetInt("outletID")
	paymentID, replayed, duePaise, overpaidPaise, err := h.posOrderService.TakePayment(id, restaurantID, outletID, req.Method, req.Amount, req.Tendered, req.Reference, receivedBy, key)
	if err != nil {
		if errors.Is(err, services.ErrIdempotencyKeyTooLong) {
			c.JSON(http.StatusBadRequest, gin.H{"error": "idempotency key exceeds 120 characters"})
			return
		}
		if errors.Is(err, services.ErrPaymentExceedsDue) {
			c.JSON(http.StatusConflict, gin.H{"error": safeError(err)})
			return
		}
		if errors.Is(err, services.ErrInvalidOrderTransition) || errors.Is(err, services.ErrOrderNotFound) || errors.Is(err, services.ErrOrderTenantMismatch) {
			c.JSON(http.StatusConflict, gin.H{"error": safeError(err)})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"payment_id": paymentID, "replayed": replayed, "due_paise": duePaise, "overpaid_paise": overpaidPaise})
}

// RefundPOSOrder records a refund for a POS order payment.
// The ledger stays authoritative: the original payment row is never
// mutated; the refund posts as a linked negative-amount row. Accepts
// Idempotency-Key like TakePaymentPOSOrder.
func (h *AdminHandler) RefundPOSOrder(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid ID"})
		return
	}
	var req services.PaymentRecord
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
		return
	}
	key := c.GetHeader("Idempotency-Key")
	if key == "" {
		key = req.IdempotencyKey
	}
	restaurantID := c.GetInt("restaurantID")
	outletID := c.GetInt("outletID")
	receivedBy := req.ReceivedBy
	sessionReceivedBy := func() int {
		if au, _ := c.Get("adminUser"); au != nil {
			if a, ok := au.(*adminUserCtx); ok && a != nil {
				return a.ID
			}
		}
		return 0
	}
	if receivedBy == 0 {
		receivedBy = sessionReceivedBy()
	} else if receivedBy > 0 {
		// F7: received_by (cashier attribution) must belong to caller's org.
		var uorg int
		if e := database.DB.QueryRow(`SELECT organization_id FROM users WHERE id=$1`, receivedBy).Scan(&uorg); e != nil || uorg != c.GetInt("orgID") {
			receivedBy = sessionReceivedBy()
		}
	}
	paymentID, replayed, err := services.RefundPayment(req.ID, id, restaurantID, outletID, req.Amount, req.Reference, receivedBy, key)
	if err != nil {
		if errors.Is(err, services.ErrIdempotencyKeyTooLong) {
			c.JSON(http.StatusBadRequest, gin.H{"error": "idempotency key exceeds 120 characters"})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"payment_id": paymentID, "replayed": replayed})
}

// GetPOSOrderTables returns tables for the current restaurant/outlet.
func (h *AdminHandler) GetPOSOrderTables(c *gin.Context) {
	restaurantID := c.GetInt("restaurantID")
	outletID := c.GetInt("outletID")
	tables, err := services.GetTables(restaurantID, outletID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"tables": tables})
}

// AssignTableToOrder assigns a table to a POS order.
// Route: PATCH /pos/tables/:id â€” :id is the table; the order arrives
// in the JSON body. (The route carries no :order_id/:table_id params,
// so reading them there always 400'd; body + :id is the contract.)
func (h *AdminHandler) AssignTableToOrder(c *gin.Context) {
	tableID, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid table ID"})
		return
	}
	var req struct {
		OrderID int `json:"order_id"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.OrderID <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "order_id is required"})
		return
	}
	orderID := req.OrderID
	restaurantID := c.GetInt("restaurantID")
	outletID := c.GetInt("outletID")
	err = h.posOrderService.SetTable(orderID, tableID, restaurantID, outletID)
	if err != nil {
		if services.IsTableConflict(err) {
			c.JSON(http.StatusConflict, gin.H{"error": safeError(err)})
			return
		}
		c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"assigned": true})
}

// GetPOSDiscounts returns active discounts for the current restaurant.
func (h *AdminHandler) GetPOSDiscounts(c *gin.Context) {
	restaurantID := c.GetInt("restaurantID")
	currentTime := time.Now()
	discounts, err := services.ListActiveDiscounts(restaurantID, currentTime)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"discounts": discounts})
}

// ApplyPOSDiscount applies a discount to a POS order.
// Route: POST /pos/discounts â€” both IDs arrive in the JSON body.
func (h *AdminHandler) ApplyPOSDiscount(c *gin.Context) {
	var req struct {
		OrderID    int `json:"order_id"`
		DiscountID int `json:"discount_id"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.OrderID <= 0 || req.DiscountID <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "order_id and discount_id are required"})
		return
	}
	orderID, discountID := req.OrderID, req.DiscountID
	if err := h.posOrderService.ApplyDiscount(orderID, c.GetInt("restaurantID"), c.GetInt("outletID"), discountID); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"applied": true})
}

// RemovePOSDiscount removes a discount from a POS order.
// Route: DELETE /pos/discounts/:id â€” :id is the order ID.
func (h *AdminHandler) RemovePOSDiscount(c *gin.Context) {
	orderID, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid order ID"})
		return
	}
	err = services.RemoveDiscountFromOrder(orderID, c.GetInt("restaurantID"), c.GetInt("outletID"))
	if err != nil {
		posStatusError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"removed": true})
}

// CalculatePOSPrice returns an ADVISORY-ONLY price estimate for UI display.
// It never writes anything: order creation, discount changes, and payment
// always recalculate server-side via RecalculateOrderTotals, so a forged
// browser request cannot submit a cheaper total.
func (h *AdminHandler) CalculatePOSPrice(c *gin.Context) {
	// Route: GET /pos/price?item_id=.. â€” the route carries no :item_id
	// param, so the ID comes from the query string like every other
	// filter on this endpoint.
	idStr := c.Param("item_id")
	if idStr == "" {
		idStr = c.Query("item_id")
	}
	itemID, err := strconv.Atoi(idStr)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid item ID"})
		return
	}
	size := c.Query("size")
	crust := c.Query("crust")
	discountType := c.Query("discount_type")
	discountValue, _ := strconv.ParseInt(c.Query("discount_value"), 10, 64)
	taxPercent, _ := strconv.ParseInt(c.Query("tax_percent"), 10, 64)

	item, err := h.menuService.GetItemByIdentifier(strconv.Itoa(itemID))
	if err != nil || item == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "item not found"})
		return
	}
	br, err := services.ResolvePriceBreakdown(item, size, crust, discountType, discountValue, taxPercent)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"price_breakdown": br, "advisory_only": true})
}

// POS Config â€” admin-configurable foundation (restaurant-level, outlet override ready via ResolvePOSConfig)
func (h *AdminHandler) GetPOSConfig(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	outletID := c.GetInt("outletID")
	cfg, src := services.ResolvePOSConfigForEx(rid, outletID)
	c.JSON(http.StatusOK, gin.H{"pos_config": cfg, "currency": services.RestaurantCurrencyAuthority(rid), "_meta": gin.H{"source": string(src), "version": cfg.Version}})
}

func (h *AdminHandler) UpdatePOSConfig(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	var cfg services.POSConfig
	if err := c.ShouldBindJSON(&cfg); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid JSON: " + safeError(err)})
		return
	}
	if err := services.SavePOSConfig(&cfg, rid); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "update_pos_config", "pos_config", cfg)
	// SSE invalidation: pos.config_updated is cache invalidation, not payload authority
	services.BroadcastRealtimeFor(rid, 0, c.GetInt("orgID"), "pos.config_updated", map[string]interface{}{"restaurant_id": rid, "version": cfg.Version})
	saved, src := services.ResolvePOSConfigForEx(rid, 0)
	c.JSON(http.StatusOK, gin.H{"ok": true, "pos_config": saved, "currency": services.RestaurantCurrencyAuthority(rid), "_meta": gin.H{"source": string(src), "version": saved.Version}})
}

// ============================================================
// Printer Configuration â€” per-restaurant, stored in site_settings
// key 'printer_config'. Supports none | usb | network | web | browser.
// ============================================================

// GetPrinterConfig returns the current printer config for the restaurant.
func (h *AdminHandler) GetPrinterConfig(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	cfg, err := services.GetPrinterConfig(rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"printer_config": cfg})
}

// UpdatePrinterConfig saves the printer config for the restaurant.
func (h *AdminHandler) UpdatePrinterConfig(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	var cfg services.PrinterConfig
	if err := c.ShouldBindJSON(&cfg); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid JSON: " + safeError(err)})
		return
	}
	if err := services.SavePrinterConfig(&cfg, rid); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "update_printer_config", "printer_config", cfg)
	services.BroadcastRealtimeFor(rid, 0, c.GetInt("orgID"), "printer.config_updated", map[string]interface{}{"restaurant_id": rid})
	saved, _ := services.GetPrinterConfig(rid)
	c.JSON(http.StatusOK, gin.H{"ok": true, "printer_config": saved})
}

// TestPrinterConnection sends a test page to the configured printer.
// Accepts an optional body with the current config to test without saving first.
func (h *AdminHandler) TestPrinterConnection(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))

	// Try to read config from request body first (allows testing unsaved config)
	var bodyCfg services.PrinterConfig
	if err := c.ShouldBindJSON(&bodyCfg); err == nil && bodyCfg.PrinterType != "" {
		if err := services.TestPrinterConnection(&bodyCfg, h.config.RestaurantName); err != nil {
			c.JSON(http.StatusBadGateway, gin.H{"error": "printer test failed: " + safeError(err)})
			return
		}
		c.JSON(http.StatusOK, gin.H{"ok": true, "message": "test page sent to printer"})
		return
	}

	// Fall back to reading from DB
	cfg, err := services.GetPrinterConfig(rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	if cfg.PrinterType == services.PrinterTypeNone {
		c.JSON(http.StatusBadRequest, gin.H{"error": "printer not configured"})
		return
	}
	if err := services.TestPrinterConnection(cfg, h.config.RestaurantName); err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"error": "printer test failed: " + safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true, "message": "test page sent to printer"})
}

// GetPrinterStatus returns the status of the configured printer.
func (h *AdminHandler) GetPrinterStatus(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))

	cfg, err := services.GetPrinterConfig(rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}

	status := map[string]interface{}{
		"printer_type": cfg.PrinterType,
		"printer_port": cfg.PrinterPort,
		"printer_port_num": cfg.PrinterPortNum,
		"paper_width":    cfg.PaperWidth,
		"auto_print":     cfg.AutoPrint,
		"configured":     cfg.PrinterType != services.PrinterTypeNone,
	}

	// Test connection if not "none" or "browser"
	if cfg.PrinterType == services.PrinterTypeNone {
		status["status"] = "not_configured"
		c.JSON(http.StatusOK, gin.H{"printer_config": status})
		return
	}

	if cfg.PrinterType == services.PrinterTypeBrowser {
		status["status"] = "ready"
		c.JSON(http.StatusOK, gin.H{"printer_config": status})
		return
	}

	if err := services.TestPrinterConnection(cfg, h.config.RestaurantName); err != nil {
		status["status"] = "error"
		status["error"] = err.Error()
		c.JSON(http.StatusOK, gin.H{"printer_config": status})
		return
	}

	status["status"] = "online"
	c.JSON(http.StatusOK, gin.H{"printer_config": status})
}

// ManualPrintOrder prints a specific order receipt on demand.
func (h *AdminHandler) ManualPrintOrder(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid ID"})
		return
	}
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	order, err := h.orderService.GetOrderByID(id, rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	if order == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "order not found"})
		return
	}
	if err := services.ManualPrintOrderReceipt(order, h.config.RestaurantName); err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"error": "print failed: " + safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true, "message": "order printed", "order_id": id})
}

// GetPrinterTemplateConfig returns the printer template config for the restaurant.
func (h *AdminHandler) GetPrinterTemplateConfig(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	cfg, err := services.GetPrinterTemplateConfig(rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"printer_template_config": cfg})
}

// UpdatePrinterTemplateConfig saves the printer template config for the restaurant.
func (h *AdminHandler) UpdatePrinterTemplateConfig(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	var cfg services.PrinterTemplateConfig
	if err := c.ShouldBindJSON(&cfg); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid JSON: " + safeError(err)})
		return
	}
	if err := services.SavePrinterTemplateConfig(&cfg, rid); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "update_printer_template_config", "printer_template_config", cfg)
	services.InvalidatePrinterTemplateConfig(rid)
	services.BroadcastRealtimeFor(rid, 0, c.GetInt("orgID"), "printer.config_updated", map[string]interface{}{"restaurant_id": rid})
	saved, _ := services.GetPrinterTemplateConfig(rid)
	c.JSON(http.StatusOK, gin.H{"ok": true, "printer_template_config": saved})
}

// GetCoupons returns all coupons for the restaurant.
func (h *AdminHandler) GetCoupons(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	coupons, err := services.NewCouponService().List(rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"coupons": coupons})
}

// CreateCoupon creates a new coupon.
func (h *AdminHandler) CreateCoupon(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	var cfg services.CouponConfig
	if err := c.ShouldBindJSON(&cfg); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid JSON: " + safeError(err)})
		return
	}
	cfg.RestaurantID = rid
	coupon, err := services.NewCouponService().Create(&cfg)
	if err != nil {
		if ve, ok := err.(*services.CouponValidationError); ok {
			c.JSON(http.StatusBadRequest, gin.H{"error": ve.Message})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true, "coupon": coupon})
}

// UpdateCoupon updates an existing coupon.
func (h *AdminHandler) UpdateCoupon(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid ID"})
		return
	}
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	var cfg services.CouponConfig
	if err := c.ShouldBindJSON(&cfg); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid JSON: " + safeError(err)})
		return
	}
	coupon, err := services.NewCouponService().Update(id, rid, &cfg)
	if err != nil {
		if ve, ok := err.(*services.CouponValidationError); ok {
			c.JSON(http.StatusBadRequest, gin.H{"error": ve.Message})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true, "coupon": coupon})
}

// DeleteCoupon deletes a coupon.
func (h *AdminHandler) DeleteCoupon(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid ID"})
		return
	}
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	if err := services.NewCouponService().Delete(id, rid); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true, "message": "coupon deleted"})
}

// ValidateCoupon checks if a coupon can be applied to a subtotal.
func (h *AdminHandler) ValidateCoupon(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	var req struct {
		Code     string  `json:"code"`
		Subtotal float64 `json:"subtotal"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid JSON: " + safeError(err)})
		return
	}
	result, err := services.NewCouponService().Validate(req.Code, rid, req.Subtotal)
	if err != nil {
		if ve, ok := err.(*services.CouponValidationError); ok {
			auditLog(c, "validate_coupon", req.Code, map[string]interface{}{"restaurant_id": rid, "subtotal": req.Subtotal, "valid": false, "reason": ve.Message})
			c.JSON(http.StatusBadRequest, gin.H{"error": ve.Message})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "validate_coupon", req.Code, map[string]interface{}{"restaurant_id": rid, "subtotal": req.Subtotal, "valid": true, "discount": result.Discount})
	c.JSON(http.StatusOK, gin.H{"ok": true, "result": result})
}

// GetMenuCatalog returns the flat, tenant-scoped menu catalog
// (categories + items) for admin pickers. Unlike the public
// /api/menu it resolves the restaurant from the admin session,
// so an admin never sees another tenant's menu.
func (h *AdminHandler) GetMenuCatalog(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	categories, err := h.menuService.GetCategories(rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	items, err := services.GetMenuItems(rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"categories": categories, "items": items})
}

// GetCombos returns every combo for the restaurant (including inactive).
func (h *AdminHandler) GetCombos(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	combos, err := services.NewComboService().List(rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"combos": combos})
}

// CreateCombo creates a combo from a list of menu items.
func (h *AdminHandler) CreateCombo(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	var cfg services.ComboConfig
	if err := c.ShouldBindJSON(&cfg); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid JSON: " + safeError(err)})
		return
	}
	cfg.RestaurantID = rid
	combo, err := services.NewComboService().Create(&cfg)
	if err != nil {
		if ve, ok := err.(*services.ComboValidationError); ok {
			c.JSON(http.StatusBadRequest, gin.H{"error": ve.Msg})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "create_combo", combo.Name, map[string]interface{}{"id": combo.ID, "combo_price": combo.ComboPrice})
	c.JSON(http.StatusCreated, gin.H{"ok": true, "combo": combo})
}

// UpdateCombo updates an existing combo and its item list.
func (h *AdminHandler) UpdateCombo(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid ID"})
		return
	}
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	var cfg services.ComboConfig
	if err := c.ShouldBindJSON(&cfg); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid JSON: " + safeError(err)})
		return
	}
	combo, err := services.NewComboService().Update(id, rid, &cfg)
	if err != nil {
		if ve, ok := err.(*services.ComboValidationError); ok {
			c.JSON(http.StatusBadRequest, gin.H{"error": ve.Msg})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "update_combo", combo.Name, map[string]interface{}{"id": combo.ID, "combo_price": combo.ComboPrice})
	c.JSON(http.StatusOK, gin.H{"ok": true, "combo": combo})
}

// DeleteCombo removes a combo and its constituent items.
func (h *AdminHandler) DeleteCombo(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid ID"})
		return
	}
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	if err := services.NewComboService().Delete(id, rid); err != nil {
		if ve, ok := err.(*services.ComboValidationError); ok {
			c.JSON(http.StatusBadRequest, gin.H{"error": ve.Msg})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "delete_combo", strconv.Itoa(id), map[string]interface{}{"restaurant_id": rid})
	c.JSON(http.StatusOK, gin.H{"ok": true, "message": "combo deleted"})
}

// Live chat â€” SaaS bot dashboard

func (h *AdminHandler) ListConversations(c *gin.Context) {
	limit := 50
	if l := c.Query("limit"); l != "" {
		if v, err := strconv.Atoi(l); err == nil && v > 0 && v <= 100 {
			limit = v
		}
	}
	offset := 0
	if o := c.Query("offset"); o != "" {
		if v, err := strconv.Atoi(o); err == nil && v >= 0 {
			offset = v
		}
	}
	list, err := services.ListConversations(limit, offset, services.ResolveRestaurant(c.GetInt("restaurantID")))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"conversations": list})
}

func (h *AdminHandler) GetChatMessages(c *gin.Context) {
	phone := cleanPhoneParam(c.Param("phone"))
	limit := 100
	if l := c.Query("limit"); l != "" {
		if v, err := strconv.Atoi(l); err == nil && v > 0 && v <= 200 {
			limit = v
		}
	}
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	msgs, err := services.ListMessages(phone, limit, rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	state, ctx, err := services.LoadConversationForPhoneFor(phone, rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"phone":    phone,
		"state":    state,
		"context":  json.RawMessage(ctx),
		"messages": msgs,
	})
}

func (h *AdminHandler) SendChatMessage(c *gin.Context) {
	phone := cleanPhoneParam(c.Param("phone"))
	var req struct {
		Body string `json:"body" binding:"required"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || strings.TrimSpace(req.Body) == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "body is required"})
		return
	}
	body := strings.TrimSpace(req.Body)
	if len(body) > 4000 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "message too long (max 4000)"})
		return
	}
	rid, _, err := services.RequireTenant(c)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	if rid == 0 {
		rid = services.ResolveRestaurant(c.GetInt("restaurantID"))
	}
	cust, err := services.GetOrCreateCustomerFor(phone, rid)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	// Send via Evolution per-restaurant
	dest := phone
	if len(phone) == 10 {
		dest = "91" + phone
	}
	evClient := h.evolutionClient.ForRestaurant(rid)
	if err := evClient.SendText(dest, body); err != nil {
		log.Printf("[admin] WhatsApp send failed: %v", err)
		c.JSON(http.StatusBadGateway, gin.H{"error": "failed to send message"})
		return
	}
	_ = services.SaveWhatsAppMessageFor(phone, "out", body, "", rid)
	services.BroadcastRealtimeFor(rid, 0, c.GetInt("orgID"), "chat.message", map[string]interface{}{"phone": phone, "dir": "out", "restaurant_id": rid})
	// Mark takeover so bot pauses (tenant-scoped)
	if cust != nil {
		_ = services.SetConversationStateFor(phone, "HUMAN_SUPPORT", rid)
	}
	auditLog(c, "send_chat", phone, map[string]interface{}{"body": body})
	c.JSON(http.StatusOK, gin.H{"sent": true})
}

func (h *AdminHandler) SetConversationState(c *gin.Context) {
	phone := cleanPhoneParam(c.Param("phone"))
	var req struct {
		State string `json:"state" binding:"required"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "state is required"})
		return
	}
	validStates := map[string]bool{
		"IDLE": true, "MAIN_MENU": true, "CATEGORY": true, "ITEM": true,
		"SIZE": true, "CRUST": true, "QUANTITY": true, "QUANTITY_MORE": true,
		"CART_MENU": true, "CART_EDIT": true, "CART_EDIT_QTY": true,
		"FULFILLMENT": true, "NAME": true, "ADDRESS": true, "ADDRESS_CONFIRM": true,
		"LANDMARK": true, "PAYMENT": true, "CONFIRMATION": true,
		"HUMAN_SUPPORT": true, "PROFILE_NAME": true, "PROFILE_ADDR": true,
	}
	if !validStates[req.State] {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid conversation state"})
		return
	}
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	if err := services.SetConversationStateFor(phone, req.State, rid); err != nil {
		if err == services.ErrTenantRequired {
			c.JSON(http.StatusBadRequest, gin.H{"error": "customer not found in this restaurant"})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, gin.H{"state": req.State})
}

func (h *AdminHandler) GetMeAdmin(c *gin.Context) {
	u, _ := c.Get("adminUser")
	if au, ok := u.(*adminUserCtx); ok && au != nil {
		// org/restaurant are additive; existing clients ignore extras.
		c.JSON(http.StatusOK, gin.H{
			"id": au.ID, "name": au.Name, "role": au.Role,
			"organization_id": c.GetInt("orgID"),
			"restaurant_id":   c.GetInt("restaurantID"),
			"outlet_id":       c.GetInt("outletID"),
		})
		return
	}
	// env owner fallback
	c.JSON(http.StatusOK, gin.H{"id": 0, "name": "owner", "role": "owner"})
}

func (h *AdminHandler) ListAdminUsers(c *gin.Context) {
	rows, err := database.DB.Query(
		`SELECT id, name, role, active, created_at::text, last_seen_at::text FROM users WHERE organization_id=$1 ORDER BY id`,
		c.GetInt("orgID"))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	defer rows.Close()
	var out []map[string]interface{}
	for rows.Next() {
		var id int
		var name, role, created, lastSeen sql.NullString
		var active bool
		_ = rows.Scan(&id, &name, &role, &active, &created, &lastSeen)
		out = append(out, map[string]interface{}{"id": id, "name": name.String, "role": role.String, "active": active, "created_at": created.String, "last_seen_at": lastSeen.String})
	}
	if out == nil {
		out = []map[string]interface{}{}
	}
	c.JSON(http.StatusOK, gin.H{"users": out})
}

// generateAdminKey returns a high-entropy key; only its hash is stored.
func generateAdminKey() (string, error) {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// RotateAdminKey rotates the authenticated admin user's own key. Returns the
// new plaintext key exactly once (only its hash is stored). The env master key
// remains a break-glass credential and is not rotatable at runtime.
func (h *AdminHandler) RotateAdminKey(c *gin.Context) {
	u, ok := c.Get("adminUser")
	if !ok || u == nil {
		c.JSON(http.StatusUnauthorized, gin.H{"error": "unauthorized"})
		return
	}
	ctx, isCtx := u.(*adminUserCtx)
	if !isCtx || ctx.ID == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "env master key cannot be rotated via API â€” update BOT_ADMIN_KEY and restart"})
		return
	}
	newKey, err := generateAdminKey() // high-entropy hex
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "key generation failed"})
		return
	}
	res, err := database.DB.Exec(`UPDATE users SET key_hash=$1, updated_at=NOW() WHERE id=$2 AND organization_id=$3`, hashAdminKey(newKey), ctx.ID, c.GetInt("orgID"))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "rotation failed"})
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		c.JSON(http.StatusNotFound, gin.H{"error": "user not found"})
		return
	}
	auditLog(c, "admin_key_rotated", "self", map[string]interface{}{"user_id": ctx.ID})
	c.JSON(http.StatusOK, gin.H{"key": newKey, "warning": "save this key now â€” it will not be shown again"})
}

func (h *AdminHandler) CreateAdminUser(c *gin.Context) {
	var req struct {
		Name string `json:"name" binding:"required"`
		Role string `json:"role" binding:"required"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
		return
	}
	if len(req.Name) > 100 || len(strings.TrimSpace(req.Name)) == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "name must be 1..100 characters"})
		return
	}
	if req.Role != "owner" && req.Role != "manager" && req.Role != "kitchen" && req.Role != "cashier" && req.Role != "viewer" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "role must be owner/manager/kitchen/cashier/viewer"})
		return
	}
	// generate key
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "cannot generate key"})
		return
	}
	plain := hex.EncodeToString(b)
	hash := hashAdminKey(plain)
	var id int
	err := database.DB.QueryRow(
		`INSERT INTO users (organization_id, name, key_hash, role) VALUES ($1,$2,$3,$4) RETURNING id`,
		c.GetInt("orgID"), req.Name, hash, req.Role).Scan(&id)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "create_admin_user", req.Name, map[string]string{"role": req.Role, "id": strconv.Itoa(id)})
	c.JSON(http.StatusCreated, gin.H{"id": id, "name": req.Name, "role": req.Role, "key": plain})
}

func (h *AdminHandler) DeleteAdminUser(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid ID"})
		return
	}
	orgID := c.GetInt("orgID")
	// Never let an owner delete themselves or the organization's last owner.
	if u, _ := c.Get("tenantUser"); u != nil {
		if tu, ok := u.(*tenantUser); ok && tu != nil && tu.UserID == id {
			c.JSON(http.StatusBadRequest, gin.H{"error": "cannot delete your own account"})
			return
		}
	}
	var targetRole string
	_ = database.DB.QueryRow(`SELECT role FROM users WHERE id=$1 AND organization_id=$2`, id, orgID).Scan(&targetRole)
	if targetRole == "owner" {
		var owners int
		_ = database.DB.QueryRow(`SELECT COUNT(*) FROM users WHERE organization_id=$1 AND role='owner' AND active=true`, orgID).Scan(&owners)
		if owners <= 1 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "cannot delete the last owner"})
			return
		}
	}
	res, err := database.DB.Exec(`DELETE FROM users WHERE id=$1 AND organization_id=$2`,
		id, orgID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		c.JSON(http.StatusNotFound, gin.H{"error": "user not found"})
		return
	}
	auditLog(c, "delete_admin_user", strconv.Itoa(id), nil)
	c.JSON(http.StatusOK, gin.H{"deleted": true})
}

func (h *AdminHandler) GetAuditLog(c *gin.Context) {
	limit := 50
	if l := c.Query("limit"); l != "" {
		if v, err := strconv.Atoi(l); err == nil && v > 0 && v <= 200 {
			limit = v
		}
	}
	// Audit writes fall back to the bootstrap org (1) when the request has no
	// org context (e.g. the env owner). Use the SAME fallback here or every
	// env-owner audit entry becomes invisible to the audit page.
	orgID := c.GetInt("orgID")
	if orgID <= 0 {
		orgID = 1
	}
	rows, err := database.DB.Query(
		`SELECT id, COALESCE(admin_name,'') , action, COALESCE(target,''), COALESCE(details::text,'{}'), COALESCE(ip,''), created_at::text FROM admin_audit_log WHERE organization_id=$2 ORDER BY id DESC LIMIT $1`,
		limit, orgID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	defer rows.Close()
	var out []map[string]interface{}
	for rows.Next() {
		var id int
		var admin, action, target, details, ip, at string
		_ = rows.Scan(&id, &admin, &action, &target, &details, &ip, &at)
		out = append(out, map[string]interface{}{"id": id, "admin_name": admin, "action": action, "target": target, "details": details, "ip": ip, "created_at": at})
	}
	if out == nil {
		out = []map[string]interface{}{}
	}
	c.JSON(http.StatusOK, gin.H{"logs": out})
}

func (h *AdminHandler) GetAnalytics(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	// Param-aware dashboard (backward compat: no params = 7d)
	var from, to *time.Time
	if f := c.Query("from"); f != "" {
		if t, err := time.Parse("2006-01-02", f); err == nil {
			from = &t
		}
	}
	if tStr := c.Query("to"); tStr != "" {
		if t, err := time.Parse("2006-01-02", tStr); err == nil {
			to = &t
		}
	}
	var outletID *int
	if s := c.Query("outlet_id"); s != "" {
		if v, err := strconv.Atoi(s); err == nil {
			outletID = &v
		}
	}
	source := c.Query("source")
	granularity := c.Query("granularity")
	result, err := services.GetDashboard(services.DashboardParams{
		RestaurantID: rid,
		OutletID:     outletID,
		From:         from,
		To:           to,
		Granularity:  granularity,
		Source:       source,
	})
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to load analytics"})
		return
	}
	c.Header("Cache-Control", "private, max-age=60")
	c.JSON(http.StatusOK, result)
}

func (h *AdminHandler) GetAnalyticsCohort(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	months := 6
	if s := c.Query("months"); s != "" {
		if v, err := strconv.Atoi(s); err == nil && v > 0 && v <= 12 {
			months = v
		}
	}
	result, err := services.GetCohort(rid, months)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to load cohort"})
		return
	}
	c.Header("Cache-Control", "private, max-age=120")
	c.JSON(http.StatusOK, result)
}

func (h *AdminHandler) GetAnalyticsFunnel(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	from, to := time.Now().AddDate(0, 0, -6), time.Now()
	if f := c.Query("from"); f != "" {
		if t, err := time.Parse("2006-01-02", f); err == nil {
			from = t
		}
	}
	if tStr := c.Query("to"); tStr != "" {
		if t, err := time.Parse("2006-01-02", tStr); err == nil {
			to = t
		}
	}
	result, err := services.GetFunnel(rid, from, to)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to load funnel"})
		return
	}
	c.Header("Cache-Control", "private, max-age=60")
	c.JSON(http.StatusOK, result)
}

func (h *AdminHandler) GetAnalyticsBreakdown(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	dim := c.Query("dim")
	if dim == "" {
		dim = c.Query("dimension")
	}
	from, to := time.Now().AddDate(0, 0, -6), time.Now()
	if f := c.Query("from"); f != "" {
		if t, err := time.Parse("2006-01-02", f); err == nil {
			from = t
		}
	}
	if tStr := c.Query("to"); tStr != "" {
		if t, err := time.Parse("2006-01-02", tStr); err == nil {
			to = t
		}
	}
	result, err := services.GetBreakdown(rid, dim, from, to)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to load breakdown"})
		return
	}
	c.Header("Cache-Control", "private, max-age=60")
	c.JSON(http.StatusOK, gin.H{"breakdown": result})
}

// --- Settings: outlets + restaurant config ---

func (h *AdminHandler) GetOutletsAdmin(c *gin.Context) {
	rows, err := database.DB.Query(
		`SELECT id, slug, name, address_lines, phones, delivery_hours, online_ordering, active, sort_order FROM outlets WHERE restaurant_id=$1 ORDER BY sort_order, name`,
		services.ResolveRestaurant(c.GetInt("restaurantID")))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	defer rows.Close()
	type Outlet struct {
		ID             int      `json:"id"`
		Slug           string   `json:"slug"`
		Name           string   `json:"name"`
		AddressLines   []string `json:"address_lines"`
		Phones         []string `json:"phones"`
		DeliveryHours  string   `json:"delivery_hours"`
		OnlineOrdering bool     `json:"online_ordering"`
		Active         bool     `json:"active"`
		SortOrder      int      `json:"sort_order"`
	}
	var out []Outlet
	for rows.Next() {
		var o Outlet
		var addr, ph []string
		// lib/pq array handling via string scan
		var addrStr, phStr sql.NullString
		// use pq.Array
		// fallback: scan as string then parse
		if err := rows.Scan(&o.ID, &o.Slug, &o.Name, (*stringSlice)(&o.AddressLines), (*stringSlice)(&o.Phones), &o.DeliveryHours, &o.OnlineOrdering, &o.Active, &o.SortOrder); err != nil {
			// try fallback scan as string
			_ = addrStr
			_ = phStr
			_ = addr
			_ = ph
			c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
			return
		}
		out = append(out, o)
	}
	c.JSON(http.StatusOK, gin.H{"outlets": out})
}

func (h *AdminHandler) CreateOutlet(c *gin.Context) {
	var req struct {
		Slug           string   `json:"slug" binding:"required"`
		Name           string   `json:"name" binding:"required"`
		AddressLines   []string `json:"address_lines"`
		Phones         []string `json:"phones"`
		DeliveryHours  string   `json:"delivery_hours"`
		OnlineOrdering *bool    `json:"online_ordering"`
		SortOrder      int      `json:"sort_order"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
		return
	}
	if len(req.Slug) > 100 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "slug too long (max 100 characters)"})
		return
	}
	if len(req.Name) > 200 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "name too long (max 200 characters)"})
		return
	}
	if len(req.AddressLines) > 10 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "too many address lines (max 10)"})
		return
	}
	for _, s := range req.AddressLines {
		if len(s) > 500 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "address line too long (max 500)"})
			return
		}
	}
	if len(req.Phones) > 10 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "too many phones (max 10)"})
		return
	}
	for _, p := range req.Phones {
		if len(p) > 20 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "phone too long (max 20)"})
			return
		}
	}
	if len(req.DeliveryHours) > 200 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "delivery hours too long (max 200)"})
		return
	}
	if req.SortOrder < -10000 || req.SortOrder > 10000 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "sort order out of range"})
		return
	}
	online := true
	if req.OnlineOrdering != nil {
		online = *req.OnlineOrdering
	}
	if req.DeliveryHours == "" {
		req.DeliveryHours = "11:00 AM to 04:00 AM"
	}
	var id int
	err := database.DB.QueryRow(`
		INSERT INTO outlets (restaurant_id, slug, name, address_lines, phones, delivery_hours, online_ordering, sort_order)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id
	`, services.ResolveRestaurant(c.GetInt("restaurantID")), req.Slug, req.Name, stringSlice(req.AddressLines), stringSlice(req.Phones), req.DeliveryHours, online, req.SortOrder).Scan(&id)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusCreated, gin.H{"id": id, "slug": req.Slug})
}

func (h *AdminHandler) UpdateOutlet(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid ID"})
		return
	}
	var req struct {
		Name           *string  `json:"name"`
		AddressLines   []string `json:"address_lines"`
		Phones         []string `json:"phones"`
		DeliveryHours  *string  `json:"delivery_hours"`
		OnlineOrdering *bool    `json:"online_ordering"`
		Active         *bool    `json:"active"`
		SortOrder      *int     `json:"sort_order"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
		return
	}
	if req.Name != nil && len(*req.Name) > 200 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "name too long (max 200)"})
		return
	}
	if req.AddressLines != nil {
		if len(req.AddressLines) > 10 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "too many address lines (max 10)"})
			return
		}
		for _, s := range req.AddressLines {
			if len(s) > 500 {
				c.JSON(http.StatusBadRequest, gin.H{"error": "address line too long (max 500)"})
				return
			}
		}
	}
	if req.Phones != nil {
		if len(req.Phones) > 10 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "too many phones (max 10)"})
			return
		}
		for _, p := range req.Phones {
			if len(p) > 20 {
				c.JSON(http.StatusBadRequest, gin.H{"error": "phone too long (max 20)"})
				return
			}
		}
	}
	if req.DeliveryHours != nil && len(*req.DeliveryHours) > 200 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "delivery hours too long (max 200)"})
		return
	}
	if req.SortOrder != nil && (*req.SortOrder < -10000 || *req.SortOrder > 10000) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "sort order out of range"})
		return
	}
	// build dynamic update
	set := []string{}
	args := []interface{}{}
	n := 1
	if req.Name != nil {
		set = append(set, "name=$"+strconv.Itoa(n))
		args = append(args, *req.Name)
		n++
	}
	if req.AddressLines != nil {
		set = append(set, "address_lines=$"+strconv.Itoa(n))
		args = append(args, stringSlice(req.AddressLines))
		n++
	}
	if req.Phones != nil {
		set = append(set, "phones=$"+strconv.Itoa(n))
		args = append(args, stringSlice(req.Phones))
		n++
	}
	if req.DeliveryHours != nil {
		set = append(set, "delivery_hours=$"+strconv.Itoa(n))
		args = append(args, *req.DeliveryHours)
		n++
	}
	if req.OnlineOrdering != nil {
		set = append(set, "online_ordering=$"+strconv.Itoa(n))
		args = append(args, *req.OnlineOrdering)
		n++
	}
	if req.Active != nil {
		set = append(set, "active=$"+strconv.Itoa(n))
		args = append(args, *req.Active)
		n++
	}
	if req.SortOrder != nil {
		set = append(set, "sort_order=$"+strconv.Itoa(n))
		args = append(args, *req.SortOrder)
		n++
	}
	if len(set) == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "no fields"})
		return
	}
	set = append(set, "updated_at=CURRENT_TIMESTAMP")
	args = append(args, id)
	n++
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	args = append(args, rid)
	res, err := database.DB.Exec(`UPDATE outlets SET `+strings.Join(set, ", ")+` WHERE id=$`+strconv.Itoa(n-1)+` AND restaurant_id=$`+strconv.Itoa(n), args...)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to update outlet"})
		return
	}
	if affected, _ := res.RowsAffected(); affected == 0 {
		c.JSON(http.StatusNotFound, gin.H{"error": "outlet not found"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"updated": true})
}

func (h *AdminHandler) DeleteOutlet(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid ID"})
		return
	}
	res, err := database.DB.Exec(`DELETE FROM outlets WHERE id=$1 AND restaurant_id=$2`,
		id, services.ResolveRestaurant(c.GetInt("restaurantID")))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to delete outlet (it may still have orders)"})
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		c.JSON(http.StatusNotFound, gin.H{"error": "outlet not found"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"deleted": true})
}

func (h *AdminHandler) GetConfigAdmin(c *gin.Context) {
	var row struct {
		ID           int    `json:"id"`
		Name         string `json:"name"`
		Phone        string `json:"phone"`
		Address      string `json:"address"`
		MapURL       string `json:"map_url"`
		OpeningHours string `json:"opening_hours"`
		DeliveryArea string `json:"delivery_area"`
		PaymentInfo  string `json:"payment_info"`
		SupportPhone string `json:"support_phone"`
	}
	err := database.DB.QueryRow(
		`SELECT id, name, phone, address, map_url, opening_hours::text, delivery_area::text, payment_info::text, support_phone FROM restaurant_config WHERE restaurant_id=$1 LIMIT 1`,
		services.ResolveRestaurant(c.GetInt("restaurantID"))).Scan(&row.ID, &row.Name, &row.Phone, &row.Address, &row.MapURL, &row.OpeningHours, &row.DeliveryArea, &row.PaymentInfo, &row.SupportPhone)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	c.JSON(http.StatusOK, row)
}

func (h *AdminHandler) UpdateConfigAdmin(c *gin.Context) {
	var req struct {
		Name         *string `json:"name"`
		Phone        *string `json:"phone"`
		Address      *string `json:"address"`
		MapURL       *string `json:"map_url"`
		OpeningHours *string `json:"opening_hours"`
		DeliveryArea *string `json:"delivery_area"`
		PaymentInfo  *string `json:"payment_info"`
		SupportPhone *string `json:"support_phone"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": safeError(err)})
		return
	}
	if req.Name != nil && len(*req.Name) > 200 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "name too long (max 200)"})
		return
	}
	if req.Phone != nil && len(*req.Phone) > 15 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "phone too long (max 15)"})
		return
	}
	if req.Address != nil && len(*req.Address) > 500 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "address too long (max 500)"})
		return
	}
	if req.MapURL != nil && len(*req.MapURL) > 500 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "map_url too long (max 500)"})
		return
	}
	if req.SupportPhone != nil && len(*req.SupportPhone) > 15 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "support_phone too long (max 15)"})
		return
	}
	set := []string{}
	args := []interface{}{}
	n := 1
	if req.Name != nil {
		set = append(set, "name=$"+strconv.Itoa(n))
		args = append(args, *req.Name)
		n++
	}
	if req.Phone != nil {
		set = append(set, "phone=$"+strconv.Itoa(n))
		args = append(args, *req.Phone)
		n++
	}
	if req.Address != nil {
		set = append(set, "address=$"+strconv.Itoa(n))
		args = append(args, *req.Address)
		n++
	}
	if req.MapURL != nil {
		set = append(set, "map_url=$"+strconv.Itoa(n))
		args = append(args, *req.MapURL)
		n++
	}
	if req.OpeningHours != nil {
		set = append(set, "opening_hours=$"+strconv.Itoa(n)+"::jsonb")
		args = append(args, *req.OpeningHours)
		n++
	}
	if req.DeliveryArea != nil {
		set = append(set, "delivery_area=$"+strconv.Itoa(n)+"::jsonb")
		args = append(args, *req.DeliveryArea)
		n++
	}
	if req.PaymentInfo != nil {
		set = append(set, "payment_info=$"+strconv.Itoa(n)+"::jsonb")
		args = append(args, *req.PaymentInfo)
		n++
	}
	if req.SupportPhone != nil {
		set = append(set, "support_phone=$"+strconv.Itoa(n))
		args = append(args, *req.SupportPhone)
		n++
	}
	if len(set) == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "no fields"})
		return
	}
	set = append(set, "updated_at=CURRENT_TIMESTAMP")
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	args = append(args, rid)
	res, err := database.DB.Exec(`UPDATE restaurant_config SET `+strings.Join(set, ", ")+` WHERE restaurant_id=$`+strconv.Itoa(n), args...)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": safeError(err)})
		return
	}
	if affected, _ := res.RowsAffected(); affected == 0 {
		c.JSON(http.StatusNotFound, gin.H{"error": "restaurant config not found"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"updated": true})
}

// helper for pq array
type stringSlice []string

func (s *stringSlice) Scan(src interface{}) error {
	// pq array comes as string like "{a,b}" â€” parse
	if src == nil {
		*s = []string{}
		return nil
	}
	var str string
	switch v := src.(type) {
	case string:
		str = v
	case []byte:
		str = string(v)
	default:
		return nil
	}
	// simple parser for TEXT[]: "{a,\"b c\",d}"
	str = strings.Trim(str, "{}")
	if str == "" {
		*s = []string{}
		return nil
	}
	// split by "," but handle quoted
	var out []string
	var cur strings.Builder
	inQuote := false
	for i, r := range str {
		if r == '"' {
			inQuote = !inQuote
			continue
		}
		if r == ',' && !inQuote {
			out = append(out, cur.String())
			cur.Reset()
			continue
		}
		// handle escaped?
		cur.WriteRune(r)
		_ = i
	}
	out = append(out, cur.String())
	// trim spaces/quotes
	for i, v := range out {
		out[i] = strings.Trim(v, `" `)
	}
	*s = out
	return nil
}

func (s stringSlice) Value() (interface{}, error) {
	// encode as postgres array literal
	if len(s) == 0 {
		return "{}", nil
	}
	var b strings.Builder
	b.WriteString("{")
	for i, v := range s {
		if i > 0 {
			b.WriteString(",")
		}
		// quote if contains comma/space/quote
		if strings.Contains(v, ",") || strings.Contains(v, `"`) || strings.Contains(v, " ") {
			b.WriteString(`"` + strings.ReplaceAll(v, `"`, `\"`) + `"`)
		} else {
			b.WriteString(v)
		}
	}
	b.WriteString("}")
	return b.String(), nil
}

func cleanPhoneParam(phone string) string {
	for _, suffix := range []string{"@s.whatsapp.net", "@lid", "@g.us", "@broadcast", "@newsletter"} {
		phone = strings.ReplaceAll(phone, suffix, "")
	}
	cleaned := strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, phone)
	if len(cleaned) == 12 && strings.HasPrefix(cleaned, "91") {
		return cleaned[2:]
	}
	if len(cleaned) == 11 && cleaned[0] == '0' {
		return cleaned[1:]
	}
	return cleaned
}

// ------------------------------------------------------------------
// Bot Message Templates (configurable WhatsApp responses)
// ------------------------------------------------------------------

// BotMessageService is a lazy accessor â€” initialized once in main.go.
var botMsgSvc *services.BotMessageService

func SetBotMessageService(svc *services.BotMessageService) {
	botMsgSvc = svc
}

// ListBotMessages returns all message templates grouped by category.
func (h *AdminHandler) ListBotMessages(c *gin.Context) {
	if botMsgSvc == nil {
		c.JSON(500, gin.H{"error": "bot message service not initialized"})
		return
	}
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	messages := botMsgSvc.GetAllMessages(rid)
	c.JSON(200, gin.H{"messages": messages, "categories": botMsgSvc.GetMessageCategories(rid)})
}

// GetBotMessage returns a single message template by key.
func (h *AdminHandler) GetBotMessage(c *gin.Context) {
	if botMsgSvc == nil {
		c.JSON(500, gin.H{"error": "bot message service not initialized"})
		return
	}
	key := c.Param("key")
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	msg, found := botMsgSvc.GetMessage(key, rid)
	if !found {
		c.JSON(404, gin.H{"error": "message not found"})
		return
	}
	c.JSON(200, gin.H{"message": msg})
}

// UpdateBotMessage updates a single message template.
func (h *AdminHandler) UpdateBotMessage(c *gin.Context) {
	if botMsgSvc == nil {
		c.JSON(500, gin.H{"error": "bot message service not initialized"})
		return
	}
	key := c.Param("key")
	var req struct {
		MessageText string  `json:"message_text"`
		ImageURL    *string `json:"image_url"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(400, gin.H{"error": "invalid request"})
		return
	}
	if strings.TrimSpace(req.MessageText) == "" {
		c.JSON(400, gin.H{"error": "message_text is required"})
		return
	}
	if len(req.MessageText) > 4000 {
		c.JSON(400, gin.H{"error": "message_text too long (max 4000)"})
		return
	}
	if req.ImageURL != nil && len(*req.ImageURL) > 2048 {
		c.JSON(400, gin.H{"error": "image_url too long (max 2048)"})
		return
	}
	if err := botMsgSvc.UpdateMessage(key, req.MessageText, req.ImageURL, services.ResolveRestaurant(c.GetInt("restaurantID"))); err != nil {
		c.JSON(500, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "bot_message_updated", key, nil)
	c.JSON(200, gin.H{"ok": true})
}

// ResetBotMessage resets a single message to compiled-in default.
func (h *AdminHandler) ResetBotMessage(c *gin.Context) {
	if botMsgSvc == nil {
		c.JSON(500, gin.H{"error": "bot message service not initialized"})
		return
	}
	key := c.Param("key")
	if err := botMsgSvc.ResetMessage(key, services.ResolveRestaurant(c.GetInt("restaurantID"))); err != nil {
		c.JSON(500, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "bot_message_reset", key, nil)
	c.JSON(200, gin.H{"ok": true})
}

// ResetAllBotMessages resets all messages to compiled-in defaults.
func (h *AdminHandler) ResetAllBotMessages(c *gin.Context) {
	if botMsgSvc == nil {
		c.JSON(500, gin.H{"error": "bot message service not initialized"})
		return
	}
	if err := botMsgSvc.ResetAllMessages(services.ResolveRestaurant(c.GetInt("restaurantID"))); err != nil {
		c.JSON(500, gin.H{"error": safeError(err)})
		return
	}
	auditLog(c, "bot_messages_reset_all", "all", nil)
	c.JSON(200, gin.H{"ok": true})
}

// RenderBotMessagePreview renders a message with sample data for preview.
func (h *AdminHandler) RenderBotMessagePreview(c *gin.Context) {
	if botMsgSvc == nil {
		c.JSON(500, gin.H{"error": "bot message service not initialized"})
		return
	}
	key := c.Param("key")
	var req struct {
		Data map[string]interface{} `json:"data"`
	}
	_ = c.ShouldBindJSON(&req)
	if req.Data == nil {
		req.Data = sampleData(key)
	}
	rendered := botMsgSvc.Render(key, req.Data)
	resp := gin.H{"rendered": rendered}
	if msg, found := botMsgSvc.GetMessage(key, services.ResolveRestaurant(c.GetInt("restaurantID"))); found && strings.TrimSpace(msg.ImageURL) != "" {
		resp["image_url"] = msg.ImageURL
	}
	c.JSON(200, resp)
}

func sampleData(key string) map[string]interface{} {
	return map[string]interface{}{
		"RestaurantName": "My Restaurant",
		"Name":           "John",
		"Phone":          "9876543210",
		"ItemCount":      3,
		"State":          "Category",
		"CategoryName":   "Veg Pizzas",
		"ItemName":       "Margherita",
		"Size":           "Medium",
		"CrustName":      "Thin Crust",
		"Price":          385,
		"Quantity":       2,
		"Total":          770,
		"Subtotal":       770,
		"OrderNumber":    "ORD-20260901-0001",
		"Address":        "123 Main Street, Springfield",
		"Payment":        "Cash",
		"DeliveryType":   "Delivery",
		"Emoji":          "\U0001F355",
		"Status":         "Confirmed",
		"Date":           "01 Sep, 3:00 PM",
		"Error":          "Item unavailable",
		"Count":          2,
		"Code":           "123456",
		"Order":          "ORD-20260901-0001",
		"CartCount":      2,
		"KitchenHours":   "11 AM - 11 PM",
		"DeliveryHours":  "11 AM - 4 AM",
		"Options":        "Type 'menu' to start over.",
		"AddressBlock":   "123 Main Street, Springfield",
		"ThankSuffix":    ", John",
		"Items":          "2 x Margherita\nMedium\nRs.770",
	}
}

// ---------- Business Configuration ----------

func (h *AdminHandler) GetBusinessConfig(c *gin.Context) {
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	cfg, src := services.LoadBusinessConfigForEx(rid)
	c.JSON(200, gin.H{"config": cfg, "currency": services.RestaurantCurrencyAuthority(rid), "_meta": gin.H{"source": string(src)}})
}

func (h *AdminHandler) UpdateBusinessConfig(c *gin.Context) {
	var cfg services.BusinessConfig
	if err := c.ShouldBindJSON(&cfg); err != nil {
		c.JSON(400, gin.H{"error": "invalid JSON"})
		return
	}
	if err := services.SaveBusinessConfig(&cfg, services.ResolveRestaurant(c.GetInt("restaurantID"))); err != nil {
		c.JSON(500, gin.H{"error": "failed to save: " + safeError(err)})
		return
	}
	// Reload in all engines
	services.ReloadBizConfig()
	auditLog(c, "update_business_config", "updated business configuration", "business_config")
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	c.JSON(200, gin.H{"ok": true, "config": cfg, "currency": services.RestaurantCurrencyAuthority(rid)})
}

func (h *AdminHandler) ReloadBusinessConfig(c *gin.Context) {
	services.ReloadBizConfig()
	auditLog(c, "reload_business_config", "reloaded business configuration from DB", "business_config")
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	c.JSON(200, gin.H{"ok": true, "config": services.GetBizConfig(), "currency": services.RestaurantCurrencyAuthority(rid)})
}

// ---------- Crust Management ----------

func (h *AdminHandler) GetCrustsAdmin(c *gin.Context) {
	rows, err := database.DB.Query(`
		SELECT id, slug, name, COALESCE(description,''),
		       COALESCE(price_regular,0), COALESCE(price_medium,0), COALESCE(price_large,0),
		       active, sort_order
		FROM menu_crusts WHERE restaurant_id=$1 ORDER BY sort_order
	`, services.ResolveRestaurant(c.GetInt("restaurantID")))
	if err != nil {
		c.JSON(500, gin.H{"error": "failed to load crusts"})
		return
	}
	defer rows.Close()

	type Crust struct {
		ID           int     `json:"id"`
		Slug         string  `json:"slug"`
		Name         string  `json:"name"`
		Description  string  `json:"description"`
		PriceRegular float64 `json:"price_regular"`
		PriceMedium  float64 `json:"price_medium"`
		PriceLarge   float64 `json:"price_large"`
		Active       bool    `json:"active"`
		SortOrder    int     `json:"sort_order"`
	}
	var crusts []Crust
	for rows.Next() {
		var cr Crust
		if err := rows.Scan(&cr.ID, &cr.Slug, &cr.Name, &cr.Description, &cr.PriceRegular, &cr.PriceMedium, &cr.PriceLarge, &cr.Active, &cr.SortOrder); err != nil {
			c.JSON(500, gin.H{"error": "failed to scan crust"})
			return
		}
		crusts = append(crusts, cr)
	}
	c.JSON(200, crusts)
}

func (h *AdminHandler) CreateCrust(c *gin.Context) {
	var req struct {
		Slug         string  `json:"slug"`
		Name         string  `json:"name"`
		Description  string  `json:"description"`
		PriceRegular float64 `json:"price_regular"`
		PriceMedium  float64 `json:"price_medium"`
		PriceLarge   float64 `json:"price_large"`
		SortOrder    int     `json:"sort_order"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(400, gin.H{"error": "invalid JSON"})
		return
	}
	if req.Slug == "" || req.Name == "" {
		c.JSON(400, gin.H{"error": "slug and name required"})
		return
	}
	if len(req.Slug) > 60 || len(req.Name) > 100 {
		c.JSON(400, gin.H{"error": "slug max 60, name max 100"})
		return
	}
	if len(req.Description) > 1000 {
		c.JSON(400, gin.H{"error": "description too long (max 1000)"})
		return
	}
	for _, p := range []float64{req.PriceRegular, req.PriceMedium, req.PriceLarge} {
		if p < 0 || p > 100000 {
			c.JSON(400, gin.H{"error": "crust price must be 0..100000"})
			return
		}
	}
	if req.SortOrder < -10000 || req.SortOrder > 10000 {
		c.JSON(400, gin.H{"error": "sort order out of range"})
		return
	}
	var id int
	err := database.DB.QueryRow(`
		INSERT INTO menu_crusts (slug, name, description, price_regular, price_medium, price_large, sort_order, restaurant_id)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id
	`, req.Slug, req.Name, req.Description, req.PriceRegular, req.PriceMedium, req.PriceLarge, req.SortOrder,
		services.ResolveRestaurant(c.GetInt("restaurantID"))).Scan(&id)
	if err != nil {
		c.JSON(500, gin.H{"error": "failed to create crust: " + safeError(err)})
		return
	}
	auditLog(c, "create_crust", "created crust: "+req.Name, req.Name)
	c.JSON(201, gin.H{"id": id, "slug": req.Slug, "name": req.Name})
}

func (h *AdminHandler) UpdateCrust(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(400, gin.H{"error": "invalid id"})
		return
	}
	// F5: pointers + presence so a partial update does NOT reset omitted
	// prices to 0 / clear active / reset sort order.
	var req struct {
		Slug         *string  `json:"slug"`
		Name         *string  `json:"name"`
		Description  *string  `json:"description"`
		PriceRegular *float64 `json:"price_regular"`
		PriceMedium  *float64 `json:"price_medium"`
		PriceLarge   *float64 `json:"price_large"`
		Active       *bool    `json:"active"`
		SortOrder    *int     `json:"sort_order"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(400, gin.H{"error": "invalid JSON"})
		return
	}
	if req.Slug != nil && len(*req.Slug) > 60 || req.Name != nil && len(*req.Name) > 100 {
		c.JSON(400, gin.H{"error": "slug max 60, name max 100"})
		return
	}
	if req.Description != nil && len(*req.Description) > 1000 {
		c.JSON(400, gin.H{"error": "description too long (max 1000)"})
		return
	}
	for _, p := range []*float64{req.PriceRegular, req.PriceMedium, req.PriceLarge} {
		if p != nil && (*p < 0 || *p > 100000) {
			c.JSON(400, gin.H{"error": "crust price must be 0..100000"})
			return
		}
	}
	if req.SortOrder != nil && (*req.SortOrder < -10000 || *req.SortOrder > 10000) {
		c.JSON(400, gin.H{"error": "sort order out of range"})
		return
	}
	res, err := database.DB.Exec(`
		UPDATE menu_crusts SET slug=COALESCE($1,slug), name=COALESCE($2,name), description=COALESCE($3,description),
		       price_regular=COALESCE($4,price_regular), price_medium=COALESCE($5,price_medium), price_large=COALESCE($6,price_large),
		       active=COALESCE($7,active), sort_order=COALESCE($8,sort_order)
		WHERE id=$9 AND restaurant_id=$10
	`, req.Slug, req.Name, req.Description, req.PriceRegular, req.PriceMedium, req.PriceLarge, req.Active, req.SortOrder, id,
		services.ResolveRestaurant(c.GetInt("restaurantID")))
	if err != nil {
		c.JSON(500, gin.H{"error": "failed to update crust"})
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		c.JSON(404, gin.H{"error": "crust not found"})
		return
	}
	auditName := ""
	if req.Name != nil {
		auditName = *req.Name
	}
	auditLog(c, "update_crust", "updated crust: "+auditName, auditName)
	c.JSON(200, gin.H{"ok": true})
}

func (h *AdminHandler) DeleteCrust(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		c.JSON(400, gin.H{"error": "invalid id"})
		return
	}
	rid := services.ResolveRestaurant(c.GetInt("restaurantID"))
	var name string
	database.DB.QueryRow(`SELECT name FROM menu_crusts WHERE id=$1 AND restaurant_id=$2`, id, rid).Scan(&name)
	res, err := database.DB.Exec(`DELETE FROM menu_crusts WHERE id=$1 AND restaurant_id=$2`, id, rid)
	if err != nil {
		c.JSON(500, gin.H{"error": "failed to delete crust"})
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		c.JSON(404, gin.H{"error": "crust not found"})
		return
	}
	auditLog(c, "delete_crust", "deleted crust: "+name, name)
	c.JSON(200, gin.H{"ok": true})
}
