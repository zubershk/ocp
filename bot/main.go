package main

import (
	"context"
	"crypto/subtle"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/joho/godotenv"
	"orangecheesepizza/bot/admin"
	"orangecheesepizza/bot/config"
	"orangecheesepizza/bot/database"
	"orangecheesepizza/bot/handlers"
	"orangecheesepizza/bot/services"
)

const maxRequestBodySize = 1 << 20 // 1 MB

// runMigrationsOnly applies migrations + bootstrap seeds then exits. Used by
// the one-shot init container so app replicas start with SKIP_MIGRATIONS=1.
func runMigrationsOnly() {
	for _, p := range []string{"bot/.env", ".env", "../.env", "../bot/.env"} {
		if err := godotenv.Load(p); err == nil {
			break
		}
	}
	cfg := config.Load()
	if err := cfg.Validate(); err != nil {
		log.Fatal(err)
	}
	if err := database.Init(cfg); err != nil {
		log.Fatalf("init db: %v", err)
	}
	defer database.Close()
	if err := database.RunMigrations(); err != nil {
		log.Fatalf("migrations: %v", err)
	}
	admin.EnsureOwnerSeed(cfg)
	admin.EnsureTenantBootstrap(cfg)
	services.LoadBusinessConfig()
	log.Println("migrations + bootstrap complete")
}

func main() {
	// One-shot migration/init mode (used by the bot-init compose service so
	// app replicas never race DDL on startup).
	if len(os.Args) > 1 && os.Args[1] == "-run-migrations-only" {
		runMigrationsOnly()
		return
	}
	// Load .env — try repo root then bot/ so `go run ./bot` and systemd both work.
	// Production systemd supplies EnvironmentFile, so this is best-effort for dev.
	for _, p := range []string{"bot/.env", ".env", "../.env", "../bot/.env"} {
		if err := godotenv.Load(p); err == nil {
			log.Printf("Loaded env from %s", p)
			break
		}
	}

	// Load configuration. Validate() is the single controlled gate:
	// required deployment values fatal, dev-only defaults applied inside.
	cfg := config.Load()
	if err := cfg.Validate(); err != nil {
		log.Fatal(err)
	}

	// Initialize database
	if err := database.Init(cfg); err != nil {
		log.Fatalf("Failed to initialize database: %v", err)
	}
	defer database.Close()

	// Migrations + seeds are normally run by the one-shot bot-init container.
	// SKIP_MIGRATIONS=1 on app replicas; local single-node installs run them here.
	if os.Getenv("SKIP_MIGRATIONS") != "1" {
		if err := database.RunMigrations(); err != nil {
			log.Fatalf("Failed to run migrations: %v", err)
		}
		admin.EnsureOwnerSeed(cfg)
		admin.EnsureTenantBootstrap(cfg)
	}

	// Cross-replica event fan-out via PostgreSQL LISTEN/NOTIFY (configurable).
	services.StartPubSub()

	// Load business config from DB (sizes, payments, icons, delivery fee, etc.)
	services.LoadBusinessConfig()

	// Initialize services
	evolutionClient := services.NewEvolutionClient(cfg)
	menuService := services.NewMenuService()
	cartService := services.NewCartService()
	orderService := services.NewOrderService()
	posOrderService := services.NewPOSOrderService()
	stateService := services.NewCustomerStateService()
	restaurantConfigService := services.NewRestaurantConfigService()
	botMessageService := services.NewBotMessageService()

	// Load brand name from restaurant_config for bot messages
	if rc, _ := restaurantConfigService.GetConfig(); rc != nil && rc.Name != "" {
		botMessageService.SetBrandName(rc.Name)
	} else if cfg.RestaurantName != "" {
		botMessageService.SetBrandName(cfg.RestaurantName)
	} else if cfg.InitialOrgName != "" {
		botMessageService.SetBrandName(cfg.InitialOrgName)
	} else {
		botMessageService.SetBrandName("Restaurant")
	}

	// Initialize bot handler
	botHandler := services.NewBotHandler(
		evolutionClient,
		menuService,
		cartService,
		orderService,
		stateService,
		restaurantConfigService,
		cfg,
	)

	// Initialize webhook handler
	webhookHandler := handlers.NewWebhookHandler(botHandler, cfg)
	integrationHandler := handlers.NewIntegrationHandler()

	// Shared website/WhatsApp order service (same PG pricing)
	websiteOrderService := services.NewWebsiteOrderService(menuService, evolutionClient, cfg)

	// Phase 3: stateful WhatsApp conversation engine (same PG menu/orders)
	conversationEngine := services.NewConversationEngine(menuService, websiteOrderService, evolutionClient, cfg, botMessageService)
	webhookHandler.AttachEngine(conversationEngine)

	// Periodic auth cleanup (OTP/session expiry)
	go func() {
		for range time.Tick(15 * time.Minute) {
			services.CleanupExpired()
		}
	}()

	// Initialize admin handler
	adminHandler := admin.NewAdminHandler(menuService, orderService, posOrderService, evolutionClient, cfg)
	admin.SetBotMessageService(botMessageService)
	// Start the durable broadcast worker (async queue, multi-replica safe).
	adminHandler.StartBroadcastWorker()

	// Site settings handler
	siteHandler := handlers.NewSiteSettingsHandler()
	reviewHandler := handlers.NewReviewHandler()
	provisionHandler := handlers.NewProvisioningHandler()
	contactHandler := handlers.NewContactHandler()

	// Structured logging (JSON in production; request IDs + tenant context).
	handlers.InitLogger()

	// Setup Gin router. Use gin.New() + Recovery instead of gin.Default():
	// StructuredLogging below already emits a richer access log, and
	// gin.Default()'s extra line doubles stdout I/O under high traffic.
	gin.SetMode(gin.ReleaseMode)
	router := gin.New()
	router.Use(gin.Recovery())
	// Trusted proxies from env (comma-separated CIDRs/hosts).
	// Always set explicitly: when TRUSTED_PROXIES is unset, SetTrustedProxies(nil)
	// tells Gin NOT to trust any proxy, so c.ClientIP() returns the immediate
	// REMOTE_ADDR and a spoofed X-Forwarded-For cannot bypass rate limits.
	if cfg.TrustedProxies != "" {
		_ = router.SetTrustedProxies(strings.Split(cfg.TrustedProxies, ","))
	} else {
		_ = router.SetTrustedProxies(nil)
	}
	// X-Request-ID for observability
	router.Use(func(c *gin.Context) {
		rid := c.GetHeader("X-Request-ID")
		if rid == "" {
			rid = fmt.Sprintf("%d-%d", time.Now().UnixNano(), os.Getpid())
		}
		c.Set("requestID", rid)
		c.Header("X-Request-ID", rid)
		c.Next()
	})
	router.Use(handlers.StructuredLogging())
	router.Use(handlers.ETagMiddleware())
	// Enforce max request body size to prevent OOM via large payloads.
	// Image uploads get a higher cap; UploadImage enforces 5MB itself.
	router.Use(func(c *gin.Context) {
		limit := int64(maxRequestBodySize)
		if c.FullPath() == "/admin/upload" || c.Request.URL.Path == "/admin/upload" {
			limit = 6 << 20 // 5MB image + multipart overhead
		}
		if c.FullPath() == "/admin/broadcast/send" || c.Request.URL.Path == "/admin/broadcast/send" {
			limit = 8 << 20 // base64 inline media (~5MB file -> ~6.8MB)
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, limit)
		c.Next()
	})
	router.Use(handlers.SecurityHeaders())
	// Observability: per-route request/latency/error metrics + DB pool stats.
	handlers.SetDBStatsProvider(func() (int, int) {
		s := database.DB.Stats()
		return s.InUse, s.MaxOpenConnections
	})
	handlers.SetSSEProvider(services.SSESubscriberCount)
	router.Use(handlers.MetricsMiddleware())
	router.Use(services.TenantResolverMiddleware(cfg.BaseDomain, cfg.TrustedProxies))
	if os.Getenv("METRICS_ENABLED") != "0" {
		// /metrics exposes route inventory + DB/traffic counters; require the
		// admin key rather than serving it publicly.
		metricsAuth := func(c *gin.Context) {
			provided := c.GetHeader("X-Admin-Key")
			if cfg.BotAdminKey == "" || subtle.ConstantTimeCompare([]byte(provided), []byte(cfg.BotAdminKey)) != 1 {
				c.AbortWithStatus(http.StatusUnauthorized)
				return
			}
			c.Next()
		}
		router.GET("/metrics", metricsAuth, handlers.MetricsHandler)
	}
	// Open-source media — tenant-aware: <dir>/<restaurant_id>/<file>.
	// In desktop mode uploads live in userData (STORAGE_LOCAL_DIR) so they
	// persist across upgrades and don't fail on read-only install dirs.
	uploadDir := "./uploads"
	if os.Getenv("STORAGE_LOCAL_DIR") != "" {
		uploadDir = os.Getenv("STORAGE_LOCAL_DIR")
	}
	_ = os.MkdirAll(uploadDir, 0755)
	router.Static("/uploads", uploadDir)

	// Webhook endpoints — every sender must present the secret.
	// No source-IP bypass in any mode: loopback is not a trust boundary.
	webhookAuth := func(c *gin.Context) {
		// Verify via X-Webhook-Secret, X-Api-Key, or apikey header
		provided := c.GetHeader("X-Webhook-Secret")
		if provided == "" {
			provided = c.GetHeader("X-Api-Key")
		}
		if provided == "" {
			provided = c.GetHeader("apikey")
		}
		if subtle.ConstantTimeCompare([]byte(provided), []byte(cfg.WebhookSecret)) != 1 {
			c.JSON(401, gin.H{"error": "unauthorized"})
			c.Abort()
			return
		}
		c.Next()
	}
	router.POST("/webhook/evolution", webhookAuth, handlers.RateLimit(300, time.Minute), webhookHandler.HandleWebhook)
	router.POST("/webhook/button", webhookAuth, handlers.RateLimit(300, time.Minute), webhookHandler.HandleButtonClick)
	// External channels (aggregators/payments): per-channel HMAC + idempotent inbox.
	router.POST("/webhook/integrations/:channel", handlers.RateLimit(120, time.Minute), integrationHandler.HandleWebhook)

	// Public website API
	apiHandler := handlers.NewApiHandler(menuService, websiteOrderService)
	syncHandler := handlers.NewSyncHandler()
	authHandler := handlers.NewAuthHandler(evolutionClient)
	router.Use(handlers.CORSMiddleware(cfg.CORSAllowedOrigins))
	// Provisioning (open-source, no auth): create tenant — rate limited
	// to prevent enumeration and tenant-spam before the global API limiter.
	// Disabled in desktop mode: a local single-tenant app must never let an
	// unauthenticated caller create an owner key for the bootstrap tenant.
	if os.Getenv("DESKTOP_MODE") != "true" && os.Getenv("DESKTOP_MODE") != "1" {
		signupGroup := router.Group("/api")
		signupGroup.Use(handlers.RateLimit(3, time.Minute))
		{
			signupGroup.POST("/signup", provisionHandler.Signup)
			signupGroup.POST("/orgs", provisionHandler.Signup)
		}
	}
	// Domain-aware public routes need tenant resolver; already global above
	apiGroup := router.Group("/api")
	// Global write budget per IP. Safe reads bypass this limiter so many users
	// behind one NAT/CGNAT IP are not throttled; every state-changing endpoint
	// in this group carries its own strict per-endpoint limit.
	apiGroup.Use(handlers.RateLimitSkipSafe(cfg.APIRateLimitPerMin, time.Minute))
	// Short-TTL read-through cache for anonymous storefront GETs. Registered
	// after the tenant resolver so tenant id is part of the cache key.
	apiGroup.Use(handlers.PublicReadCache())
	// Offline sync (Phase 2): device-token authenticated, idempotent batch/pull.
	apiGroup.POST("/sync/pair", handlers.RateLimit(10, time.Minute), syncHandler.Pair)
	apiGroup.POST("/sync/batch", syncHandler.DeviceAuth(), syncHandler.Batch)
	apiGroup.GET("/sync/pull", syncHandler.DeviceAuth(), syncHandler.Pull)
	apiGroup.POST("/sync/heartbeat", syncHandler.DeviceAuth(), syncHandler.Heartbeat)
	// Versioned API alias (Phase 1): /api/v1 mirrors the core surface + sync.
	v1Group := router.Group("/api/v1")
	v1Group.Use(handlers.RateLimitSkipSafe(cfg.APIRateLimitPerMin, time.Minute))
	v1Group.Use(handlers.PublicReadCache())
	{
		v1Group.GET("/menu", apiHandler.GetMenu)
		v1Group.GET("/config", apiHandler.GetConfig)
		v1Group.POST("/sync/pair", handlers.RateLimit(10, time.Minute), syncHandler.Pair)
		v1Group.POST("/sync/batch", syncHandler.DeviceAuth(), syncHandler.Batch)
		v1Group.GET("/sync/pull", syncHandler.DeviceAuth(), syncHandler.Pull)
		v1Group.POST("/sync/heartbeat", syncHandler.DeviceAuth(), syncHandler.Heartbeat)
	}
	{
		apiGroup.GET("/menu", apiHandler.GetMenu)
		apiGroup.GET("/menu/:id", apiHandler.GetItem)
		apiGroup.GET("/outlets", apiHandler.GetOutlets)
		apiGroup.GET("/config", apiHandler.GetConfig)
		apiGroup.GET("/crusts", apiHandler.GetCrusts)
		apiGroup.GET("/business-config", func(c *gin.Context) {
			if rid, err := services.RequireRestaurant(c); err == nil {
				cfg, src := services.LoadBusinessConfigForEx(rid)
				c.JSON(200, gin.H{"config": cfg, "_meta": gin.H{"source": string(src)}})
				return
			}
			c.JSON(200, services.GetBizConfig())
		})
		apiGroup.GET("/site-settings", siteHandler.GetSiteSettings)
		apiGroup.GET("/site-pages/:slug", siteHandler.GetPage)
		apiGroup.GET("/menu-categories", siteHandler.GetMenuCategories)
		apiGroup.GET("/offers", siteHandler.GetOffersPublic)
		apiGroup.GET("/banners", siteHandler.GetBannersPublic)
		apiGroup.GET("/family-packs", siteHandler.GetFamilyPacksPublic)
		apiGroup.GET("/coupons", apiHandler.GetCoupons)
		apiGroup.POST("/coupons/validate", apiHandler.ValidateCoupon)
		apiGroup.GET("/combos", apiHandler.GetCombos)
		apiGroup.GET("/combos/:slug", apiHandler.GetComboBySlug)
		apiGroup.GET("/reviews", reviewHandler.ListReviews)
		apiGroup.GET("/reviews/summary", reviewHandler.ReviewSummary)
		apiGroup.POST("/reviews", reviewHandler.CreateReview)
		apiGroup.POST("/contact", handlers.RateLimit(5, time.Minute), contactHandler.SubmitContact)
		apiGroup.POST("/orders", handlers.RateLimit(20, time.Minute), apiHandler.CreateOrder)
		apiGroup.GET("/orders/:id", apiHandler.GetOrder)
		apiGroup.GET("/orders/:id/stream", apiHandler.StreamOrder)
		apiGroup.POST("/orders/:id/cancel", apiHandler.CancelOrder)
		// Customer auth - phone synced to WhatsApp bot (customers.whatsapp_number)
		apiGroup.POST("/auth/send-otp", handlers.RateLimit(3, time.Minute), authHandler.SendOTP)
		apiGroup.POST("/auth/verify-otp", handlers.RateLimit(10, time.Minute), authHandler.VerifyOTP)
		apiGroup.POST("/auth/register", handlers.RateLimit(10, time.Minute), authHandler.Register)
		apiGroup.POST("/auth/login", handlers.RateLimit(10, time.Minute), authHandler.Login)
		apiGroup.POST("/auth/change-password", handlers.RateLimit(10, time.Minute), authHandler.ChangePassword, handlers.RequireCustomerAuth())
		apiGroup.POST("/auth/request-password-reset", handlers.RateLimit(3, time.Minute), authHandler.RequestPasswordReset)
		apiGroup.POST("/auth/reset-password", handlers.RateLimit(10, time.Minute), authHandler.ResetPassword)
		apiGroup.POST("/auth/request-email-verification", handlers.RateLimit(3, time.Minute), handlers.RequireCustomerAuth(), authHandler.RequestEmailVerification)
		apiGroup.POST("/auth/verify-email", handlers.RateLimit(10, time.Minute), authHandler.VerifyEmail)
		apiGroup.GET("/auth/me", authHandler.Me)
		apiGroup.PATCH("/auth/me", authHandler.UpdateMe, handlers.RequireCustomerAuth())
		apiGroup.POST("/auth/logout", authHandler.Logout, handlers.RequireCustomerAuth())
		apiGroup.GET("/auth/orders", authHandler.Orders)
	}

	// Admin endpoints (protected by admin key)
	adminGroup := router.Group("/admin")
	// NO blanket request limit here: the dashboard polls several endpoints
	// and holds a long-lived SSE stream, so a per-request budget throttles
	// legitimate use. Brute-force is prevented inside RequireAdminKey via a
	// FAILED-AUTH-ONLY limiter (bad keys capped, valid keys never counted).
	adminGroup.Use(adminHandler.RequireAdminKey())
	// Tenant context for every admin call. Handlers ignore these keys
	// until PR 3 scopes them; behavior is unchanged in PR 2.
	adminGroup.Use(admin.TenantMiddleware())
	// Successful admin writes invalidate cached public reads immediately on
	// this replica; other replicas converge within PUBLIC_MENU_CACHE_TTL_SECS.
	adminGroup.Use(handlers.InvalidatePublicCacheOnWrite())
	{
		adminGroup.GET("/health", adminHandler.Health)
		// Onboarding progress for the authenticated tenant (handlers existed
		// but were never routed, so self-service setup could not persist steps).
		adminGroup.GET("/onboarding", provisionHandler.GetOnboarding)
		adminGroup.PUT("/onboarding", adminHandler.RequireRole("owner", "manager"), provisionHandler.UpdateOnboarding)
		adminGroup.GET("/menu", adminHandler.GetMenu)
		adminGroup.POST("/menu", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("menu.update"), adminHandler.CreateMenuItem)
		adminGroup.PUT("/menu/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("menu.update"), adminHandler.UpdateMenuItem)
		adminGroup.DELETE("/menu/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("menu.update"), adminHandler.DeleteMenuItem)
		adminGroup.GET("/menu/:id/stock", adminHandler.RequireRole("owner", "manager"), adminHandler.GetItemStock)
		adminGroup.PUT("/menu/:id/stock", adminHandler.RequireRole("owner", "manager"), adminHandler.SetItemStock)
		adminGroup.GET("/menu/low-stock", adminHandler.RequireRole("owner", "manager"), adminHandler.GetLowStockItems)
		adminGroup.POST("/category", adminHandler.RequireRole("owner", "manager"), adminHandler.CreateCategory)
		adminGroup.GET("/categories", adminHandler.GetCategoriesAdmin)
		adminGroup.POST("/upload", adminHandler.RequireRole("owner", "manager"), adminHandler.UploadImage)
		adminGroup.GET("/outlets", adminHandler.GetOutletsAdmin)
		adminGroup.POST("/outlets", adminHandler.RequireRole("owner", "manager"), adminHandler.CreateOutlet)
		adminGroup.PUT("/outlets/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.UpdateOutlet)
		adminGroup.DELETE("/outlets/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.DeleteOutlet)
		adminGroup.GET("/config", adminHandler.GetConfigAdmin)
		adminGroup.PUT("/config", adminHandler.RequireRole("owner", "manager"), adminHandler.UpdateConfigAdmin)
		// Live chat — bot dashboard
		adminGroup.GET("/conversations", adminHandler.ListConversations)
		adminGroup.GET("/conversations/:phone/messages", adminHandler.GetChatMessages)
		adminGroup.POST("/conversations/:phone/send", adminHandler.RequireRole("owner", "manager", "kitchen"), adminHandler.SendChatMessage)
		adminGroup.POST("/conversations/:phone/state", adminHandler.RequireRole("owner", "manager", "kitchen"), adminHandler.SetConversationState)
		adminGroup.GET("/analytics", adminHandler.GetAnalytics)
		adminGroup.GET("/analytics/cohort", adminHandler.GetAnalyticsCohort)
		adminGroup.GET("/analytics/funnel", adminHandler.GetAnalyticsFunnel)
		adminGroup.GET("/analytics/breakdown", adminHandler.GetAnalyticsBreakdown)
		adminGroup.GET("/users", adminHandler.RequireRole("owner"), adminHandler.ListAdminUsers)
		adminGroup.POST("/users", adminHandler.RequireRole("owner"), adminHandler.CreateAdminUser)
		adminGroup.DELETE("/users/:id", adminHandler.RequireRole("owner"), adminHandler.DeleteAdminUser)
		adminGroup.GET("/audit", adminHandler.RequireRole("owner", "manager"), adminHandler.GetAuditLog)
		adminGroup.GET("/me", adminHandler.GetMeAdmin)
		adminGroup.POST("/me/rotate-key", adminHandler.RotateAdminKey)
		adminGroup.GET("/orders", adminHandler.RequirePermission("orders.view"), adminHandler.GetOrders)
		adminGroup.GET("/orders/:id", adminHandler.RequirePermission("orders.view"), adminHandler.GetOrder)
		adminGroup.PATCH("/orders/:id/status", adminHandler.RequireRole("owner", "manager", "kitchen"), adminHandler.RequirePermission("orders.update"), adminHandler.UpdateOrderStatus)
		// Campaign runner integration
		adminGroup.GET("/customers", adminHandler.RequireRole("owner", "manager"), adminHandler.ListCustomers)
		adminGroup.GET("/customers/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.GetCustomer)
		adminGroup.PUT("/customers/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.UpdateCustomer)
		adminGroup.DELETE("/customers/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.DeleteCustomer)
		adminGroup.GET("/customers/:id/orders", adminHandler.RequireRole("owner", "manager"), adminHandler.ListCustomerOrders)
		adminGroup.POST("/broadcast/send", adminHandler.RequireRole("owner", "manager"), adminHandler.BroadcastSend)
		adminGroup.GET("/broadcast/jobs/:id", adminHandler.BroadcastJobStatus)
		// Site settings admin endpoints
		adminGroup.GET("/site-settings", siteHandler.GetSiteSettingsAdmin)
		adminGroup.PUT("/site-settings/:key", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("settings.update"), siteHandler.UpdateSiteSetting)
		adminGroup.GET("/site-pages", siteHandler.ListPages)
		adminGroup.GET("/site-pages/:slug", siteHandler.GetPageAdmin)
		adminGroup.PUT("/site-pages/:slug", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("settings.update"), siteHandler.UpsertPage)
		adminGroup.DELETE("/site-pages/:slug", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("settings.update"), siteHandler.DeletePage)
		adminGroup.GET("/menu-categories", siteHandler.GetMenuCategoriesAdmin)
		adminGroup.POST("/menu-categories", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("menu.update"), siteHandler.CreateCategory)
		adminGroup.PUT("/menu-categories/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("menu.update"), siteHandler.UpdateCategory)
		adminGroup.DELETE("/menu-categories/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("menu.update"), siteHandler.DeleteCategory)
		adminGroup.GET("/offers", siteHandler.GetOffers)
		adminGroup.PUT("/offers", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("settings.update"), siteHandler.UpdateOffers)
		adminGroup.GET("/banners", siteHandler.GetBanners)
		adminGroup.PUT("/banners", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("settings.update"), siteHandler.UpdateBanners)
		adminGroup.GET("/family-packs", siteHandler.GetFamilyPacks)
		adminGroup.PUT("/family-packs", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("settings.update"), siteHandler.UpdateFamilyPacks)
		adminGroup.GET("/events/stream", func(c *gin.Context) { services.StreamEvents(c) })
		adminGroup.GET("/uploads", adminHandler.ListUploads)
		adminGroup.DELETE("/uploads/:name", adminHandler.RequireRole("owner", "manager"), adminHandler.DeleteUpload)
		adminGroup.GET("/reviews", reviewHandler.ListReviewsAdmin)
		adminGroup.PATCH("/reviews/:id", adminHandler.RequireRole("owner", "manager"), reviewHandler.ModerateReview)
		// Contact submissions
		adminGroup.GET("/contact-submissions", contactHandler.ListContactSubmissions)
		adminGroup.PATCH("/contact-submissions/:id", adminHandler.RequireRole("owner", "manager"), contactHandler.UpdateContactSubmission)
		// Bot message templates
		adminGroup.GET("/bot-messages", adminHandler.ListBotMessages)
		adminGroup.GET("/bot-messages/:key", adminHandler.GetBotMessage)
		adminGroup.PUT("/bot-messages/:key", adminHandler.RequireRole("owner", "manager"), adminHandler.UpdateBotMessage)
		adminGroup.POST("/bot-messages/reset/:key", adminHandler.RequireRole("owner", "manager"), adminHandler.ResetBotMessage)
		adminGroup.POST("/bot-messages/reset-all", adminHandler.RequireRole("owner"), adminHandler.ResetAllBotMessages)
		adminGroup.POST("/bot-messages/preview/:key", adminHandler.RenderBotMessagePreview)
		// Business configuration (sizes, payments, icons, delivery, etc.)
		adminGroup.GET("/business-config", adminHandler.GetBusinessConfig)
		adminGroup.PUT("/business-config", adminHandler.RequireRole("owner", "manager"), adminHandler.UpdateBusinessConfig)
		adminGroup.POST("/business-config/reload", adminHandler.RequireRole("owner"), adminHandler.ReloadBusinessConfig)
		// Crust management
		adminGroup.GET("/crusts", adminHandler.GetCrustsAdmin)
		adminGroup.POST("/crusts", adminHandler.RequireRole("owner", "manager"), adminHandler.CreateCrust)
		adminGroup.PUT("/crusts/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.UpdateCrust)
		adminGroup.DELETE("/crusts/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.DeleteCrust)
		// POS endpoints — guarded by pos.* permissions (matrix in
		// services.POSRoleGrants, seeded by migration 026). Owner
		// bypasses permission checks via RequirePermission.
		adminGroup.GET("/pos/menu", adminHandler.RequirePermission("pos.read"), adminHandler.GetPOSMenu)
		adminGroup.POST("/pos/orders", adminHandler.RequireRole("owner", "manager", "cashier"), adminHandler.RequirePermission("pos.create_order"), adminHandler.CreatePOSOrder)
		adminGroup.GET("/pos/orders/:id", adminHandler.RequirePermission("pos.read"), adminHandler.GetPOSOrder)
		adminGroup.PATCH("/pos/orders/:id", adminHandler.RequireRole("owner", "manager", "cashier"), adminHandler.RequirePermission("pos.update_order"), adminHandler.UpdatePOSOrder)
		adminGroup.POST("/pos/orders/:id/hold", adminHandler.RequireRole("owner", "manager", "cashier"), adminHandler.RequirePermission("pos.update_order"), adminHandler.HoldPOSOrder)
		adminGroup.POST("/pos/orders/:id/resume", adminHandler.RequireRole("owner", "manager", "cashier"), adminHandler.RequirePermission("pos.update_order"), adminHandler.ResumePOSOrder)
		adminGroup.POST("/pos/orders/:id/confirm", adminHandler.RequireRole("owner", "manager", "cashier"), adminHandler.RequirePermission("pos.update_order"), adminHandler.ConfirmPOSOrder)
		adminGroup.GET("/pos/held", adminHandler.RequirePermission("pos.read"), adminHandler.ListHeldPOSOrders)
		adminGroup.POST("/pos/orders/:id/complete", adminHandler.RequireRole("owner", "manager", "cashier"), adminHandler.RequirePermission("pos.update_order"), adminHandler.CompletePOSOrder)
		adminGroup.POST("/pos/orders/:id/cancel", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("pos.update_order"), adminHandler.CancelPOSOrder)
		adminGroup.POST("/pos/orders/:id/payments", adminHandler.RequireRole("owner", "manager", "cashier"), adminHandler.RequirePermission("pos.take_payment"), adminHandler.TakePaymentPOSOrder)
		adminGroup.GET("/pos/orders/:id/payments", adminHandler.RequirePermission("pos.read"), adminHandler.GetPOSOrderPayments)
		adminGroup.POST("/pos/orders/:id/refunds", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("pos.refund"), adminHandler.RefundPOSOrder)
		// Device fleet (Phase 4) + feature flags (Phase 1 rollout gates)
		adminGroup.POST("/devices/pairing", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("settings.update"), adminHandler.CreatePairingCode)
		adminGroup.GET("/devices", adminHandler.RequirePermission("settings.update"), adminHandler.ListDevices)
		adminGroup.POST("/devices/:id/revoke", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("settings.update"), adminHandler.RevokeDevice)
		adminGroup.POST("/devices/:id/lock", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("settings.update"), adminHandler.LockDevice)
		adminGroup.GET("/feature-flags", adminHandler.RequirePermission("settings.update"), adminHandler.ListFeatureFlags)
		adminGroup.PUT("/feature-flags", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("settings.update"), adminHandler.SetFeatureFlag)
		adminGroup.GET("/integrations/inbox", adminHandler.RequirePermission("settings.update"), adminHandler.ListIntegrationInbox)
		adminGroup.POST("/integrations/inbox/:id/mark", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("settings.update"), adminHandler.MarkIntegrationInbox)
		adminGroup.POST("/reports/daily-sales/refresh", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("settings.update"), adminHandler.RefreshSalesDaily)
		adminGroup.GET("/pos/tables", adminHandler.RequirePermission("pos.read"), adminHandler.GetPOSOrderTables)
		adminGroup.PATCH("/pos/tables/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("pos.manage_tables"), adminHandler.AssignTableToOrder)
		adminGroup.GET("/pos/discounts", adminHandler.RequirePermission("pos.read"), adminHandler.GetPOSDiscounts)
		adminGroup.POST("/pos/discounts", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("pos.apply_discount"), adminHandler.ApplyPOSDiscount)
		adminGroup.DELETE("/pos/discounts/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("pos.apply_discount"), adminHandler.RemovePOSDiscount)
		adminGroup.GET("/pos/price", adminHandler.RequirePermission("pos.read"), adminHandler.CalculatePOSPrice)
		// POS config foundation — admin-configurable, no behavior change until POS wiring (PR 3)
		adminGroup.GET("/pos/config", adminHandler.RequirePermission("pos.read"), adminHandler.GetPOSConfig)
		adminGroup.PUT("/pos/config", adminHandler.RequireRole("owner", "manager"), adminHandler.UpdatePOSConfig)
		// Printer configuration — hardware ESC/POS / web browser printing support
		adminGroup.GET("/printer/config", adminHandler.RequirePermission("pos.read"), adminHandler.GetPrinterConfig)
		adminGroup.PUT("/printer/config", adminHandler.RequireRole("owner", "manager"), adminHandler.UpdatePrinterConfig)
		adminGroup.POST("/printer/test", adminHandler.RequireRole("owner", "manager"), adminHandler.TestPrinterConnection)
		adminGroup.GET("/printer/status", adminHandler.RequirePermission("pos.read"), adminHandler.GetPrinterStatus)
		adminGroup.GET("/printer/template/config", adminHandler.RequirePermission("pos.read"), adminHandler.GetPrinterTemplateConfig)
		adminGroup.PUT("/printer/template/config", adminHandler.RequireRole("owner", "manager"), adminHandler.UpdatePrinterTemplateConfig)
		adminGroup.GET("/coupons", adminHandler.RequirePermission("pos.read"), adminHandler.GetCoupons)
		adminGroup.POST("/coupons", adminHandler.RequireRole("owner", "manager"), adminHandler.CreateCoupon)
		adminGroup.PUT("/coupons/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.UpdateCoupon)
		adminGroup.DELETE("/coupons/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.DeleteCoupon)
		adminGroup.POST("/coupons/validate", adminHandler.RequirePermission("pos.read"), adminHandler.ValidateCoupon)
		adminGroup.GET("/combos", adminHandler.RequirePermission("pos.read"), adminHandler.GetCombos)
		adminGroup.GET("/menu/catalog", adminHandler.RequirePermission("pos.read"), adminHandler.GetMenuCatalog)
		adminGroup.POST("/combos", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("menu.update"), adminHandler.CreateCombo)
		adminGroup.PUT("/combos/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("menu.update"), adminHandler.UpdateCombo)
		adminGroup.DELETE("/combos/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("menu.update"), adminHandler.DeleteCombo)
		adminGroup.POST("/orders/:id/print", adminHandler.RequireRole("owner", "manager", "cashier"), adminHandler.RequirePermission("pos.update_order"), adminHandler.ManualPrintOrder)
		// PR #2 foundation: addon groups/items (catalog), tables, payments, customer fields
		adminGroup.GET("/addon-groups", adminHandler.RequirePermission("pos.read"), adminHandler.ListAddonGroups)
		adminGroup.POST("/addon-groups", adminHandler.RequireRole("owner", "manager"), adminHandler.CreateAddonGroup)
		adminGroup.PUT("/addon-groups/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.UpdateAddonGroup)
		adminGroup.DELETE("/addon-groups/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.DeleteAddonGroup)
		adminGroup.GET("/addon-groups/:id/items", adminHandler.RequirePermission("pos.read"), adminHandler.ListAddonItems)
		adminGroup.POST("/addon-groups/:id/items", adminHandler.RequireRole("owner", "manager"), adminHandler.CreateAddonItem)
		adminGroup.PUT("/addon-items/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.UpdateAddonItem)
		adminGroup.DELETE("/addon-items/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.DeleteAddonItem)
		adminGroup.GET("/tables", adminHandler.RequirePermission("pos.read"), adminHandler.ListTablesAdmin)
		adminGroup.POST("/tables", adminHandler.RequireRole("owner", "manager"), adminHandler.CreateTableAdmin)
		adminGroup.PUT("/tables/reorder", adminHandler.RequireRole("owner", "manager"), adminHandler.ReorderTables)
		adminGroup.PUT("/tables/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.UpdateTableAdmin)
		adminGroup.DELETE("/tables/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.DeleteTableAdmin)
		adminGroup.GET("/payment-methods", adminHandler.RequirePermission("pos.read"), adminHandler.ListPaymentMethods)
		adminGroup.POST("/payment-methods", adminHandler.RequireRole("owner", "manager"), adminHandler.CreatePaymentMethod)
		adminGroup.PUT("/payment-methods/reorder", adminHandler.RequireRole("owner", "manager"), adminHandler.ReorderPaymentMethods)
		adminGroup.PUT("/payment-methods/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.UpdatePaymentMethod)
		adminGroup.DELETE("/payment-methods/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.DeletePaymentMethod)
		adminGroup.GET("/customer-fields", adminHandler.RequirePermission("pos.read"), adminHandler.ListCustomerFields)
		adminGroup.POST("/customer-fields", adminHandler.RequireRole("owner", "manager"), adminHandler.UpsertCustomerField)
		adminGroup.PUT("/customer-fields/reorder", adminHandler.RequireRole("owner", "manager"), adminHandler.ReorderCustomerFields)
		adminGroup.PUT("/customer-fields/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.UpdateCustomerField)
		// compat aliases for PR #2 spec (pos prefix)
		adminGroup.GET("/pos/customer-fields", adminHandler.RequirePermission("pos.read"), adminHandler.ListCustomerFields)
		adminGroup.PUT("/pos/customer-fields", adminHandler.RequireRole("owner", "manager"), adminHandler.UpsertCustomerField)
	}

	// NoRoute handler for CORS preflight, 404s, and (in desktop mode) SPA fallback.
	desktopFrontendDir := os.Getenv("OCP_DESKTOP_FRONTEND_DIR")
	router.NoRoute(func(c *gin.Context) {
		if c.Request.Method == http.MethodOptions {
			c.Header("Access-Control-Allow-Origin", "*")
			c.Header("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS")
			c.Header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Admin-Key, X-Customer-Token, X-Outlet-ID, Idempotency-Key, X-Order-Token, X-Request-ID")
			c.AbortWithStatus(http.StatusNoContent)
			return
		}
		if desktopFrontendDir != "" {
			// Serve a real static file when it exists (assets, images, etc.).
			requested := filepath.Join(desktopFrontendDir, filepath.Clean(c.Request.URL.Path))
			if info, err := os.Stat(requested); err == nil && !info.IsDir() {
				c.File(requested)
				return
			}
			// SPA fallback: index.html for client-side routes.
			index := filepath.Join(desktopFrontendDir, "index.html")
			if _, err := os.Stat(index); err == nil {
				c.File(index)
				return
			}
		}
		c.JSON(http.StatusNotFound, gin.H{"error": "not found"})
	})

	// Health / readiness — SaaS observability
	router.GET("/health", func(c *gin.Context) {
		c.JSON(200, gin.H{"status": "ok"})
	})
	router.GET("/ready", func(c *gin.Context) {
		if err := database.DB.Ping(); err != nil {
			c.JSON(503, gin.H{"status": "not ready"})
			return
		}
		// Evolution is best-effort — don't fail readiness if WA gateway is down, just report
		evoOk := true
		if _, err := evolutionClient.GetInstanceInfo(); err != nil {
			evoOk = false
		}
		c.JSON(200, gin.H{"status": "ok", "db": "ok", "evolution": map[string]bool{"ok": evoOk}})
	})

	// Start server — SaaS graceful shutdown (drains in-flight orders).
	// Desktop mode is a single local machine: bind loopback only so LAN peers
	// cannot reach the admin API or WhatsApp broadcast endpoints.
	addr := ":" + cfg.BotPort
	if os.Getenv("DESKTOP_MODE") == "true" || os.Getenv("DESKTOP_MODE") == "1" {
		addr = "127.0.0.1:" + cfg.BotPort
	}
	// Cloud mode: keep this local bot as the UI/static host, but forward all
	// API/admin calls to the hosted backend with the hosted admin key. The
	// Electron SPA keeps talking to localhost, so no frontend changes, no
	// browser CORS, and the existing single-build approach all still work.
	var rootHandler http.Handler = router
	if cp := handlers.NewCloudProxy(); cp != nil {
		rootHandler = cp.Wrap(router)
	}

	srv := &http.Server{
		Addr:           addr,
		Handler:        rootHandler,
		ReadTimeout:    time.Duration(cfg.ReadTimeoutSecs) * time.Second,
		WriteTimeout:   time.Duration(cfg.WriteTimeoutSecs) * time.Second,
		IdleTimeout:    time.Duration(cfg.IdleTimeoutSecs) * time.Second,
		MaxHeaderBytes: cfg.MaxHeaderBytes,
	}
	brand := cfg.RestaurantName
if brand == "" {
	brand = cfg.InitialOrgName
}
if brand == "" {
	brand = "Restaurant"
}
log.Printf("Starting %s Bot on %s", brand, addr)
	log.Printf("Webhook endpoint: http://%s/webhook/evolution", addr)

	// Configure webhook in Evolution GO — use Docker service hostname when running in compose
	go func() {
		time.Sleep(800 * time.Millisecond)
		webhookURL := "http://localhost:" + cfg.BotPort + "/webhook/evolution"
		// In Docker, Evolution reaches bot via service name "bot", not localhost
		if os.Getenv("EVOLUTION_API_URL") == "http://evolution:8080" || strings.Contains(cfg.EvolutionAPIURL, "evolution:") {
			webhookURL = "http://bot:" + cfg.BotPort + "/webhook/evolution"
		}
		if cfg.PublicBaseURL != "" {
			webhookURL = strings.TrimRight(cfg.PublicBaseURL, "/") + "/webhook/evolution"
		}
		if err := evolutionClient.ConfigureWebhook(webhookURL); err != nil {
			log.Printf("Warning: Failed to configure webhook (%s): %v", webhookURL, err)
		} else {
			log.Printf("Webhook configured: %s", webhookURL)
		}
	}()

	go func() {
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("Server failed: %v", err)
		}
	}()

	// Wait for termination — drain 15s
	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
	<-quit
	log.Println("Shutting down — draining in-flight requests...")
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := srv.Shutdown(ctx); err != nil {
		log.Fatalf("Forced shutdown: %v", err)
	}
	log.Println("Server exited cleanly")
}
