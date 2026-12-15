package database

import (
	"context"
	"database/sql"
	"embed"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Embed all migration SQL into the binary so the desktop app needs no external
// migration files. The filesystem path remains the primary source for dev/deploy.
//go:embed migrations/*.sql
var embeddedMigrations embed.FS

// migrationsTableName tracks which migration FILES were applied so each
// runs exactly once over the life of the database. Seed-style files must
// therefore be internally idempotent (they are: ON CONFLICT/upserts),
// and legacy non-idempotent seeds (002) can never re-insert duplicates.
const migrationsTableName = "schema_migrations"

func ensureTracker() error {
	_, err := DB.Exec(`
		CREATE TABLE IF NOT EXISTS ` + migrationsTableName + ` (
			name       VARCHAR(255) PRIMARY KEY,
			applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
		)
	`)
	return err
}

func isApplied(name string) (bool, error) {
	var exists bool
	err := DB.QueryRow(
		`SELECT EXISTS(SELECT 1 FROM `+migrationsTableName+` WHERE name=$1)`,
		name).Scan(&exists)
	return exists, err
}

func markApplied(tx *sql.Tx, name string) error {
	_, err := tx.Exec(
		`INSERT INTO `+migrationsTableName+` (name) VALUES ($1) ON CONFLICT DO NOTHING`,
		name)
	return err
}

func RunMigrations() error {
	if err := ensureTracker(); err != nil {
		return fmt.Errorf("failed to create %s: %w", migrationsTableName, err)
	}
	// Advisory lock to serialize concurrent runners (multi-replica deploys).
	// Hold the lock on ONE dedicated connection — a session-scoped advisory
	// lock acquired via DB.QueryRow and released via DB.Exec could land on a
	// different pooled connection and never actually be released.
	// Blocking lock with a configurable timeout avoids the old crash-storm
	// where every replica but one called log.Fatalf on STARTUP.
	var lockConn *sql.Conn
	var err error
	if !UseSQLite() {
		lockConn, err = DB.Conn(context.Background())
		if err != nil {
			return fmt.Errorf("failed to acquire migration lock connection: %w", err)
		}
	}
	defer func() {
		if lockConn != nil {
			_ = lockConn.Close()
		}
	}()
	timeoutSecs := 60
	if v, e := strconv.Atoi(os.Getenv("MIGRATION_LOCK_TIMEOUT_SECS")); e == nil && v > 0 {
		timeoutSecs = v
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutSecs)*time.Second)
	defer cancel()
	if lockConn != nil {
		if _, err := lockConn.ExecContext(ctx, `SELECT pg_advisory_lock(87654321)`); err != nil {
			return fmt.Errorf("failed to acquire migration advisory lock within %ds: %w", timeoutSecs, err)
		}
		defer func() {
			_, _ = lockConn.ExecContext(context.Background(), `SELECT pg_advisory_unlock(87654321)`)
		}()
	}

	// Support both run styles: repo root (bot/migrations) and bot/ cwd.
	// Fall back to migrations embedded in the binary (desktop app has no files).
	candidates := []string{"migrations", "bot/migrations"}
	var migrationsDir string
	var entries []os.DirEntry
	// In desktop mode ALWAYS use embedded migrations — a stray filesystem
	// directory relative to the bot cwd could be stale or partial.
	if !UseSQLite() {
		for _, dir := range candidates {
			entries, err = os.ReadDir(dir)
			if err == nil {
				migrationsDir = dir
				break
			}
		}
	}

	// Build a name -> SQL map (filesystem wins, embedded is fallback).
	type migration struct{ name, sql string }
	var migrations []migration
	if migrationsDir != "" {
		for _, entry := range entries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".sql") {
				continue
			}
			data, e := os.ReadFile(filepath.Join(migrationsDir, entry.Name()))
			if e == nil {
				migrations = append(migrations, migration{entry.Name(), string(data)})
			}
		}
	} else {
		ents, e := fs.ReadDir(embeddedMigrations, "migrations")
		if e != nil {
			return fmt.Errorf("failed to read embedded migrations: %w", e)
		}
		for _, ent := range ents {
			if ent.IsDir() || !strings.HasSuffix(ent.Name(), ".sql") {
				continue
			}
			data, e := fs.ReadFile(embeddedMigrations, "migrations/"+ent.Name())
			if e == nil {
				migrations = append(migrations, migration{ent.Name(), string(data)})
			}
		}
	}
	sort.Slice(migrations, func(i, j int) bool { return migrations[i].name < migrations[j].name })

	for _, m := range migrations {
		entry := m.name
		content := []byte(m.sql)
		applied, err := isApplied(entry)
		if err != nil {
			return err
		}
		if applied {
			continue // run-once guarantee
		}

		tx, err := DB.Begin()
		if err != nil {
			return fmt.Errorf("failed to begin transaction for %s: %w", entry, err)
		}
		if UseSQLite() {
			// SQLite driver can't execute multiple statements in one Exec;
			// split into individual statements (translation happens in driver).
			for _, stmt := range splitStatements(stripSQLComments(string(content))) {
				if _, err := tx.Exec(stmt); err != nil {
					// Ignore statements we intentionally strip (PL/pgSQL triggers, etc.)
					if strings.Contains(err.Error(), "syntax error") && (strings.Contains(stmt, "TRIGGER") || strings.Contains(stmt, "FUNCTION")) {
						log.Printf("skipping unsupported statement in %s: %s", entry, truncate(stmt, 80))
						continue
					}
					// ADD COLUMN IF NOT EXISTS semantics: column already exists -> skip.
					if strings.Contains(err.Error(), "duplicate column name") {
						log.Printf("skipping existing column in %s: %s", entry, truncate(stmt, 80))
						continue
					}
					_ = tx.Rollback()
					return fmt.Errorf("failed to execute migration %s: %w\nstatement: %s", entry, err, truncate(stmt, 200))
				}
			}
		} else {
			if _, err := tx.Exec(string(content)); err != nil {
				_ = tx.Rollback()
				return fmt.Errorf("failed to execute migration %s: %w", entry, err)
			}
		}
		if err := markApplied(tx, entry); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("failed to record migration %s: %w", entry, err)
		}
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("failed to commit migration %s: %w", entry, err)
		}
		log.Printf("migration applied: %s", entry)
	}

	// SQLite desktop: Postgres migrations backfill restaurant_id inside
	// PL/pgSQL DO blocks that we strip. After ALL migrations have run (columns
	// now exist), backfill any NULL tenant IDs to the bootstrap restaurant.
	if UseSQLite() {
		// Postgres backfills restaurant_id inside PL/pgSQL DO blocks that we
		// strip on SQLite; replay them here. The table list must cover EVERY
		// tenant-scoped table (e.g. menu_crusts would otherwise lose all
		// crusts; admin_audit_log uses organization_id, handled separately).
		bootstrapRestaurant := `(SELECT id FROM restaurants ORDER BY id LIMIT 1)`
		for _, table := range []string{
			"bot_messages", "site_settings", "site_pages", "menu_items",
			"menu_categories", "menu_crusts", "customers", "reviews", "orders", "order_items",
			"restaurant_config", "carts", "customer_states", "whatsapp_cart_items",
			"whatsapp_conversations", "whatsapp_messages", "customer_otps",
			"customer_sessions", "processed_messages", "restaurant_outlets",
		} {
			if _, err := DB.Exec(`UPDATE ` + table + ` SET restaurant_id = ` + bootstrapRestaurant + ` WHERE restaurant_id IS NULL`); err != nil {
				log.Printf("tenant backfill failed for %s: %v", table, err)
			}
		}
		// admin_audit_log is keyed by organization_id, not restaurant_id.
		if _, err := DB.Exec(`UPDATE admin_audit_log SET organization_id = (SELECT id FROM organizations ORDER BY id LIMIT 1) WHERE organization_id IS NULL`); err != nil {
			log.Printf("tenant backfill failed for admin_audit_log: %v", err)
		}
	}
	return nil
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "..."
}
