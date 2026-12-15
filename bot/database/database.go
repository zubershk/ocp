package database

import (
	"database/sql"
	"fmt"
	"os"
	"strings"
	"time"

	_ "github.com/lib/pq"
	"orangecheesepizza/bot/config"
)

var DB *sql.DB

// UseSQLite reports whether the app is running in embedded-SQLite desktop mode.
func UseSQLite() bool {
	desk := os.Getenv("DESKTOP_MODE")
	return strings.EqualFold(desk, "true") || desk == "1"
}

func Init(cfg *config.Config) error {
	var err error
	if UseSQLite() {
		// Embedded SQLite (pure Go, no CGO) with a SQL translation layer.
		dsn := cfg.BotDatabaseURL
		// Accept sqlite:///path, sqlite://path, or file:path forms; normalize
		// to a plain filesystem path.
		dsn = strings.TrimPrefix(dsn, "sqlite://")
		dsn = strings.TrimPrefix(dsn, "sqlite:")
		dsn = strings.TrimPrefix(dsn, "file:")
		if dsn == "" {
			return fmt.Errorf("BOT_DATABASE_URL must be set for SQLite (e.g. sqlite://<path>/ocp.db)")
		}
		// Normalize path: only Windows drive paths (/C:/... -> C:/...) need the
		// leading slash stripped. Unix absolute paths (/Users/...) must keep it.
		if len(dsn) > 2 && dsn[0] == '/' && dsn[2] == ':' {
			dsn = strings.TrimLeft(dsn, "/")
		}
		// Strip any pre-existing query/fragment the caller appended (e.g. a
		// stray sslmode) so our own _pragma params aren't lost.
		if i := strings.IndexAny(dsn, "?#"); i >= 0 {
			dsn = dsn[:i]
		}
		// Build a file: URI; escape the path so '?'/'#' in filenames are safe.
		conn := "file:" + sqlitePathEscape(dsn) + "?_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)"
		DB, err = sql.Open("ocpsqlite", conn)
		if err != nil {
			return fmt.Errorf("failed to open database: %w", err)
		}
		DB.SetMaxOpenConns(1) // embedded SQLite: one connection, busy_timeout handles contention
	} else {
		DB, err = sql.Open("postgres", cfg.BotDatabaseURL)
		if err != nil {
			return fmt.Errorf("failed to open database: %w", err)
		}
		DB.SetMaxOpenConns(cfg.MaxOpenConns)
	}
	DB.SetMaxIdleConns(cfg.MaxIdleConns)
	DB.SetConnMaxLifetime(time.Duration(cfg.ConnMaxLifetimeSecs) * time.Second)
	DB.SetConnMaxIdleTime(time.Duration(cfg.ConnMaxIdleTimeSecs) * time.Second)
	if err = DB.Ping(); err != nil {
		return fmt.Errorf("failed to ping database: %w", err)
	}
	return nil
}

// InitFromDSN is used by tests to open a SQLite DB without a full Config.
// sqlitePathEscape escapes a filesystem path for a SQLite file: URI. Backslashes
// are normalized to slashes; characters that would break URI parsing are
// percent-encoded. Windows drive letters are preserved.
func sqlitePathEscape(p string) string {
	p = strings.ReplaceAll(p, "\\", "/")
	var b strings.Builder
	for _, r := range p {
		switch r {
		case '?', '#', '%', ' ', '"', '<', '>', '|':
			fmt.Fprintf(&b, "%%%02X", r)
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

func InitFromDSN(dsn string) error {
	cfg := &config.Config{DatabaseConfig: config.DatabaseConfig{BotDatabaseURL: dsn}}
	return Init(cfg)
}

func Close() error {
	if DB != nil {
		return DB.Close()
	}
	return nil
}
