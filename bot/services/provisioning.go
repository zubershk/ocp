package services

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"strings"

	"orangecheesepizza/bot/database"
)

var slugRe = regexp.MustCompile(`^[a-z0-9-]{2,60}$`)

func ValidateSlug(slug string) error {
	slug = strings.ToLower(strings.TrimSpace(slug))
	if !slugRe.MatchString(slug) {
		return fmt.Errorf("invalid slug: 2-60 chars, lowercase alphanum + hyphen")
	}
	return nil
}

var ErrSlugTaken = fmt.Errorf("slug already taken")

// ProvisionRestaurant creates org->restaurant->outlet->owner+domains atomically.
// Strict: slug/user/domain conflicts return 409 without mutating existing tenant.
func ProvisionRestaurant(orgName, restName, slug, ownerName, ownerKeyHash string) (orgID, restID, outletID, userID int, err error) {
	slug = strings.ToLower(strings.TrimSpace(slug))
	if err := ValidateSlug(slug); err != nil {
		return 0, 0, 0, 0, err
	}
	tx, err := database.DB.Begin()
	if err != nil {
		return 0, 0, 0, 0, err
	}
	defer func() {
		if err != nil {
			_ = tx.Rollback()
		}
	}()
	// advisory lock keyed to slug to serialize concurrent same-slug signups
	// (not available in embedded SQLite desktop mode — single instance there).
	if os.Getenv("DESKTOP_MODE") != "true" && os.Getenv("DESKTOP_MODE") != "1" {
		_, _ = tx.Exec(`SELECT pg_advisory_xact_lock(hashtext($1))`, slug)
	}
	// org — fail closed on slug taken, never update existing
	err = tx.QueryRow(`INSERT INTO organizations (name, slug) VALUES ($1,$2) ON CONFLICT (slug) DO NOTHING RETURNING id`, orgName, slug).Scan(&orgID)
	if err == sql.ErrNoRows {
		return 0, 0, 0, 0, ErrSlugTaken
	}
	if err != nil {
		return 0, 0, 0, 0, fmt.Errorf("org: %w", err)
	}
	// restaurant
	err = tx.QueryRow(`INSERT INTO restaurants (organization_id, name, slug, currency, timezone)
	 VALUES ($1,$2,$3,'INR','Asia/Kolkata') ON CONFLICT (organization_id, slug) DO NOTHING RETURNING id`, orgID, restName, slug).Scan(&restID)
	if err == sql.ErrNoRows {
		return 0, 0, 0, 0, ErrSlugTaken
	}
	if err != nil {
		return 0, 0, 0, 0, fmt.Errorf("restaurant: %w", err)
	}
	// outlet
	err = tx.QueryRow(`INSERT INTO outlets (restaurant_id, name, slug, active, sort_order)
	 VALUES ($1,'Main Outlet','main',true,0) ON CONFLICT (restaurant_id, slug) DO NOTHING RETURNING id`, restID).Scan(&outletID)
	if err == sql.ErrNoRows {
		// outlet already exists for this restaurant — fetch it (idempotent retry)
		refetchErr := tx.QueryRow(`SELECT id FROM outlets WHERE restaurant_id=$1 AND slug='main'`, restID).Scan(&outletID)
		if outletID == 0 {
			if refetchErr != nil {
				return 0, 0, 0, 0, fmt.Errorf("outlet refetch: %w", refetchErr)
			}
			return 0, 0, 0, 0, fmt.Errorf("outlet: %w", err)
		}
	} else if err != nil {
		return 0, 0, 0, 0, fmt.Errorf("outlet: %w", err)
	}
	// ensure roles for org. These seeds are REQUIRED for a usable tenant;
	// fail the whole transaction if any of them fails so we never return a
	// half-provisioned restaurant.
	if _, err = tx.Exec(`INSERT INTO roles (organization_id, name, is_system, description) VALUES
	 ($1,'owner',true,'Full access'),($1,'manager',true,''),($1,'cashier',true,''),($1,'kitchen',true,''),($1,'viewer',true,'')
	 ON CONFLICT (organization_id, name) DO NOTHING`, orgID); err != nil {
		return 0, 0, 0, 0, fmt.Errorf("roles seed: %w", err)
	}
	// ensure pos.* permissions exist and seed per-org grants (mirrors 026 for new tenants)
	if _, err = tx.Exec(`INSERT INTO permissions (key, description) VALUES
	 ('pos.read','View POS menu, orders, tables, discounts, prices'),
	 ('pos.create_order','Create POS draft orders'),
	 ('pos.update_order','Update, hold, resume, complete, cancel POS orders'),
	 ('pos.apply_discount','Apply or remove POS discounts'),
	 ('pos.take_payment','Record POS payments'),
	 ('pos.refund','Record POS refunds'),
	 ('pos.manage_tables','Assign and manage POS tables')
	 ON CONFLICT (key) DO NOTHING`); err != nil {
		return 0, 0, 0, 0, fmt.Errorf("permissions seed: %w", err)
	}
	if _, err = tx.Exec(`INSERT INTO role_permissions (role_id, permission_id)
	 SELECT r.id, p.id FROM roles r JOIN permissions p ON p.key LIKE 'pos.%' WHERE r.organization_id=$1 AND r.is_system AND r.name IN ('owner','manager') ON CONFLICT DO NOTHING`, orgID); err != nil {
		return 0, 0, 0, 0, fmt.Errorf("owner grants: %w", err)
	}
	if _, err = tx.Exec(`INSERT INTO role_permissions (role_id, permission_id)
	 SELECT r.id, p.id FROM roles r JOIN permissions p ON p.key IN ('pos.read','pos.create_order','pos.update_order','pos.take_payment') WHERE r.organization_id=$1 AND r.is_system AND r.name='cashier' ON CONFLICT DO NOTHING`, orgID); err != nil {
		return 0, 0, 0, 0, fmt.Errorf("cashier grants: %w", err)
	}
	if _, err = tx.Exec(`INSERT INTO role_permissions (role_id, permission_id)
	 SELECT r.id, p.id FROM roles r JOIN permissions p ON p.key IN ('pos.read') WHERE r.organization_id=$1 AND r.is_system AND r.name IN ('kitchen','viewer') ON CONFLICT DO NOTHING`, orgID); err != nil {
		return 0, 0, 0, 0, fmt.Errorf("viewer grants: %w", err)
	}
	// owner user if provided — never reassign existing key to another org
	if ownerKeyHash != "" {
		err = tx.QueryRow(`INSERT INTO users (organization_id, name, key_hash, role, active) VALUES ($1,$2,$3,'owner',true)
		 ON CONFLICT (key_hash) DO NOTHING RETURNING id`, orgID, ownerName, ownerKeyHash).Scan(&userID)
		if err == sql.ErrNoRows {
			var existingOrg int
			_ = tx.QueryRow(`SELECT organization_id FROM users WHERE key_hash=$1`, ownerKeyHash).Scan(&existingOrg)
			if existingOrg != 0 && existingOrg != orgID {
				return 0, 0, 0, 0, fmt.Errorf("owner identity conflict: %w", ErrSlugTaken)
			}
			_ = tx.QueryRow(`SELECT id FROM users WHERE key_hash=$1`, ownerKeyHash).Scan(&userID)
		} else if err != nil {
			return 0, 0, 0, 0, fmt.Errorf("user: %w", err)
		}
		if userID != 0 {
			_, _ = tx.Exec(`INSERT INTO user_outlets (user_id, outlet_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, userID, outletID)
		}
	}
	// domain — fail closed if taken by other restaurant
	var domainID int
	err = tx.QueryRow(`INSERT INTO domains (restaurant_id, domain, is_primary, verified_at) VALUES ($1,$2,true,NOW()) ON CONFLICT (domain) DO NOTHING RETURNING id`, restID, slug+".ocp.app").Scan(&domainID)
	if err == sql.ErrNoRows {
		var existingRest int
		_ = tx.QueryRow(`SELECT restaurant_id FROM domains WHERE domain=$1`, slug+".ocp.app").Scan(&existingRest)
		if existingRest != 0 && existingRest != restID {
			return 0, 0, 0, 0, ErrSlugTaken
		}
	} else if err != nil {
		return 0, 0, 0, 0, fmt.Errorf("domain: %w", err)
	}
	// bot_config seed: copy from bootstrap if exists else default
	var bootRest int
	_ = tx.QueryRow(`SELECT id FROM restaurants WHERE slug='ocp' LIMIT 1`).Scan(&bootRest)
	if bootRest != 0 && bootRest != restID {
		_, _ = tx.Exec(`INSERT INTO site_settings (key, value, restaurant_id)
		 SELECT key, value, $2 FROM site_settings WHERE restaurant_id=$1
		 ON CONFLICT (key, restaurant_id) DO NOTHING`, bootRest, restID)
		_, _ = tx.Exec(`INSERT INTO bot_messages (message_key, category, description, message_text, variables, restaurant_id, active)
		 SELECT message_key, category, description, message_text, variables, $2, active FROM bot_messages WHERE restaurant_id=$1
		 ON CONFLICT (message_key, restaurant_id) DO NOTHING`, bootRest, restID)
	} else if bootRest == 0 {
		_, _ = tx.Exec(`INSERT INTO site_settings (key, value, restaurant_id) VALUES ('bot_config', '{}'::jsonb, $1) ON CONFLICT (key, restaurant_id) DO NOTHING`, restID)
	}
	// pos_config seed per-restaurant
	_, _ = tx.Exec(`INSERT INTO site_settings (key, value, restaurant_id)
	 SELECT 'pos_config', value, $2 FROM site_settings WHERE key='pos_config' AND restaurant_id=$1
	 ON CONFLICT (key, restaurant_id) DO NOTHING`, bootRest, restID)
// Fallback default if boot has no pos_config (fresh DB or old).
	// No currency mirror is seeded: the symbol is derived on every load
	// from the restaurant's authoritative currency.
	fallbackPOS := `{
    "order_types": [
      {"key":"dine_in","label":"Dine In","short":"Dine In","icon":"utensils","active":true,"requires_table":true},
      {"key":"delivery","label":"Delivery","short":"Delivery","icon":"bike","active":true,"requires_address":true},
      {"key":"takeaway","label":"Take Away","short":"Take Away","icon":"bag","active":true}
    ],
    "size_meta": {"regular":{"label":"Regular","inches":"7 Inches"},"medium":{"label":"Medium","inches":"10 Inches"},"large":{"label":"Large","inches":"13 Inches"}},
    "bill_rows": [{"key":"subtotal","label":"Sub Total","visible":true},{"key":"discount","label":"Discount","visible":true},{"key":"container","label":"Container Charge","visible":true,"editable":true},{"key":"tax","label":"Tax","visible":true},{"key":"customer_paid","label":"Customer Paid","visible":true},{"key":"return_to_customer","label":"Return to Customer","visible":true},{"key":"tip","label":"Tip","visible":true,"editable":true}],
    "charges": {"container_default":0,"tip_enabled":true,"round_mode":"nearest","tax_source":"restaurant.tax_percent"},
    "customer_fields": {"phone":{"visible":true,"required":true,"for":["delivery","takeaway"]},"name":{"visible":true,"required":false,"for":["dine_in","delivery","takeaway"]},"address":{"visible":true,"required":false,"for":["delivery"]},"locality":{"visible":true,"required":false,"for":["delivery"]}},
    "features": {"bogo":false,"split_bill":false,"complimentary":true,"advance_order":true,"kot":true,"hold":true},
    "ui": {"header_title":"OCP POS","pos_accent":"#b91c1c"},
    "version": 1
}`
	_, _ = tx.Exec(`INSERT INTO site_settings (key, value, restaurant_id) VALUES ('pos_config', $1::jsonb, $2) ON CONFLICT (key, restaurant_id) DO NOTHING`, fallbackPOS, restID)
	_, _ = tx.Exec(`INSERT INTO onboarding_progress (restaurant_id, current_step) VALUES ($1,'business_info') ON CONFLICT (restaurant_id) DO NOTHING`, restID)

	if err = tx.Commit(); err != nil {
		return 0, 0, 0, 0, err
	}
	// New tenant/outlet/domain — make it resolvable immediately across
	// all replicas once their short tenant cache TTL expires.
	InvalidateTenantCache()
	return orgID, restID, outletID, userID, nil
}

// GetRestaurantBySlug returns restaurant id by slug, used by resolver fallback.
func GetRestaurantBySlug(slug string) (int, error) {
	var id int
	err := database.DB.QueryRow(`SELECT id FROM restaurants WHERE lower(slug)=lower($1) LIMIT 1`, strings.ToLower(slug)).Scan(&id)
	if err == sql.ErrNoRows {
		return 0, ErrTenantNotFound
	}
	return id, err
}

func GetOnboarding(restaurantID int) map[string]interface{} {
	var step string
	var completedRaw interface{}
	var data []byte
	var complete bool
	err := database.DB.QueryRow(`SELECT current_step, completed_steps, data, is_complete FROM onboarding_progress WHERE restaurant_id=$1`, restaurantID).Scan(&step, &completedRaw, &data, &complete)
	if err != nil {
		return map[string]interface{}{"current_step": "business_info", "completed_steps": []string{}, "is_complete": false}
	}
	return map[string]interface{}{"current_step": step, "completed_steps": parseCompletedSteps(completedRaw), "data": string(data), "is_complete": complete}
}

// parseCompletedSteps handles three representations:
//   - Postgres text[] scanned into []string by lib/pq
//   - Postgres text[] scanned into []byte as an array literal {"a","b"} (#9)
//   - embedded SQLite storing a JSON string ["a","b"]
func parseCompletedSteps(raw interface{}) []string {
	parse := func(b []byte) []string {
		trimmed := strings.TrimSpace(string(b))
		if strings.HasPrefix(trimmed, "[") {
			var out []string
			if json.Unmarshal([]byte(trimmed), &out) == nil {
				return out
			}
		} else if strings.HasPrefix(trimmed, "{") {
			return parsePGArray(trimmed)
		}
		return []string{}
	}
	switch v := raw.(type) {
	case []string:
		return v
	case string:
		return parse([]byte(v))
	case []byte:
		return parse(v)
	}
	return []string{}
}

// parsePGArray parses a PostgreSQL text[] literal like {"a","b","c\"d"}.
func parsePGArray(s string) []string {
	s = strings.TrimSpace(s)
	if !strings.HasPrefix(s, "{") || !strings.HasSuffix(s, "}") {
		return []string{}
	}
	inner := s[1 : len(s)-1]
	if inner == "" {
		return []string{}
	}
	var out []string
	var cur strings.Builder
	inQuotes := false
	escaped := false
	for _, r := range inner {
		if escaped {
			cur.WriteRune(r)
			escaped = false
			continue
		}
		if r == '\\' {
			escaped = true
			continue
		}
		if r == '"' {
			inQuotes = !inQuotes
			continue
		}
		if r == ',' && !inQuotes {
			out = append(out, cur.String())
			cur.Reset()
			continue
		}
		cur.WriteRune(r)
	}
	out = append(out, cur.String())
	return out
}

func SaveOnboarding(restaurantID int, payload map[string]interface{}) error {
	step, _ := payload["current_step"].(string)
	if step == "" {
		step = "business_info"
	}
	complete := false
	if v, ok := payload["is_complete"].(bool); ok {
		complete = v
	}
	// preserve completed_steps if provided
	completedSteps := []string{}
	if v, ok := payload["completed_steps"].([]string); ok {
		completedSteps = v
	} else if v, ok := payload["completed_steps"].([]interface{}); ok {
		for _, s := range v {
			if str, ok := s.(string); ok {
				completedSteps = append(completedSteps, str)
			}
		}
	}
	dataRaw, _ := json.Marshal(payload["data"])
	if len(dataRaw) == 0 || string(dataRaw) == "null" {
		// fallback to whole payload
		dataRaw, _ = json.Marshal(payload)
		if len(dataRaw) == 0 {
			dataRaw = []byte("{}")
		}
	}
	// completed_steps is TEXT[] on Postgres but has no native slice binding on
	// embedded SQLite. Postgres parses a text parameter as an array literal;
	// SQLite stores a JSON string that parseCompletedSteps reads back.
	var stepsArg interface{}
	if database.UseSQLite() {
		b, _ := json.Marshal(completedSteps)
		stepsArg = string(b)
	} else {
		parts := make([]string, len(completedSteps))
		for i, s := range completedSteps {
			// Escape backslash first, then quote (#20).
			esc := strings.ReplaceAll(s, `\`, `\\`)
			esc = strings.ReplaceAll(esc, `"`, `\"`)
			parts[i] = `"` + esc + `"`
		}
		stepsArg = "{" + strings.Join(parts, ",") + "}"
	}
	_, err := database.DB.Exec(`INSERT INTO onboarding_progress (restaurant_id, current_step, completed_steps, data, is_complete)
	 VALUES ($1,$2,$3,$4::jsonb,$5) ON CONFLICT (restaurant_id) DO UPDATE SET current_step=EXCLUDED.current_step, completed_steps=EXCLUDED.completed_steps, data=EXCLUDED.data, is_complete=EXCLUDED.is_complete, updated_at=NOW()`,
		restaurantID, step, stepsArg, string(dataRaw), complete)
	if err != nil {
		return err
	}
	if complete {
		_, _ = database.DB.Exec(`UPDATE restaurants SET onboarding_complete=true WHERE id=$1`, restaurantID)
	}
	return nil
}
