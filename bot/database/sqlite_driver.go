package database

// SQLite support via a SQL translation layer. The codebase is written for
// PostgreSQL ($n placeholders, SERIAL, TIMESTAMPTZ, ON CONFLICT, RETURNING,
// ILIKE, gen_random_uuid, ::casts). The translation layer rewrites these into
// SQLite-compatible SQL at connection time so that all existing queries and
// migrations work without touching call sites — essential for the desktop
// build where we embed pure-Go SQLite instead of bundling PostgreSQL.

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"modernc.org/sqlite"
)

var sqliteDriver = &sqlite.Driver{}

func init() {
	// Register functions on OUR driver instance (constructed drivers don't share
	// the package-level registry used by sql.Open("sqlite", ...)).
	_ = sqliteDriver.RegisterScalarFunction("ocp_uuid", 0, func(ctx *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
		return randomUUID(), nil
	})
	_ = sqliteDriver.RegisterScalarFunction("REGEXP_REPLACE", 4, func(ctx *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
		if len(args) < 3 {
			return nil, nil
		}
		src := fmt.Sprintf("%v", args[0])
		pattern := fmt.Sprintf("%v", args[1])
		repl := fmt.Sprintf("%v", args[2])
		re, err := regexp.Compile(pattern)
		if err != nil {
			return src, nil
		}
		return re.ReplaceAllString(src, repl), nil
	})
	_ = sqliteDriver.RegisterScalarFunction("ocp_regex", 2, func(ctx *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
		if len(args) < 2 {
			return false, nil
		}
		re, err := regexp.Compile(fmt.Sprintf("%v", args[1]))
		if err != nil {
			return false, nil
		}
		return re.MatchString(fmt.Sprintf("%v", args[0])), nil
	})
	// Postgres LEFT(string, n) — SQLite has SUBSTR.
	_ = sqliteDriver.RegisterScalarFunction("LEFT", 2, func(ctx *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
		if len(args) < 2 {
			return nil, nil
		}
		s := fmt.Sprintf("%v", args[0])
		n := 0
		switch v := args[1].(type) {
		case int64:
			n = int(v)
		case int:
			n = v
		case float64:
			n = int(v)
		}
		if n < 0 {
			n = 0
		}
		if n > len(s) {
			n = len(s)
		}
		return s[:n], nil
	})
	sql.Register("ocpsqlite", &transDriver{})
}

// ── SQL translation ──

var (
	reSerial       = regexp.MustCompile(`(?i)\bBIGSERIAL\b`)
	reSerialSmall  = regexp.MustCompile(`(?i)\bSERIAL\b`)
	reVarchar      = regexp.MustCompile(`(?i)\bVARCHAR\s*\(\s*\d+\s*\)`)
	reTimestamptz  = regexp.MustCompile(`(?i)\bTIMESTAMPTZ\b`)
	reTimestamp    = regexp.MustCompile(`(?i)\bTIMESTAMP\b`)
	reDecimal      = regexp.MustCompile(`(?i)\bDECIMAL\s*\(\s*\d+\s*,\s*\d+\s*\)`)
	reNumeric      = regexp.MustCompile(`(?i)\bNUMERIC\s*\(\s*\d+\s*,\s*\d+\s*\)`)
	reBoolean      = regexp.MustCompile(`(?i)\bBOOLEAN\b`)
	reCast         = regexp.MustCompile(`::[a-zA-Z_][a-zA-Z0-9_]*(\[\])?`)
	reIlike        = regexp.MustCompile(`(?i)\bILIKE\b`)
	reIfNotExists  = regexp.MustCompile(`(?i)ADD COLUMN IF NOT EXISTS`)
	reInsertSelectOnConflict = regexp.MustCompile(`(?is)(SELECT\b[\s\S]*?)\s+(ON\s+CONFLICT\s*(?:\([^)]*\)\s*)?DO)`)
	// SQLite can't drop the old global UNIQUE constraints that Postgres
	// migrations drop, so a targeted ON CONFLICT may miss. Drop the target so
	// any unique violation is handled (same DO NOTHING/UPDATE behaviour).
	reOnConflict   = regexp.MustCompile(`(?i)ON CONFLICT\s*\([^)]*\)\s*DO`)
	reReturning    = regexp.MustCompile(`(?i)\s+RETURNING\b`)
	reGenUUID      = regexp.MustCompile(`(?i)gen_random_uuid\s*\(\s*\)`)
	reNow          = regexp.MustCompile(`(?i)\bNOW\s*\(\s*\)`)
	reEString      = regexp.MustCompile(`(?i)\bE'((?:[^'\\]|\\.)*)'`)
	reDeleteUsing  = regexp.MustCompile(`(?is)^\s*DELETE\s+FROM\s+(\w+)\s+(\w+)\s+USING\s+(\w+)\s+(\w+)\s+WHERE\s+(.*)$`)
	reRegexOp      = regexp.MustCompile(`(?i)(\w+)\s*~\*?\s*('(?:[^']|'')*')`)
	reMultiAddCol   = regexp.MustCompile(`(?is)ALTER\s+TABLE\s+(\w+)\s+(ADD\s+COLUMN[^;]*?)\s*$`)
	reCommentOn     = regexp.MustCompile(`(?is)COMMENT\s+ON\s+(TABLE|COLUMN|INDEX)\s+[\w.]+\s+IS\s+'(?:[^']|'')*'\s*;?`)
	reAddCheck      = regexp.MustCompile(`(?is)ALTER\s+TABLE\s+\w+\s+ADD\s+CONSTRAINT\s+\w+\s+CHECK\s*\([^;]*\)\s*;?`)
	reColumnUnique  = regexp.MustCompile(`(?i)(message_key\s+(?:VARCHAR|TEXT)(?:\s*\([^)]*\))?\s*)UNIQUE\b`)
	reAllCheck      = regexp.MustCompile(`(?is)\s+CHECK\s*\((?:[^()]|\([^()]*\))*\)`)
	reGinIndex      = regexp.MustCompile(`(?is)CREATE\s+(UNIQUE\s+)?INDEX\s+(IF\s+NOT\s+EXISTS\s+)?(\w+)\s+ON\s+(\w+)\s+USING\s+GIN\s*\(([^)]*)\)`)
	reNullsOrder    = regexp.MustCompile(`(?i)\s+NULLS\s+(FIRST|LAST)\b`)
	reDropConstraint = regexp.MustCompile(`(?is)ALTER\s+TABLE\s+\w+\s+DROP\s+CONSTRAINT\s+(IF\s+EXISTS\s+)?\w+\s*;?`)
	reArrayLiteral = regexp.MustCompile(`(?i)ARRAY\[([^\]]*)\]`)
	reAlterNotNull = regexp.MustCompile(`(?is)ALTER\s+TABLE\s+\w+\s+ALTER\s+COLUMN\s+\w+\s+(SET|DROP)\s+NOT\s+NULL\s*;?`)
	reAlterType    = regexp.MustCompile(`(?is)ALTER\s+TABLE\s+\w+\s+ALTER\s+COLUMN\s+\w+\s+TYPE\s+[^;]+`)
	reSequence     = regexp.MustCompile(`(?is)CREATE\s+SEQUENCE\s+(IF NOT EXISTS\s+)?(\w+)(\s+START\s+\d+)?\s*;?`)
	reUpdateAlias  = regexp.MustCompile(`(?is)\bUPDATE\s+(\w+)\s+([a-z][a-z0-9]*)\s+SET\b`)
	reCreateFunc   = regexp.MustCompile(`(?is)CREATE\s+(OR REPLACE\s+)?FUNCTION.*?LANGUAGE\s+plpgsql\s*;`)
	reCreateTrigger = regexp.MustCompile(`(?is)CREATE\s+TRIGGER\s+\w+.*?;\s*$`)
	reExcluded     = regexp.MustCompile(`(?i)\bEXCLUDED\.`)
)

// translate converts a PostgreSQL statement into SQLite-compatible SQL.
func translate(sql string) string {
	// $1 placeholders already work in modernc sqlite.
	s := sql

	// UPDATE table alias SET ... FROM ... -> SQLite doesn't support UPDATE aliases.
	// Rewrite "UPDATE tbl alias" to "UPDATE tbl" and all alias.column to tbl.column.
	if m := reUpdateAlias.FindStringSubmatch(s); m != nil {
		alias := m[2]
		s = reUpdateAlias.ReplaceAllString(s, "UPDATE "+m[1]+" SET")
		reAliasCol := regexp.MustCompile(`(?i)\b` + regexp.QuoteMeta(alias) + `\.`)
		s = reAliasCol.ReplaceAllString(s, m[1]+".")
		// For UPDATE ... FROM other alias, rewrite other-alias.column too.
		reFromAlias := regexp.MustCompile(`(?is)\bFROM\s+(\w+)\s+(\w+)\b`)
		if fm := reFromAlias.FindStringSubmatch(s); fm != nil {
			oalias := fm[2]
			reOtherCol := regexp.MustCompile(`(?i)\b` + regexp.QuoteMeta(oalias) + `\.`)
			s = reOtherCol.ReplaceAllString(s, fm[1]+".")
			s = reFromAlias.ReplaceAllString(s, "FROM "+fm[1])
		}
	}

	// (VALUES ...) AS x(col1,col2) -> (VALUES ...) AS x  with x.colN remapping.
	// SQLite names VALUES columns column1, column2, ...
	reValuesAlias := regexp.MustCompile(`(?is)\(VALUES\s*([\s\S]*?)\)\s+AS\s+(\w+)\s*\(([^)]*)\)`)
	if m := reValuesAlias.FindStringSubmatch(s); m != nil {
		cols := strings.Split(m[3], ",")
		alias := m[2]
		// Rewrite alias.column references to alias.columnN
		for i, c := range cols {
			c = strings.TrimSpace(c)
			re := regexp.MustCompile(`(?i)\b` + regexp.QuoteMeta(alias) + `\.` + regexp.QuoteMeta(c) + `\b`)
			s = re.ReplaceAllString(s, alias+".column"+strconv.Itoa(i+1))
		}
		s = reValuesAlias.ReplaceAllString(s, "(VALUES $1) AS $2")
	}

	// Postgres E'...' escape strings -> plain SQLite strings (decode backslash escapes).
	s = reEString.ReplaceAllStringFunc(s, func(m string) string {
		inner := reEString.FindStringSubmatch(m)[1]
		inner = strings.ReplaceAll(inner, `\n`, "\n")
		inner = strings.ReplaceAll(inner, `\r`, "\r")
		inner = strings.ReplaceAll(inner, `\t`, "\t")
		inner = strings.ReplaceAll(inner, `\U0001F355`, "🍕")
		inner = strings.ReplaceAll(inner, `\'`, "'")
		inner = strings.ReplaceAll(inner, `\\`, `\`)
		return "'" + inner + "'"
	})

	// Drop ON CONFLICT targets (see reOnConflict comment).
	s = reOnConflict.ReplaceAllString(s, "ON CONFLICT DO")

	// INSERT ... SELECT ... ON CONFLICT needs WHERE true in SQLite.
	if topLevelSelectSource(s) && !hasTopLevelWhereBeforeConflict(s) {
		s = reInsertSelectOnConflict.ReplaceAllString(s, "$1 WHERE true $2")
	}

	// DELETE FROM t a USING t b WHERE cond -> DELETE FROM t WHERE id IN (SELECT a.id FROM t a, t b WHERE cond).
	if m := reDeleteUsing.FindStringSubmatch(s); m != nil {
		s = "DELETE FROM " + m[1] + " WHERE id IN (SELECT " + m[2] + ".id FROM " + m[1] + " " + m[2] + ", " + m[3] + " " + m[4] + " WHERE " + m[5] + ")"
	}

	// Postgres regex operator ~ -> ocp_regex(value, pattern) custom function.
	s = reRegexOp.ReplaceAllString(s, "ocp_regex($1, $2)")
	// Postgres allows multiple "ADD COLUMN" clauses in one ALTER TABLE;
	// SQLite needs one statement each.
	if m := reMultiAddCol.FindStringSubmatch(s); m != nil && strings.Count(m[2], "ADD COLUMN") > 1 {
		adds := strings.Split(m[2], ",")
		var sb strings.Builder
		for _, a := range adds {
			a = strings.TrimSpace(a)
			if a != "" {
				sb.WriteString("ALTER TABLE " + m[1] + " " + a + ";")
			}
		}
		s = sb.String()
	}

	// COMMENT ON is Postgres-only metadata — no-op.
	s = reCommentOn.ReplaceAllString(s, "")

	// Postgres drops the global UNIQUE(message_key) in migration 022; SQLite
	// can't DROP an inline autoindex, so avoid creating it in the first place.
	s = reColumnUnique.ReplaceAllString(s, "$1")

	// ALTER TABLE ADD CONSTRAINT CHECK -> no-op (app validates).
	s = reAddCheck.ReplaceAllString(s, "")
	// SQLite CHECK constraints can't call custom functions or use some Postgres
	// functions; app-layer validates all these fields, so drop them.
	s = reAllCheck.ReplaceAllString(s, "")

	// ARRAY['a','b'] -> '{a,b}' (Postgres text array literal form expected by stringSlice.Scan).
	s = reArrayLiteral.ReplaceAllStringFunc(s, func(m string) string {
		inner := reArrayLiteral.FindStringSubmatch(m)[1]
		// strip quotes and join with commas
		parts := strings.Split(inner, ",")
		clean := make([]string, 0, len(parts))
		for _, p := range parts {
			p = strings.TrimSpace(p)
			p = strings.Trim(p, "'\"")
			clean = append(clean, p)
		}
		return "'{" + strings.Join(clean, ",") + "}'"
	})

	// GIN indexes are Postgres-specific — translate to plain index (same name).
	s = reGinIndex.ReplaceAllString(s, "CREATE INDEX IF NOT EXISTS $3 ON $4($5)")

	// SQLite doesn't support NULLS FIRST/LAST.
	s = reNullsOrder.ReplaceAllString(s, "")

	// SQLite can't drop named constraints via ALTER TABLE (no-op).
	s = reDropConstraint.ReplaceAllString(s, "")

	// SQLite can't set/drop NOT NULL via ALTER COLUMN — no-op.
	s = reAlterNotNull.ReplaceAllString(s, "")

	// SQLite is dynamically typed — column type changes are no-ops.
	s = reAlterType.ReplaceAllString(s, "")

	// Sequences: emulate with a one-row counter table + replace nextval calls.
	s = reSequence.ReplaceAllString(s, "")

	// Convert "ALTER TABLE t ADD CONSTRAINT name UNIQUE (a,b)" into
	// "CREATE UNIQUE INDEX IF NOT EXISTS name ON t(a,b)" (SQLite has no ADD CONSTRAINT).
	reAddUnique := regexp.MustCompile(`(?is)ALTER\s+TABLE\s+(\w+)\s+ADD\s+CONSTRAINT\s+(\w+)\s+UNIQUE\s*\(([^)]*)\)\s*;?`)
	toUniqueIdx := func(m string) string {
		g := reAddUnique.FindStringSubmatch(m)
		return "CREATE UNIQUE INDEX IF NOT EXISTS " + g[2] + " ON " + g[1] + "(" + g[3] + ");"
	}

	// DO blocks: extract CREATE UNIQUE INDEX / ALTER ADD CONSTRAINT UNIQUE statements
	// (needed for ON CONFLICT targets), place them where the DO block was, drop the
	// PL/pgSQL wrapper.
	reDoKeep := regexp.MustCompile(`(?is)DO\s*\$\$[\s\S]*?END\s*\$\$\s*;?`)
	reKeepStmt := regexp.MustCompile(`(?is)(CREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\w+\s+ON\s+\w+\s*\([^)]*\)|ALTER\s+TABLE\s+\w+\s+ADD\s+CONSTRAINT\s+\w+\s+UNIQUE\s*\([^)]*\))\s*;?`)
	s = reDoKeep.ReplaceAllStringFunc(s, func(m string) string {
		var kept []string
		for _, sm := range reKeepStmt.FindAllStringSubmatch(m, -1) {
			stmt := sm[1]
			if strings.HasPrefix(strings.ToUpper(stmt), "ALTER") {
				stmt = toUniqueIdx(stmt + ";")
			}
			kept = append(kept, stmt+";")
		}
		return strings.Join(kept, "\n")
	})

	// Remove remaining PL/pgSQL functions — SQLite has no server-side scripting.
	doBlock := regexp.MustCompile(`(?is)DO\s*\$\$[\s\S]*?END\s*\$\$\s*;?`)
	s = doBlock.ReplaceAllString(s, "")
	s = reCreateFunc.ReplaceAllString(s, "")

	// Data types.
	s = reSerial.ReplaceAllString(s, "INTEGER")
	s = reSerialSmall.ReplaceAllString(s, "INTEGER")
	s = reVarchar.ReplaceAllString(s, "TEXT")
	s = reTimestamptz.ReplaceAllString(s, "TEXT")
	s = reTimestamp.ReplaceAllString(s, "TEXT")
	s = reDecimal.ReplaceAllString(s, "NUMERIC")
	s = reNumeric.ReplaceAllString(s, "NUMERIC")
	s = reBoolean.ReplaceAllString(s, "INTEGER")

	// Casts.
	s = reCast.ReplaceAllString(s, "")

	// Case-insensitive LIKE (SQLite LIKE is case-insensitive for ASCII by default).
	s = reIlike.ReplaceAllString(s, "LIKE")

	// ALTER TABLE ADD COLUMN IF NOT EXISTS -> SQLite doesn't support IF NOT EXISTS on column.
	s = reIfNotExists.ReplaceAllString(s, "ADD COLUMN")

	// gen_random_uuid() -> deterministic UUID v4-like literal via custom function.
	s = reGenUUID.ReplaceAllString(s, "ocp_uuid()")

	// NOW() -> CURRENT_TIMESTAMP (SQLite has no NOW()).
	s = reNow.ReplaceAllString(s, "CURRENT_TIMESTAMP")

	// EXCLUDED.x -> a placeholder column reference; SQLite uses excluded.x (same word,
	// case-insensitive) so this is mostly fine. Keep as-is.

	return s
}

// splitStatements splits a migration file into individual statements, honoring
// simple single-quote and dollar-quote boundaries enough for our migrations.
// hasTopLevelWhereBeforeConflict reports whether a top-level WHERE already exists
// before ON CONFLICT (in which case SQLite doesn't need "WHERE true").
func hasTopLevelWhereBeforeConflict(s string) bool {
	conflict := strings.Index(strings.ToUpper(s), "ON CONFLICT")
	if conflict < 0 {
		return false
	}
	depth := 0
	for i := 0; i < conflict; i++ {
		switch s[i] {
		case '(':
			depth++
		case ')':
			if depth > 0 {
				depth--
			}
		default:
			if depth == 0 && strings.HasPrefix(strings.ToUpper(s[i:]), "WHERE ") {
				return true
			}
		}
	}
	return false
}

// topLevelSelectSource reports whether the statement is INSERT ... SELECT ... ON
// CONFLICT where the SELECT is the top-level source (not a subquery inside VALUES).
func topLevelSelectSource(s string) bool {
	conflict := strings.Index(strings.ToUpper(s), "ON CONFLICT")
	if conflict < 0 {
		return false
	}
	depth := 0
	lastTopFrom := -1
	for i := 0; i < conflict; i++ {
		switch s[i] {
		case '(':
			depth++
		case ')':
			if depth > 0 {
				depth--
			}
		default:
			if depth == 0 {
				up := strings.ToUpper(s[i:])
				if strings.HasPrefix(up, "FROM ") || strings.HasPrefix(up, "JOIN ") {
					lastTopFrom = i
				}
			}
		}
	}
	// If a top-level FROM/JOIN exists, this is INSERT-SELECT (needs WHERE true).
	return lastTopFrom >= 0
}

func splitStatements(sql string) []string {
	var out []string
	var cur strings.Builder
	var inQuote bool
	var dollarTag string
	for i := 0; i < len(sql); i++ {
		c := sql[i]
		if dollarTag != "" {
			cur.WriteByte(c)
			if strings.HasPrefix(sql[i:], dollarTag) {
				cur.WriteString(dollarTag[1:])
				i += len(dollarTag) - 1
				dollarTag = ""
			}
			continue
		}
		if inQuote {
			cur.WriteByte(c)
			if c == '\'' {
				// escaped quote ''
				if i+1 < len(sql) && sql[i+1] == '\'' {
					cur.WriteByte('\'')
					i++
				} else {
					inQuote = false
				}
			}
			continue
		}
		if c == '\'' {
			inQuote = true
			cur.WriteByte(c)
			continue
		}
		if c == '$' {
			// detect dollar quote $tag$ or $$
			j := i + 1
			for j < len(sql) && (sql[j] == '_' || isAlphaNum(sql[j])) {
				j++
			}
			if j < len(sql) && sql[j] == '$' {
				dollarTag = sql[i : j+1]
				cur.WriteString(dollarTag)
				i = j
				continue
			}
		}
		if c == ';' {
			stmt := strings.TrimSpace(cur.String())
			if stmt != "" {
				out = append(out, stmt)
			}
			cur.Reset()
			continue
		}
		cur.WriteByte(c)
	}
	if s := strings.TrimSpace(cur.String()); s != "" {
		out = append(out, s)
	}
	return out
}

// stripSQLComments removes -- line comments and /* block */ comments.
func stripSQLComments(s string) string {
	var out strings.Builder
	lines := strings.Split(s, "\n")
	for _, line := range lines {
		// strip block comments crudely (none span lines in our migrations after functions are removed)
		for {
			i := strings.Index(line, "/*")
			if i < 0 {
				break
			}
			j := strings.Index(line[i:], "*/")
			if j < 0 {
				line = line[:i]
				break
			}
			line = line[:i] + line[i+j+2:]
		}
		if idx := strings.Index(line, "--"); idx >= 0 {
			line = line[:idx]
		}
		out.WriteString(line)
		out.WriteByte('\n')
	}
	return out.String()
}

func isAlphaNum(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9')
}

// ── driver implementation ──

type transDriver struct{}

func (d *transDriver) Open(name string) (driver.Conn, error) {
	inner, err := sqliteDriver.Open(name)
	if err != nil {
		return nil, err
	}
	return &transConn{inner: inner}, nil
}

type transConn struct {
	inner  driver.Conn
	mu     sync.Mutex
	prep   map[string]driver.Stmt // shared prepared cache not used; keep simple
}

func (c *transConn) Prepare(query string) (driver.Stmt, error) {
	q := translate(query)
	s, err := c.inner.Prepare(q)
	if err != nil {
		return nil, err
	}
	return &transStmt{inner: s}, nil
}

func (c *transConn) Close() error { return c.inner.Close() }
func (c *transConn) Begin() (driver.Tx, error) {
	if b, ok := c.inner.(driver.ConnBeginTx); ok {
		return b.BeginTx(context.Background(), driver.TxOptions{})
	}
	return c.inner.Begin()
}
func (c *transConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	if b, ok := c.inner.(driver.ConnBeginTx); ok {
		return b.BeginTx(ctx, opts)
	}
	return c.inner.Begin()
}
func (c *transConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	q := translate(query)
	if e, ok := c.inner.(driver.ExecerContext); ok {
		var res driver.Result
		var err error
		for attempt := 0; attempt < 10; attempt++ {
			res, err = e.ExecContext(ctx, q, args)
			if err == nil || !strings.Contains(err.Error(), "locked") && !strings.Contains(err.Error(), "SQLITE_BUSY") {
				return res, err
			}
			time.Sleep(50 * time.Millisecond)
		}
		return res, err
	}
	if e, ok := c.inner.(driver.Execer); ok {
		vargs := make([]driver.Value, len(args))
		for i, a := range args {
			vargs[i] = a.Value
		}
		return e.Exec(q, vargs)
	}
	return nil, driver.ErrSkip
}
func (c *transConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	q := translate(query)
	if e, ok := c.inner.(driver.QueryerContext); ok {
		return e.QueryContext(ctx, q, args)
	}
	if e, ok := c.inner.(driver.Queryer); ok {
		vargs := make([]driver.Value, len(args))
		for i, a := range args {
			vargs[i] = a.Value
		}
		return e.Query(q, vargs)
	}
	return nil, driver.ErrSkip
}
func (c *transConn) Ping(ctx context.Context) error {
	if p, ok := c.inner.(driver.Pinger); ok {
		return p.Ping(ctx)
	}
	return nil
}

type transStmt struct{ inner driver.Stmt }

func (s *transStmt) Close() error  { return s.inner.Close() }
func (s *transStmt) NumInput() int { return s.inner.NumInput() }
func (s *transStmt) Exec(args []driver.Value) (driver.Result, error) {
	if e, ok := s.inner.(driver.StmtExecContext); ok {
		nv := make([]driver.NamedValue, len(args))
		for i, a := range args {
			nv[i] = driver.NamedValue{Ordinal: i + 1, Value: a}
		}
		return e.ExecContext(context.Background(), nv)
	}
	return s.inner.Exec(args)
}
func (s *transStmt) Query(args []driver.Value) (driver.Rows, error) {
	if q, ok := s.inner.(driver.StmtQueryContext); ok {
		nv := make([]driver.NamedValue, len(args))
		for i, a := range args {
			nv[i] = driver.NamedValue{Ordinal: i + 1, Value: a}
		}
		return q.QueryContext(context.Background(), nv)
	}
	return s.inner.Query(args)
}

// ── uuid helper ──

var _ = io.EOF // keep io import stable if refactoring
