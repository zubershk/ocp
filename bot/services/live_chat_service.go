package services

import (
	"orangecheesepizza/bot/database"
)

// SaveWhatsAppMessage persists a chat line for live board (open-source wrapper).
func SaveWhatsAppMessage(phone, direction, body, messageID string) error {
	return SaveWhatsAppMessageFor(phone, direction, body, messageID, 0)
}

// SaveWhatsAppMessageFor is tenant-aware.
func SaveWhatsAppMessageFor(phone, direction, body, messageID string, restaurantID int) error {
	if phone == "" || body == "" {
		return nil
	}
	if database.DB == nil {
		return nil
	}
	if direction != "in" && direction != "out" {
		direction = "in"
	}
	rid := ResolveRestaurant(restaurantID)
	if rid == 0 {
		rid = restaurantForPhone(phone)
	}
	_, err := database.DB.Exec(
		`INSERT INTO whatsapp_messages (customer_phone, direction, body, message_id, restaurant_id) VALUES ($1,$2,$3,$4,$5)`,
		phone, direction, body, messageID, rid,
	)
	if err != nil {
		_, err = database.DB.Exec(
			`INSERT INTO whatsapp_messages (customer_phone, direction, body, message_id) VALUES ($1,$2,$3,$4)`,
			phone, direction, body, messageID,
		)
	}
	return err
}

type ConversationSummary struct {
	Phone         string `json:"phone"`
	Name          string `json:"name"`
	State         string `json:"state"`
	LastBody      string `json:"last_body"`
	LastAt        string `json:"last_at"`
	LastDirection string `json:"last_direction"`
	TotalMessages int    `json:"total_messages"`
}

// ListConversations returns recent chats ordered by last message,
// scoped to one restaurant. Message phones without a customer row
// attach to the default restaurant (single-tenant behavior preserved).
func ListConversations(limit, offset, restaurantID int) ([]ConversationSummary, error) {
	if database.DB == nil {
		return nil, nil
	}
	if limit <= 0 || limit > 100 {
		limit = 30
	}
	rid := ResolveRestaurant(restaurantID)
	def := ResolveRestaurant(0)
	rows, err := database.DB.Query(`
		SELECT
			COALESCE(c.whatsapp_number, m.customer_phone) AS phone,
			COALESCE(c.name, '') AS name,
			COALESCE(wc.state, 'IDLE') AS state,
			COALESCE((SELECT body FROM whatsapp_messages m2 WHERE m2.customer_phone = COALESCE(c.whatsapp_number, m.customer_phone) AND m2.restaurant_id = $3 ORDER BY m2.created_at DESC LIMIT 1), '') AS last_body,
			COALESCE((SELECT created_at::text FROM whatsapp_messages m2 WHERE m2.customer_phone = COALESCE(c.whatsapp_number, m.customer_phone) AND m2.restaurant_id = $3 ORDER BY m2.created_at DESC LIMIT 1), '') AS last_at,
			COALESCE((SELECT direction FROM whatsapp_messages m2 WHERE m2.customer_phone = COALESCE(c.whatsapp_number, m.customer_phone) AND m2.restaurant_id = $3 ORDER BY m2.created_at DESC LIMIT 1), '') AS last_dir,
			COALESCE((SELECT COUNT(*) FROM whatsapp_messages m2 WHERE m2.customer_phone = COALESCE(c.whatsapp_number, m.customer_phone) AND m2.restaurant_id = $3), 0) AS total
		FROM (
			-- NULL phones are filtered out in BOTH branches: since migrations
			-- 042/043 dropped NOT NULL on customers.whatsapp_number, email-auth
			-- customers carry NULL there and the UNION would otherwise emit a
			-- NULL row that makes COALESCE(...) NULL and breaks rows.Scan.
			SELECT DISTINCT customer_phone FROM whatsapp_messages WHERE customer_phone IS NOT NULL AND restaurant_id = $3
			UNION
			SELECT whatsapp_number FROM customers WHERE restaurant_id = $3 AND whatsapp_number IS NOT NULL
		) m
		LEFT JOIN customers c ON c.whatsapp_number = m.customer_phone AND c.restaurant_id = $3
		LEFT JOIN whatsapp_conversations wc ON wc.customer_id = c.id AND wc.restaurant_id = $3
		WHERE m.customer_phone IS NOT NULL AND COALESCE(c.restaurant_id, $4) = $3
		ORDER BY last_at DESC NULLS LAST, phone DESC
		LIMIT $1 OFFSET $2
	`, limit, offset, rid, def)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ConversationSummary
	for rows.Next() {
		var s ConversationSummary
		if err := rows.Scan(&s.Phone, &s.Name, &s.State, &s.LastBody, &s.LastAt, &s.LastDirection, &s.TotalMessages); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

type ChatMessage struct {
	ID        int    `json:"id"`
	Phone     string `json:"phone"`
	Direction string `json:"direction"`
	Body      string `json:"body"`
	MessageID string `json:"message_id"`
	CreatedAt string `json:"created_at"`
}

func ListMessages(phone string, limit, restaurantID int) ([]ChatMessage, error) {
	if database.DB == nil {
		return nil, nil
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	rid := ResolveRestaurant(restaurantID)
	// Scope strictly to the message's owning tenant. Legacy rows with a NULL
	// restaurant_id attach to the default tenant only (single-tenant compat).
	rows, err := database.DB.Query(`
		SELECT id, customer_phone, direction, body, COALESCE(message_id,''), created_at::text
		FROM whatsapp_messages WHERE customer_phone = $1
		  AND (restaurant_id = $3 OR (restaurant_id IS NULL AND $3 = $4))
		ORDER BY created_at ASC LIMIT $2
	`, phone, limit, rid, ResolveRestaurant(0))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ChatMessage
	for rows.Next() {
		var m ChatMessage
		if err := rows.Scan(&m.ID, &m.Phone, &m.Direction, &m.Body, &m.MessageID, &m.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// SetConversationState forces a conversation into a state (e.g. HUMAN_SUPPORT for live takeover).
func SetConversationState(phone, state string) error {
	return SetConversationStateFor(phone, state, 0)
}

// SetConversationStateFor is tenant-aware. It never creates a customer in the
// default tenant for an arbitrary phone supplied by another tenant's admin.
func SetConversationStateFor(phone, state string, restaurantID int) error {
	rid := ResolveRestaurant(restaurantID)
	cust, err := getCustomerFor(phone, rid)
	if err != nil || cust == nil {
		return ErrTenantRequired
	}
	// preserve existing context
	var raw []byte
	_ = database.DB.QueryRow(`SELECT COALESCE(context,'{}') FROM whatsapp_conversations WHERE customer_id=$1`, cust.ID).Scan(&raw)
	if raw == nil {
		raw = []byte("{}")
	}
	_, err = database.DB.Exec(`
		INSERT INTO whatsapp_conversations (customer_id, state, context, last_message_at)
		VALUES ($1,$2,$3::jsonb,CURRENT_TIMESTAMP)
		ON CONFLICT (customer_id) DO UPDATE SET state=EXCLUDED.state, last_message_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP
	`, cust.ID, state, string(raw))
	return err
}
