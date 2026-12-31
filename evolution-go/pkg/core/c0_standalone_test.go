package core

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/evolution-foundation/evolution-go/pkg/config"
)

type blockedTransport struct {
	mu       sync.Mutex
	requests []string
}

func (b *blockedTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	b.mu.Lock()
	b.requests = append(b.requests, req.URL.String())
	b.mu.Unlock()
	return nil, errors.New("outbound HTTP blocked by test")
}

func (b *blockedTransport) count() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.requests)
}

func (b *blockedTransport) urls() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]string(nil), b.requests...)
}

func withBlockedHTTP(t *testing.T) *blockedTransport {
	t.Helper()
	blocked := &blockedTransport{}
	oldTransport := _3t.Transport
	oldClientTimeout := _3t.Timeout
	_3t.Transport = blocked
	_3t.Timeout = 200 * time.Millisecond
	t.Cleanup(func() {
		_3t.Transport = oldTransport
		_3t.Timeout = oldClientTimeout
	})
	return blocked
}

func withEnv(t *testing.T, key, val string) {
	t.Helper()
	old, had := os.LookupEnv(key)
	if err := os.Setenv(key, val); err != nil {
		t.Fatalf("setenv %s: %v", key, err)
	}
	t.Cleanup(func() {
		if had {
			_ = os.Setenv(key, old)
		} else {
			_ = os.Unsetenv(key)
		}
	})
}

func TestStandaloneBypassSkipsRemoteActivation(t *testing.T) {
	gin.SetMode(gin.TestMode)
	blocked := withBlockedHTTP(t)
	withEnv(t, "OCP_DESKTOP_STANDALONE", "1")
	withEnv(t, "GLOBAL_API_KEY", "standalone-test-key")
	withEnv(t, "EVOLUTION_OPERATOR_EMAIL", "nobody@example.com")

	// Standalone bypass must succeed against pure-Go SQLite with runtime_configs
	// migrated, and all outbound HTTP to the license host blocked.
	dataDir := t.TempDir()
	withEnv(t, config.EnvEvolutionDataDir, dataDir)
	withEnv(t, "GLOBAL_API_KEY", "standalone-test-key")
	cfg := config.Load()
	db, err := cfg.CreateUsersDB()
	if err != nil {
		t.Fatalf("standalone SQLite DB: %v", err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatalf("sql.DB: %v", err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	SetDB(db)
	if err := MigrateDB(); err != nil {
		t.Fatalf("MigrateDB: %v", err)
	}
	rc := InitializeRuntime("evolution-go", "test", "standalone-test-key")
	if rc == nil {
		t.Fatal("InitializeRuntime returned nil")
	}
	if ok, _ := ValidateContext(rc); !ok {
		t.Fatal("ValidateContext(rc) expected true in standalone mode")
	}
	if rc.APIKey() != "standalone-test-key" {
		t.Fatalf("unexpected API key: %q", rc.APIKey())
	}
	if _rs.Load() != rc {
		t.Fatal("global runtime context not stored")
	}
	if blocked.count() != 0 {
		t.Fatalf("expected zero outbound HTTP requests, got %d: %v", blocked.count(), blocked.urls())
	}

	// No heartbeat / shutdown egress in standalone mode.
	StartHeartbeat(t.Context(), rc, time.Now())
	Shutdown(rc)
	if blocked.count() != 0 {
		t.Fatalf("heartbeat/shutdown made outbound requests: %v", blocked.urls())
	}

	// GateMiddleware must allow /instance/* and license routes must never call out.
	eng := gin.New()
	eng.Use(GateMiddleware(rc))
	LicenseRoutes(eng, rc)
	eng.GET("/instance/ping", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"ok": true}) })
	eng.GET("/health", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"status": "ok"}) })

	for _, path := range []string{"/instance/ping", "/license/status", "/health"} {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		eng.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("GET %s: expected 200 in standalone mode, got %d: %s", path, w.Code, w.Body.String())
		}
	}
	for _, path := range []string{"/license/register", "/license/activate"} {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		eng.ServeHTTP(w, req)
		if w.Code != http.StatusNotFound {
			t.Fatalf("GET %s: expected 404 (remote license routes disabled) in standalone mode, got %d", path, w.Code)
		}
	}
	if blocked.count() != 0 {
		t.Fatalf("gate/license routes made outbound requests: %v", blocked.urls())
	}
}

func TestStandaloneBypassOffWithoutEnv(t *testing.T) {
	withBlockedHTTP(t)
	old, had := os.LookupEnv("OCP_DESKTOP_STANDALONE")
	_ = os.Unsetenv("OCP_DESKTOP_STANDALONE")
	t.Cleanup(func() {
		if had {
			_ = os.Setenv("OCP_DESKTOP_STANDALONE", old)
		}
	})
	if standaloneMode() {
		t.Fatal("standaloneMode() should be false when env is unset")
	}

	// Without the gate, ValidateContext on a non-activated context is false.
	rc := &RuntimeContext{_pl87: "standalone-test-key", _kni: "", _z14: "instance-id"}
	if ok, _ := ValidateContext(rc); ok {
		t.Fatal("non-standalone context must not be valid without activation")
	}
}
