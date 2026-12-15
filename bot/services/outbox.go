package services

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"time"

	"orangecheesepizza/bot/database"
)

// DomainEvent is one row of the transactional outbox (migration 055).
// Sync clients pull events with a cursor (last seen id) per restaurant.
type DomainEvent struct {
	ID            int64           `json:"id"`
	RestaurantID  int             `json:"restaurant_id"`
	OutletID      int             `json:"outlet_id"`
	AggregateType string          `json:"aggregate_type"`
	AggregateID   string          `json:"aggregate_id"`
	EventType     string          `json:"event_type"`
	Payload       json.RawMessage `json:"payload,omitempty"`
	CreatedAt     time.Time       `json:"created_at"`
}

// RecordDomainEventTx appends an event inside the caller's transaction so the
// event and the mutation commit atomically.
func RecordDomainEventTx(tx *sql.Tx, restaurantID, outletID int, aggregateType, aggregateID, eventType string, payload any) error {
	var raw []byte
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		raw = b
	}
	_, err := tx.Exec(`
		INSERT INTO domain_events (restaurant_id, outlet_id, aggregate_type, aggregate_id, event_type, payload)
		VALUES ($1, $2, $3, $4, $5, $6)`, restaurantID, outletID, aggregateType, aggregateID, eventType, raw)
	return err
}

// RecordDomainEvent appends an event outside any caller tx (best-effort paths).
func RecordDomainEvent(restaurantID, outletID int, aggregateType, aggregateID, eventType string, payload any) error {
	var raw []byte
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		raw = b
	}
	_, err := database.DB.Exec(`
		INSERT INTO domain_events (restaurant_id, outlet_id, aggregate_type, aggregate_id, event_type, payload)
		VALUES ($1, $2, $3, $4, $5, $6)`, restaurantID, outletID, aggregateType, aggregateID, eventType, raw)
	return err
}

// PullDomainEvents returns events for a restaurant after `afterID`, oldest first.
// NOTE: the cursor is the global BIGSERIAL id, so its gaps reveal overall
// platform event volume across tenants. Accepted for now (ids only, no payload
// leakage across tenants); switch to per-tenant sequences if that ever matters.
// When outletID != 0 the pull is scoped to that outlet (paired devices must
// never read another outlet's events); 0 means restaurant-wide (admin tooling).
func PullDomainEvents(restaurantID, outletID int, afterID int64, limit int) ([]DomainEvent, int64, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	q := `
		SELECT id, restaurant_id, outlet_id, aggregate_type, aggregate_id, event_type, COALESCE(payload::text,''), created_at
		FROM domain_events WHERE restaurant_id = $1 AND id > $2`
	args := []any{restaurantID, afterID}
	if outletID != 0 {
		q += ` AND outlet_id = $3`
		args = append(args, outletID)
	}
	q += ` ORDER BY id LIMIT $` + fmt.Sprint(len(args)+1)
	args = append(args, limit)
	rows, err := database.DB.Query(q, args...)
	if err != nil {
		return nil, afterID, fmt.Errorf("pull domain events: %w", err)
	}
	defer rows.Close()
	events := []DomainEvent{}
	next := afterID
	for rows.Next() {
		var e DomainEvent
		var payload string
		if err := rows.Scan(&e.ID, &e.RestaurantID, &e.OutletID, &e.AggregateType, &e.AggregateID, &e.EventType, &payload, &e.CreatedAt); err != nil {
			return nil, afterID, err
		}
		if payload != "" {
			e.Payload = json.RawMessage(payload)
		}
		events = append(events, e)
		next = e.ID
	}
	return events, next, rows.Err()
}
