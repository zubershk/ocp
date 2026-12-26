package services

import (
	"database/sql"

	"orangecheesepizza/bot/database"
)

// GetFeatureFlag returns a tenant flag, or def when unset.
func GetFeatureFlag(restaurantID int, key string, def bool) bool {
	var enabled bool
	err := database.DB.QueryRow(`SELECT enabled FROM restaurant_feature_flags WHERE restaurant_id = $1 AND flag_key = $2`, restaurantID, key).Scan(&enabled)
	if err == sql.ErrNoRows {
		return def
	}
	if err != nil {
		return def
	}
	return enabled
}

// SetFeatureFlag upserts a tenant flag.
func SetFeatureFlag(restaurantID int, key string, enabled bool) error {
	res, err := database.DB.Exec(`UPDATE restaurant_feature_flags SET enabled = $3, updated_at = NOW() WHERE restaurant_id = $1 AND flag_key = $2`, restaurantID, key, enabled)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n > 0 {
		return nil
	}
	_, err = database.DB.Exec(`INSERT INTO restaurant_feature_flags (restaurant_id, flag_key, enabled) VALUES ($1, $2, $3)`, restaurantID, key, enabled)
	return err
}

// ListFeatureFlags returns all flags for a restaurant.
func ListFeatureFlags(restaurantID int) (map[string]bool, error) {
	rows, err := database.DB.Query(`SELECT flag_key, enabled FROM restaurant_feature_flags WHERE restaurant_id = $1`, restaurantID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var k string
		var v bool
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		out[k] = v
	}
	return out, rows.Err()
}

// OfflineSyncEnabled is the Phase 2 rollout gate (default on — restaurants
// can opt out via the restaurant_feature_flags table).
func OfflineSyncEnabled(restaurantID int) bool {
	return GetFeatureFlag(restaurantID, "offline_sync", true)
}
