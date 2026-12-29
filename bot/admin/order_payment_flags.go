package admin

import (
	"strconv"
	"strings"

	"orangecheesepizza/bot/database"
)

// decorateOrderPaymentFlags annotates admin orders with whether each order has
// positive ledger payments. Cancel requires refunding payments first
// (ErrOrderHasPayments), so the UI needs this flag to avoid offering a cancel
// action that is guaranteed to fail. Uses one batched query (no N+1).
func decorateOrderPaymentFlags(orders []map[string]interface{}) {
	if len(orders) == 0 || database.DB == nil {
		return
	}
	ids := make([]string, 0, len(orders))
	args := make([]interface{}, 0, len(orders))
	for _, o := range orders {
		if id, ok := numericID(o["id"]); ok {
			ids = append(ids, "$"+strconv.Itoa(len(args)+1))
			args = append(args, id)
		}
	}
	if len(args) == 0 {
		return
	}
	rows, err := database.DB.Query(
		`SELECT DISTINCT order_id FROM order_payments WHERE amount > 0 AND order_id IN (`+strings.Join(ids, ",")+`)`,
		args...)
	if err != nil {
		return
	}
	defer rows.Close()
	paid := map[int64]bool{}
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err == nil {
			paid[id] = true
		}
	}
	for _, o := range orders {
		if id, ok := numericID(o["id"]); ok {
			o["has_payments"] = paid[id]
		}
	}
}

func numericID(v interface{}) (int64, bool) {
	switch n := v.(type) {
	case int:
		return int64(n), true
	case int64:
		return n, true
	case float64:
		return int64(n), true
	default:
		return 0, false
	}
}
