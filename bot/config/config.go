package config

import (
	"fmt"
	"log"
	"os"
	"strconv"
	"strings"
)

// Config is the single typed deployment contract. Concern groups are
// embedded so existing cfg.Field reads keep compiling; new code should
// use the groups. Restaurant-identity fields stay flat and are D2-owned.
type Config struct {
	DatabaseConfig
	HTTPConfig
	SecurityConfig
	IntegrationConfig
	DeploymentConfig
	// D2-owned tenant bootstrap identity (environment-driven, no OCP defaults).
	InitialOrgName      string
	InitialOrgSlug      string
	InitialCurrency     string
	InitialTimezone     string
	InitialOutletName   string
	TemplateRestaurantSlug string
	// Restaurant identity (runtime, not bootstrap).
	RestaurantName           string
	RestaurantPhone          string
	RestaurantAddress        string
	RestaurantMapURL         string
	RestaurantWhatsAppNumber string
	DeliveryFee              float64
	MinOrderAmount           float64
}

// DatabaseConfig owns persistence connection values. URL has no safe
// default: missing means fatal, never silent localhost.
type DatabaseConfig struct {
	BotDatabaseURL      string
	MaxOpenConns        int
	MaxIdleConns        int
	ConnMaxLifetimeSecs int
	ConnMaxIdleTimeSecs int
}

// HTTPConfig owns the listen socket, proxy trust, CORS, and timeouts.
type HTTPConfig struct {
	BotPort               string
	CORSAllowedOrigins    string
	CORSAllowedOriginsSet bool // true when CORS_ALLOWED_ORIGINS was explicitly provided
	TrustedProxies        string
	ReadTimeoutSecs       int
	WriteTimeoutSecs      int
	IdleTimeoutSecs       int
	MaxHeaderBytes        int
	StaleMessageTTLSecs   int // max age of an inbound WhatsApp message before it is held silently
	CustomerSessionTTLSecs int // customer session lifetime in seconds (default 30d)
	APIRateLimitPerMin     int // global /api/* write budget per IP (reads bypass; default 300)
	LogLevel              string
}

// SecurityConfig owns secrets. Every field here is REQUIRED: empty means
// fatal, never a degraded boot.
type SecurityConfig struct {
	BotAdminKey   string
	WebhookSecret string
	OTPPepper     string
}

// IntegrationConfig owns optional external services. Empty means the
// integration is unavailable, never a localhost guess presented as configured.
type IntegrationConfig struct {
	EvolutionAPIURL        string
	EvolutionAPIKey        string
	EvolutionInstance      string
	EvolutionInstanceToken string
	RedisURL               string
	RazorpayKeyID          string
	RazorpaySecret         string
	RazorpayWebhook        string
}

// DeploymentConfig owns topology switches.
type DeploymentConfig struct {
	PublicBaseURL  string
	SingleTenant   bool
	BillingEnabled bool
	BaseDomain     string
}

func Load() *Config {
	deliveryFee, _ := strconv.ParseFloat(getEnv("DELIVERY_FEE", "0"), 64)
	minOrderAmount, _ := strconv.ParseFloat(getEnv("MIN_ORDER_AMOUNT", "0"), 64)
	// No safe default: missing means fatal (Validate enforces it), never a
	// silent localhost + guessable-credential connection.
	botDatabaseURL := getEnv("BOT_DATABASE_URL", "")
	// Only PostgreSQL URLs need an sslmode; embedded SQLite (sqlite:///file:)
	// must not have one appended (it would corrupt the SQLite file URI).
	if botDatabaseURL != "" && !strings.Contains(botDatabaseURL, "sslmode=") &&
		!strings.HasPrefix(botDatabaseURL, "sqlite:") && !strings.HasPrefix(botDatabaseURL, "file:") {
		sslMode := getEnv("PGSSLMODE", getEnv("POSTGRES_SSLMODE", "require"))
		if strings.Contains(botDatabaseURL, "?") {
			botDatabaseURL += "&sslmode=" + sslMode
		} else {
			botDatabaseURL += "?sslmode=" + sslMode
		}
	}

	return &Config{
		DatabaseConfig: DatabaseConfig{
			BotDatabaseURL:      botDatabaseURL,
			MaxOpenConns:        getEnvInt("DB_MAX_OPEN_CONNS", 25),
			MaxIdleConns:        getEnvInt("DB_MAX_IDLE_CONNS", 5),
			ConnMaxLifetimeSecs: getEnvInt("DB_CONN_MAX_LIFETIME_SECS", 300),
			ConnMaxIdleTimeSecs: getEnvInt("DB_CONN_MAX_IDLE_TIME_SECS", 120),
		},
		HTTPConfig: HTTPConfig{
			BotPort:                getEnv("BOT_PORT", "8090"),
			CORSAllowedOrigins:     getEnv("CORS_ALLOWED_ORIGINS", ""),
			CORSAllowedOriginsSet:  os.Getenv("CORS_ALLOWED_ORIGINS") != "",
			TrustedProxies:         getEnv("TRUSTED_PROXIES", ""),
			ReadTimeoutSecs:        getEnvInt("HTTP_READ_TIMEOUT_SECS", 30),
			WriteTimeoutSecs:       getEnvInt("HTTP_WRITE_TIMEOUT_SECS", 60),
			IdleTimeoutSecs:        getEnvInt("HTTP_IDLE_TIMEOUT_SECS", 120),
			MaxHeaderBytes:         getEnvInt("HTTP_MAX_HEADER_BYTES", 1<<20),
			StaleMessageTTLSecs:    getEnvInt("STALE_MESSAGE_TTL_SECONDS", 120),
			CustomerSessionTTLSecs: getEnvInt("CUSTOMER_SESSION_TTL_SECONDS", 30*24*3600),
			APIRateLimitPerMin:     getEnvInt("API_RATE_LIMIT_PER_MIN", 300),
			LogLevel:               getEnv("LOG_LEVEL", "info"),
		},
		SecurityConfig: SecurityConfig{
			BotAdminKey:   getEnv("BOT_ADMIN_KEY", ""),
			WebhookSecret: getEnv("EVOLUTION_WEBHOOK_SECRET", ""),
			OTPPepper:     getEnv("OTP_PEPPER", ""),
		},
		IntegrationConfig: IntegrationConfig{
			EvolutionAPIURL:        getEnv("EVOLUTION_API_URL", ""),
			EvolutionAPIKey:        getEnv("EVOLUTION_API_KEY", ""),
			EvolutionInstance:      getEnv("EVOLUTION_INSTANCE", "restaurant"),
			EvolutionInstanceToken: getEnv("EVOLUTION_INSTANCE_TOKEN", ""),
			RedisURL:               getEnv("REDIS_URL", ""),
			RazorpayKeyID:          getEnv("RAZORPAY_KEY_ID", ""),
			RazorpaySecret:         getEnv("RAZORPAY_KEY_SECRET", ""),
			RazorpayWebhook:        getEnv("RAZORPAY_WEBHOOK_SECRET", ""),
		},
		DeploymentConfig: DeploymentConfig{
			PublicBaseURL:  strings.TrimRight(getEnv("PUBLIC_BASE_URL", ""), "/"),
			SingleTenant:   strings.EqualFold(getEnv("SINGLE_TENANT_MODE", "true"), "true") || getEnv("SINGLE_TENANT_MODE", "true") == "1",
			BillingEnabled: false, // open-source only; SaaS billing disabled (enable via code change)
			BaseDomain:     strings.TrimSpace(getEnv("BASE_DOMAIN", "")),
		},
		InitialOrgName:      getEnv("INITIAL_ORG_NAME", ""),
		InitialOrgSlug:      strings.ToLower(strings.TrimSpace(getEnv("INITIAL_ORG_SLUG", ""))),
		InitialCurrency:     strings.ToUpper(strings.TrimSpace(getEnv("INITIAL_CURRENCY", "INR"))),
		InitialTimezone:     getEnv("INITIAL_TIMEZONE", "UTC"),
		InitialOutletName:   getEnv("INITIAL_OUTLET_NAME", "Main Outlet"),
		TemplateRestaurantSlug: strings.ToLower(strings.TrimSpace(getEnv("TEMPLATE_RESTAURANT_SLUG", ""))),
		RestaurantName:           getEnv("RESTAURANT_NAME", ""),
		RestaurantPhone:          getEnv("RESTAURANT_PHONE", ""),
		RestaurantAddress:        getEnv("RESTAURANT_ADDRESS", ""),
		RestaurantMapURL:         getEnv("RESTAURANT_MAP_URL", ""),
		RestaurantWhatsAppNumber: getEnv("RESTAURANT_WHATSAPP_NUMBER", ""),
		DeliveryFee:              deliveryFee,
		MinOrderAmount:           minOrderAmount,
	}
}

// IsRelease reports production mode (GIN_MODE=release, baked into the
// Docker image). Development defaults below this line never apply there.
func IsRelease() bool {
	return os.Getenv("GIN_MODE") == "release"
}

// Validate enforces the deployment contract in one place. Missing
// required values are fatal errors, never silent fallbacks. Dev-only
// defaults (CORS localhost) are applied here so main.go stays linear.
func (c *Config) Validate() error {
	if os.Getenv("BOT_DATABASE_URL") == "" {
		return fmt.Errorf("BOT_DATABASE_URL must be set (run setup.sh to generate .env)")
	}
	if c.BotAdminKey == "" {
		return fmt.Errorf("BOT_ADMIN_KEY must be set (run setup.sh to generate .env)")
	}
	if c.WebhookSecret == "" {
		return fmt.Errorf("SECURITY: EVOLUTION_WEBHOOK_SECRET must be set — refusing to start with unauthenticated webhooks")
	}
	if c.OTPPepper == "" {
		return fmt.Errorf("SECURITY: OTP_PEPPER must be set — refusing to start without a session pepper")
	}
	if c.IntegrationConfig.EvolutionAPIURL == "" {
		return fmt.Errorf("SECURITY: EVOLUTION_API_URL must be set — refusing to start without Evolution API URL")
	}
	// Security: CORS origins must be explicit in production. Local dev
	// falls back to the Vite localhost defaults.
	if !c.CORSAllowedOriginsSet {
		if IsRelease() {
			return fmt.Errorf("SECURITY: CORS_ALLOWED_ORIGINS must be set explicitly when GIN_MODE=release")
		}
		c.CORSAllowedOrigins = "http://localhost:5173,http://127.0.0.1:5173"
		log.Println("WARNING: CORS_ALLOWED_ORIGINS not set — using localhost defaults for development only")
	}
	return nil
}

func getEnv(key, defaultValue string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return defaultValue
}

// getEnvInt reads an int env var; invalid or non-positive values fall back
// to the default (fail toward current behavior, never toward silence).
func getEnvInt(key string, defaultValue int) int {
	if raw := os.Getenv(key); raw != "" {
		if v, err := strconv.Atoi(strings.TrimSpace(raw)); err == nil && v > 0 {
			return v
		}
	}
	return defaultValue
}
