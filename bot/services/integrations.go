package services

import (
	"encoding/json"
	"fmt"

	"orangecheesepizza/bot/database"
)

// IntegrationInbox records one external-channel payload (migration 056).
// (channel, external_id) is unique, so webhook replays are idempotent.
type IntegrationInbox struct {
	ID         int64           `json:"id"`
	Channel    string          `json:"channel"`
	ExternalID string          `json:"external_id"`
	Payload    json.RawMessage `json:"payload,omitempty"`
	Status     string          `json:"status"`
	Attempts   int             `json:"attempts"`
	LastError  string          `json:"last_error,omitempty"`
}

// RecordInbox stores a channel payload once. Returns duplicate=true when the
// (channel, external_id) pair was already recorded.
func RecordInbox(channel, externalID string, payload []byte) (bool, error) {
	// Single atomic insert: concurrent replays dedupe on the unique index
	// instead of racing a SELECT-then-INSERT.
	res, err := database.DB.Exec(`
		INSERT INTO integration_inbox (channel, external_id, payload) VALUES ($1, $2, $3)
		ON CONFLICT (channel, external_id) DO NOTHING`, channel, externalID, payload)
	if err != nil {
		return false, fmt.Errorf("record inbox: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return true, nil
	}
	return false, nil
}

// ListInbox returns recent inbox rows for a channel/status (admin diagnostics).
func ListInbox(channel, status string, limit int) ([]IntegrationInbox, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	q := `SELECT id, channel, external_id, COALESCE(payload::text,''), status, attempts, COALESCE(last_error,'')
		FROM integration_inbox WHERE channel = $1`
	args := []any{channel}
	if status != "" {
		q += ` AND status = $2`
		args = append(args, status)
	}
	q += ` ORDER BY id DESC LIMIT $` + fmt.Sprint(len(args)+1)
	args = append(args, limit)
	rows, err := database.DB.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []IntegrationInbox{}
	for rows.Next() {
		var r IntegrationInbox
		var payload string
		if err := rows.Scan(&r.ID, &r.Channel, &r.ExternalID, &payload, &r.Status, &r.Attempts, &r.LastError); err != nil {
			return nil, err
		}
		if payload != "" {
			r.Payload = json.RawMessage(payload)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// MarkInbox marks a row processed/dead after downstream handling.
func MarkInbox(id int64, status, lastError string) error {
	_, err := database.DB.Exec(`
		UPDATE integration_inbox SET status = $2, attempts = attempts + 1, last_error = $3, processed_at = NOW()
		WHERE id = $1`, id, status, lastError)
	return err
}
