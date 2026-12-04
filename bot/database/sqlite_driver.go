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
		id, err := randomUUID()
		if err != nil {
			return nil, err
		}
		return id, nil
	})
	// Postgres regexp_replace takes 3 args (source, pattern, replacement) or 4
	// (+ flags). Register variadic (narg -1) so both forms are accepted.
	_ = sqliteDriver.RegisterScalarFunction("REGEXP_REPLACE", -1, func(ctx *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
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
	// Postgres ~* (case-insensitive regex match).
	_ = sqliteDriver.RegisterScalarFunction("ocp_iregex", 2, func(ctx *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
		if len(args) < 2 {
			return false, nil
		}
		re, err := regexp.Compile("(?i)" + fmt.Sprintf("%v", args[1]))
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
	reMsgKeyConflict = regexp.MustCompile(`(?i)ON CONFLICT\s*\([^)]*message_key[^)]*\)\s*DO`)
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
	reSequence     = regexp.MustCompile(`(?is)CREATE\s+SEQUENCE\s+(IF NOT EXISTS\s+)?(\w+)(\s+START\s+(\d+))?\s*;?`)
	reNextVal      = regexp.MustCompile(`(?is)SELECT\s+nextval\s*\(\s*'(\w+)'\s*\)`)
	// Postgres date arithmetic -> SQLite datetime() modifiers.
	reInterval     = regexp.MustCompile(`(?i)(CURRENT_DATE|CURRENT_TIMESTAMP|NOW\(\))\s*-\s*INTERVAL\s+'(\d+)\s+(day|days|hour|hours|minute|minutes|month|months|week|weeks)'`)
	reIntervalAdd  = regexp.MustCompile(`(?i)(\$\d+|CURRENT_DATE|CURRENT_TIMESTAMP|NOW\(\))\s*\+\s*INTERVAL\s+'(\d+)\s+(day|days|hour|hours|minute|minutes|month|months|week|weeks)'`)
	// X - INTERVAL '1 month' * $N -> datetime(X, '-' || CAST($N AS TEXT) || ' month')
	reIntervalMult = regexp.MustCompile(`(?i)([\w.()',\s]+?)\s*-\s*INTERVAL\s+'1\s+month'\s*\*\s*\$(\d+)`)
	reExtractEpoch = regexp.MustCompile(`(?i)EXTRACT\s*\(\s*EPOCH\s+FROM\s*\(([^)]*(?:\([^)]*\)[^)]*)*)\)\s*\)`)
	reExtractHour  = regexp.MustCompile(`(?i)EXTRACT\s*\(\s*HOUR\s+FROM\s+(\w+)\s*\)`)
	reDateTrunc    = regexp.MustCompile(`(?i)date_trunc\s*\(\s*'(day|month|year)'\s*,\s*([a-zA-Z_][\w.]*)\s*\)`)
	reToChar       = regexp.MustCompile(`(?i)to_char\s*\(\s*([^,]+?)(?:::date)?\s*,\s*'YYYY-MM-DD'\s*\)`)
	reToCharMonth  = regexp.MustCompile(`(?i)to_char\s*\(\s*([^,]+?)(?:::date)?\s*,\s*'YYYY-MM'\s*\)`)
	reGenSeries    = regexp.MustCompile(`(?is)generate_series\s*\(\s*(\$\d+)(?:::date)?\s*,\s*(\$\d+)(?:::date)?\s*,\s*'1 day'\s*\)`)
	reCastedDate   = regexp.MustCompile(`(?i)([\w.]+|\$\d+)\s*::date`)
	reUpdateAlias  = regexp.MustCompile(`(?is)\bUPDATE\s+(\w+)\s+([a-z][a-z0-9]*)\s+SET\b`)
	reCreateFunc   = regexp.MustCompile(`(?is)CREATE\s+(OR REPLACE\s+)?FUNCTION.*?LANGUAGE\s+plpgsql\s*;`)
	reCreateTrigger = regexp.MustCompile(`(?is)CREATE\s+TRIGGER\s+\w+.*?;\s*$`)
	reExcluded     = regexp.MustCompile(`(?i)\bEXCLUDED\.`)
	// Postgres row-lock clauses (no-op on SQLite).
	reRowLock      = regexp.MustCompile(`(?i)\s+FOR\s+(UPDATE|NO\s+KEY\s+UPDATE|SHARE|KEY\s+SHARE)\b(?:\s+OF\s+[\w\s,.]+?)?(?:\s+(?:NOWAIT|SKIP\s+LOCKED))?`)
)

// translate converts a PostgreSQL statement into SQLite-compatible SQL.
func translate(sql string) string {
	// $1 placeholders already work in modernc sqlite.
	s := sql

	// Postgres row locking is a no-op on SQLite: the engine serializes writers.
	// Strip FOR UPDATE / FOR NO KEY UPDATE / FOR SHARE (+ OF ..., NOWAIT,
	// SKIP LOCKED). SQLite has no such clauses and would reject the syntax.
	s = reRowLock.ReplaceAllString(s, "")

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
		decoded := decodeEString(inner)
		// Re-escape single quotes for SQLite string literal form.
		escaped := strings.ReplaceAll(decoded, "'", "''")
		return "'" + escaped + "'"
	})

	// Keep ON CONFLICT targets: SQLite supports "ON CONFLICT(cols) DO UPDATE".
	// Exception: message_key keeps a global UNIQUE constraint (Postgres drops it
	// in a later migration, but migration 015's upsert needs it). A targeted
	// ON CONFLICT(message_key[, restaurant_id]) has no matching index in that
	// early state, so drop ONLY that target to handle any unique violation.
	if reMsgKeyConflict.MatchString(s) {
		s = reMsgKeyConflict.ReplaceAllString(s, "ON CONFLICT DO")
	}

	// INSERT ... SELECT ... ON CONFLICT needs WHERE true in SQLite.
	if topLevelSelectSource(s) && !hasTopLevelWhereBeforeConflict(s) {
		s = reInsertSelectOnConflict.ReplaceAllString(s, "$1 WHERE true $2")
	}

	// DELETE FROM t a USING t b WHERE cond -> DELETE FROM t WHERE id IN (SELECT a.id FROM t a, t b WHERE cond).
	if m := reDeleteUsing.FindStringSubmatch(s); m != nil {
		s = "DELETE FROM " + m[1] + " WHERE id IN (SELECT " + m[2] + ".id FROM " + m[1] + " " + m[2] + ", " + m[3] + " " + m[4] + " WHERE " + m[5] + ")"
	}

	// Postgres regex operator ~ -> ocp_regex(value, pattern); ~* -> case-insensitive.
	s = reRegexOp.ReplaceAllStringFunc(s, func(m string) string {
		g := reRegexOp.FindStringSubmatch(m)
		fn := "ocp_regex"
		if strings.Contains(g[0], "~*") {
			fn = "ocp_iregex"
		}
		return fn + "(" + g[1] + ", " + g[2] + ")"
	})
	// Postgres allows multiple "ADD COLUMN" clauses in one ALTER TABLE;
	// SQLite needs one statement each.
	if m := reMultiAddCol.FindStringSubmatch(s); m != nil && strings.Count(m[2], "ADD COLUMN") > 1 {
		adds := splitTopLevel(m[2], ',')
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

	// Keep the inline UNIQUE(message_key): migration 015's ON CONFLICT(message_key)
	// upsert needs it. Migration 022's composite unique is still added as an
	// index; reMsgKeyConflict above drops the conflict target where needed.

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

	// Sequences: emulate with a counter table. CREATE SEQUENCE -> create table +
	// seed row; SELECT nextval('name') -> atomic increment with RETURNING.
	s = reSequence.ReplaceAllStringFunc(s, func(m string) string {
		g := reSequence.FindStringSubmatch(m)
		start := 1
		if g[4] != "" {
			if n, err := strconv.Atoi(g[4]); err == nil {
				start = n
			}
		}
		return "CREATE TABLE IF NOT EXISTS ocp_sequences (name TEXT PRIMARY KEY, value INTEGER NOT NULL);" +
			"INSERT OR IGNORE INTO ocp_sequences (name, value) VALUES ('" + g[2] + "', " + strconv.Itoa(start-1) + ");"
	})
	s = reNextVal.ReplaceAllString(s, "UPDATE ocp_sequences SET value = value + 1 WHERE name = '$1' RETURNING value")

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
	// Keep a TIMESTAMP-declared type: modernc.org/sqlite only converts TEXT
	// values to time.Time for columns declared DATE/DATETIME/TIMESTAMP. Using
	// TEXT here made every created_at/updated_at scan into *time.Time fail
	// (e.g. GET /api/menu returned 500 once tenants actually had data).
	s = reTimestamptz.ReplaceAllString(s, "TIMESTAMP")
	s = reTimestamp.ReplaceAllString(s, "TIMESTAMP")
	s = reDecimal.ReplaceAllString(s, "NUMERIC")
	s = reNumeric.ReplaceAllString(s, "NUMERIC")
	s = reBoolean.ReplaceAllString(s, "INTEGER")

	// generate_series -> recursive CTE. Run BEFORE ::date handling so its
	// optional (?:::date)? captures still match.
	s = reGenSeries.ReplaceAllString(s, "(WITH RECURSIVE d(x) AS (SELECT $1 UNION ALL SELECT date(x,'+1 day') FROM d WHERE x < $2) SELECT x AS d FROM d)")

	// Postgres ::date -> SQLite date(col). Must run BEFORE the generic
	// ::cast stripping below, otherwise reCast removes ::date first and the
	// column compares as a raw timestamp string (silently wrong results).
	s = reCastedDate.ReplaceAllString(s, "date($1)")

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

	// Postgres date arithmetic -> SQLite datetime() modifiers.
	unitMap := map[string]string{
		"day": "day", "days": "day", "hour": "hour", "hours": "hour",
		"minute": "minute", "minutes": "minute", "month": "month", "months": "month",
		"week": "day", "weeks": "day",
	}
	// X - INTERVAL '1 month' * $N -> datetime(X, '-N month'). Run FIRST so
	// reInterval can't partially match `X - INTERVAL '1 month'`. Preserve the
	// bound parameter; SQLite string concatenation is ||, not arithmetic +.
	s = reIntervalMult.ReplaceAllStringFunc(s, func(m string) string {
		g := reIntervalMult.FindStringSubmatch(m)
		return "datetime(" + strings.TrimSpace(g[1]) + ", '-' || CAST($" + g[2] + " AS TEXT) || ' month')"
	})
	s = reInterval.ReplaceAllStringFunc(s, func(m string) string {
		g := reInterval.FindStringSubmatch(m)
		unit := g[3]
		if unit == "week" || unit == "weeks" {
			g[2] = strconv.Itoa(atOI(g[2]) * 7)
			unit = "day"
		}
		expr := g[1]
		if expr == "CURRENT_TIMESTAMP" || expr == "NOW()" {
			expr = "datetime('now')"
		}
		return "datetime(" + expr + ",'-" + g[2] + " " + unitMap[unit] + "')"
	})
	s = reIntervalAdd.ReplaceAllStringFunc(s, func(m string) string {
		g := reIntervalAdd.FindStringSubmatch(m)
		unit := g[3]
		if unit == "week" || unit == "weeks" {
			g[2] = strconv.Itoa(atOI(g[2]) * 7)
			unit = "day"
		}
		expr := g[1]
		if expr == "CURRENT_DATE" || expr == "CURRENT_TIMESTAMP" || expr == "NOW()" {
			expr = "datetime('now')"
		}
		return "datetime(" + expr + ",'+" + g[2] + " " + unitMap[unit] + "')"
	})
	// EXTRACT(EPOCH FROM x) -> unix seconds. A subtraction (a - b) must compute
	// a duration, not subtract numeric prefixes of two timestamp strings.
	s = reExtractEpoch.ReplaceAllStringFunc(s, func(m string) string {
		inner := strings.TrimSpace(reExtractEpoch.FindStringSubmatch(m)[1])
		if a, b, ok := splitEpochSubtraction(inner); ok {
			return "(CAST(strftime('%s'," + epochArg(a) + ") AS INTEGER) - CAST(strftime('%s'," + epochArg(b) + ") AS INTEGER))"
		}
		return "CAST(strftime('%s'," + inner + ") AS INTEGER)"
	})
	s = reExtractHour.ReplaceAllString(s, "CAST(strftime('%H', $1) AS INTEGER)")
	s = reDateTrunc.ReplaceAllStringFunc(s, func(m string) string {
		g := reDateTrunc.FindStringSubmatch(m)
		fmtStr := "%Y-%m-%d"
		if strings.EqualFold(g[1], "month") {
			fmtStr = "%Y-%m-01"
		} else if strings.EqualFold(g[1], "year") {
			fmtStr = "%Y-01-01"
		}
		return "date(strftime('" + fmtStr + "', " + g[2] + "))"
	})
	s = reToChar.ReplaceAllString(s, "strftime('%Y-%m-%d', $1)")
	s = reToCharMonth.ReplaceAllString(s, "strftime('%Y-%m', $1)")
	// reCastedDate + reGenSeries already applied before reCast above.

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

// stripSQLComments removes -- line comments and /* block */ comments while
// leaving comment markers inside single-quoted string literals untouched.
func stripSQLComments(s string) string {
	var out strings.Builder
	inQuote := false
	inLine := false
	inBlock := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if inLine {
			if c == '\n' {
				inLine = false
				out.WriteByte(c)
			}
			continue
		}
		if inBlock {
			if c == '*' && i+1 < len(s) && s[i+1] == '/' {
				inBlock = false
				i++
			}
			continue
		}
		if inQuote {
			out.WriteByte(c)
			if c == '\'' {
				// escaped quote ''
				if i+1 < len(s) && s[i+1] == '\'' {
					out.WriteByte('\'')
					i++
				} else {
					inQuote = false
				}
			}
			continue
		}
		if c == '\'' {
			inQuote = true
			out.WriteByte(c)
			continue
		}
		if c == '-' && i+1 < len(s) && s[i+1] == '-' {
			inLine = true
			i++
			continue
		}
		if c == '/' && i+1 < len(s) && s[i+1] == '*' {
			inBlock = true
			i++
			continue
		}
		out.WriteByte(c)
	}
	return out.String()
}

func isAlphaNum(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9')
}

// decodeEString decodes Postgres E'...' backslash escapes. Supports \n \r \t
// \b \f \v \a \\ \' \" \uXXXX \UXXXXXXXX \xHH octal, and unknown escapes.
func decodeEString(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c != '\\' || i+1 >= len(s) {
			b.WriteByte(c)
			continue
		}
		n := s[i+1]
		i++
		switch n {
		case 'n':
			b.WriteByte('\n')
		case 'r':
			b.WriteByte('\r')
		case 't':
			b.WriteByte('\t')
		case 'b':
			b.WriteByte(0x08)
		case 'f':
			b.WriteByte(0x0c)
		case 'v':
			b.WriteByte(0x0b)
		case 'a':
			b.WriteByte(0x07)
		case '\\':
			b.WriteByte('\\')
		case '\'':
			b.WriteByte('\'')
		case '"':
			b.WriteByte('"')
		case 'u':
			if v, adv, ok := readHex(s, i+1, 4); ok {
				b.WriteString(string(rune(v)))
				i += adv
			} else {
				b.WriteByte(n)
			}
		case 'U':
			if v, adv, ok := readHex(s, i+1, 8); ok {
				b.WriteString(string(rune(v)))
				i += adv
			} else {
				b.WriteByte(n)
			}
		case 'x':
			if v, adv, ok := readHex(s, i+1, 2); ok {
				b.WriteByte(byte(v))
				i += adv
			} else {
				b.WriteByte(n)
			}
		default:
			if n >= '0' && n <= '7' {
				v := int(n - '0')
				count := 1
				for count < 3 && i+1 < len(s) && s[i+1] >= '0' && s[i+1] <= '7' {
					v = v*8 + int(s[i+1]-'0')
					i++
					count++
				}
				b.WriteByte(byte(v))
			} else {
				b.WriteByte(n)
			}
		}
	}
	return b.String()
}

func readHex(s string, start, n int) (val int, adv int, ok bool) {
	if start+n > len(s) {
		return 0, 0, false
	}
	v, err := strconv.ParseUint(s[start:start+n], 16, 32)
	if err != nil {
		return 0, 0, false
	}
	return int(v), n, true
}

// epochArg maps a SQL expression to a SQLite time value for strftime('%s',...).
func epochArg(expr string) string {
	e := strings.TrimSpace(expr)
	if strings.EqualFold(e, "NOW()") || strings.EqualFold(e, "CURRENT_TIMESTAMP") {
		return "'now'"
	}
	return e
}

// splitEpochSubtraction splits "a - b" at top level (not inside parens).
func splitEpochSubtraction(s string) (a, b string, ok bool) {
	depth := 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '(':
			depth++
		case ')':
			if depth > 0 {
				depth--
			}
		case '-':
			if depth == 0 {
				left := strings.TrimSpace(s[:i])
				right := strings.TrimSpace(s[i+1:])
				if left != "" && right != "" {
					return left, right, true
				}
			}
		}
	}
	return "", "", false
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
