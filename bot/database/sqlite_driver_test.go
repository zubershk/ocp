package database

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// TestSQLiteTranslation verifies that the Postgres->SQLite translation layer
// produces working SQL for the patterns used by the desktop (SQLite) build.
func TestSQLiteTranslation(t *testing.T) {
	dir := t.TempDir()
	dbFile := filepath.Join(dir, "test.db")
	os.Setenv("DESKTOP_MODE", "true")
	defer os.Unsetenv("DESKTOP_MODE")

	if err := InitForTest("sqlite://" + dbFile); err != nil {
		t.Fatalf("init: %v", err)
	}
	defer Close()

	// CREATE SEQUENCE + nextval -> counter table with atomic increment.
	for _, stmt := range []string{
		`CREATE SEQUENCE IF NOT EXISTS ocp_order_number_seq START 1`,
	} {
		if _, err := DB.Exec(stmt); err != nil {
			t.Fatalf("sequence creation failed: %v\nstmt: %s", err, stmt)
		}
	}
	for want := 1; want <= 3; want++ {
		var got int
		if err := DB.QueryRow(`SELECT nextval('ocp_order_number_seq')`).Scan(&got); err != nil {
			t.Fatalf("nextval failed: %v", err)
		}
		if got != want {
			t.Fatalf("nextval = %d, want %d", got, want)
		}
	}

	// Date arithmetic translations.
	if _, err := DB.Exec(`CREATE TABLE t (created_at TEXT, n INTEGER)`); err != nil {
		t.Fatal(err)
	}
	if _, err := DB.Exec(`INSERT INTO t VALUES (datetime('now'), 5), (datetime('now','-3 days'), 2)`); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := DB.QueryRow(`SELECT COUNT(*) FROM t WHERE created_at >= CURRENT_DATE - INTERVAL '6 days'`).Scan(&n); err != nil {
		t.Fatalf("INTERVAL translation failed: %v", err)
	}
	if n != 2 {
		t.Fatalf("INTERVAL count = %d, want 2", n)
	}
	if err := DB.QueryRow(`SELECT COUNT(*) FROM t WHERE created_at > NOW() - INTERVAL '1 day'`).Scan(&n); err != nil {
		t.Fatalf("NOW()-INTERVAL translation failed: %v", err)
	}
	if n != 1 {
		t.Fatalf("NOW()-INTERVAL count = %d, want 1", n)
	}
	var hour int
	if err := DB.QueryRow(`SELECT EXTRACT(HOUR FROM created_at) FROM t LIMIT 1`).Scan(&hour); err != nil {
		t.Fatalf("EXTRACT HOUR translation failed: %v", err)
	}
	if err := DB.QueryRow(`SELECT EXTRACT(EPOCH FROM (NOW() - created_at)) FROM t LIMIT 1`).Scan(&hour); err != nil {
		t.Fatalf("EXTRACT EPOCH translation failed: %v", err)
	}
	if err := DB.QueryRow(`SELECT to_char(created_at::date,'YYYY-MM-DD') FROM t LIMIT 1`).Scan(&n); err != nil {
		// to_char returns text; scanning into int may fail - use string
	}
	var day string
	if err := DB.QueryRow(`SELECT to_char(created_at::date,'YYYY-MM-DD') FROM t LIMIT 1`).Scan(&day); err != nil {
		t.Fatalf("to_char translation failed: %v", err)
	}
	if len(day) != 10 {
		t.Fatalf("to_char = %q, want YYYY-MM-DD", day)
	}

	// generate_series -> recursive CTE.
	rows, err := DB.Query(`SELECT to_char(d::date,'YYYY-MM-DD') as day FROM generate_series($1::date, $2::date, '1 day') d`, time.Now().Format("2006-01-02"), time.Now().Format("2006-01-02"))
	if err != nil {
		t.Fatalf("generate_series translation failed: %v", err)
	}
	count := 0
	for rows.Next() {
		count++
	}
	rows.Close()
	if count != 1 {
		t.Fatalf("generate_series rows = %d, want 1", count)
	}

	// ON CONFLICT with target must still work.
	if _, err := DB.Exec(`CREATE TABLE u (id INTEGER PRIMARY KEY, key TEXT UNIQUE, val TEXT)`); err != nil {
		t.Fatal(err)
	}
	if _, err := DB.Exec(`INSERT INTO u (id,key,val) VALUES (1,'a','x') ON CONFLICT (key) DO UPDATE SET val = excluded.val`); err != nil {
		t.Fatalf("ON CONFLICT DO UPDATE failed: %v", err)
	}
	if _, err := DB.Exec(`INSERT INTO u (id,key,val) VALUES (2,'a','y') ON CONFLICT (key) DO NOTHING`); err != nil {
		t.Fatalf("ON CONFLICT DO NOTHING failed: %v", err)
	}
	_ = time.Now()
}

func InitForTest(dsn string) error {
	os.Setenv("DESKTOP_MODE", "true")
	return InitFromDSN(dsn)
}
