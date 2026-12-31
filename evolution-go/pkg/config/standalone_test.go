package config

import (
	"os"
	"path/filepath"
	"testing"
)

func setEnv(t *testing.T, key, val string) {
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

func clearEnv(t *testing.T, key string) {
	t.Helper()
	old, had := os.LookupEnv(key)
	_ = os.Unsetenv(key)
	t.Cleanup(func() {
		if had {
			_ = os.Setenv(key, old)
		}
	})
}

func TestStandaloneSQLiteConfig(t *testing.T) {
	dir := t.TempDir()
	for _, k := range []string{
		EnvStandaloneMode, EnvEvolutionDataDir, EnvEvolutionDBPath,
		"POSTGRES_AUTH_DB", "POSTGRES_USERS_DB", "POSTGRES_HOST", "POSTGRES_PORT",
		"POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB", "DATABASE_SAVE_MESSAGES",
		"GLOBAL_API_KEY",
	} {
		clearEnv(t, k)
	}
	setEnv(t, EnvStandaloneMode, "1")
	setEnv(t, EnvEvolutionDataDir, dir)
	setEnv(t, "GLOBAL_API_KEY", "test-key")

	cfg := Load()
	if cfg.GlobalApiKey != "test-key" {
		t.Fatalf("GLOBAL_API_KEY not loaded: %q", cfg.GlobalApiKey)
	}

	usersDB, err := cfg.CreateUsersDB()
	if err != nil {
		t.Fatalf("CreateUsersDB standalone failed: %v", err)
	}
	defer func() {
		sqlDB, _ := usersDB.DB()
		if sqlDB != nil {
			sqlDB.Close()
		}
	}()
	if err := usersDB.Exec("CREATE TABLE standalone_probe (id integer PRIMARY KEY)").Error; err != nil {
		t.Fatalf("users DB not writable: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "evolution.db")); err != nil {
		t.Fatalf("expected evolution.db in data dir: %v", err)
	}

	authDB, err := cfg.CreateAuthDB()
	if err != nil {
		t.Fatalf("CreateAuthDB standalone failed: %v", err)
	}
	defer authDB.Close()
	if _, err := authDB.Exec("CREATE TABLE auth_probe (id integer PRIMARY KEY)"); err != nil {
		t.Fatalf("auth DB not writable: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "auth.db")); err != nil {
		t.Fatalf("expected auth.db in data dir: %v", err)
	}

	// Ensure no PostgreSQL connection can be attempted: bogus PG env is ignored.
	setEnv(t, "POSTGRES_HOST", "127.0.0.1")
	setEnv(t, "POSTGRES_PORT", "1")
	_ = Load()
}

func TestStandaloneDBPathOverride(t *testing.T) {
	dir := t.TempDir()
	setEnv(t, EnvStandaloneMode, "1")
	setEnv(t, EnvEvolutionDBPath, filepath.Join(dir, "custom.db"))
	defer func() {
		_ = os.Unsetenv(EnvEvolutionDBPath)
		_ = os.Unsetenv(EnvStandaloneMode)
	}()
	if got := standaloneSQLiteDSN("ignored.db"); got == "" || !contains(got, "custom.db") || !contains(got, sqlitePragmas) {
		t.Fatalf("unexpected DSN: %s", got)
	}
}

func contains(s, sub string) bool {
	return len(s) >= len(sub) && (func() bool {
		for i := 0; i+len(sub) <= len(s); i++ {
			if s[i:i+len(sub)] == sub {
				return true
			}
		}
		return false
	})()
}
