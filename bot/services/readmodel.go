package services

import (
	"orangecheesepizza/bot/database"
)

// RefreshDailySales recomputes one tenant/outlet/day read-model row from the
// transactional tables (orders + order_payments ledger). Idempotent: safe to
// re-run for corrections. Money stays in paise; orders.total is rupees.
// Orders and payments are aggregated in separate subqueries first — joining
// them directly would count an order's gross once per payment row.
func RefreshDailySales(restaurantID, outletID int, day string) error {
	if _, err := database.DB.Exec(`
		DELETE FROM sales_daily WHERE restaurant_id = $1 AND outlet_id = $2 AND day = $3`, restaurantID, outletID, day); err != nil {
		return err
	}
	_, err := database.DB.Exec(`
		INSERT INTO sales_daily (restaurant_id, outlet_id, day, orders_count, gross_paise, payments_paise, refunds_paise, updated_at)
		SELECT $1, $2, $3::date, o.cnt, o.gross, p.paid, p.refunded, NOW()
		FROM (
			SELECT COUNT(*) AS cnt, COALESCE(SUM(CAST(ROUND(total * 100) AS BIGINT)), 0) AS gross
			FROM orders
			WHERE restaurant_id = $1 AND outlet_id = $2
				AND date(created_at) = $3::date AND status <> 'cancelled'
		) o
		CROSS JOIN (
			SELECT
				COALESCE(SUM(CASE WHEN p.amount > 0 THEN CAST(p.amount AS BIGINT) ELSE 0 END), 0) AS paid,
				COALESCE(ABS(SUM(CASE WHEN p.amount < 0 THEN CAST(p.amount AS BIGINT) ELSE 0 END)), 0) AS refunded
			FROM order_payments p
			JOIN orders o2 ON o2.id = p.order_id
			WHERE o2.restaurant_id = $1 AND o2.outlet_id = $2
				AND date(o2.created_at) = $3::date AND o2.status <> 'cancelled'
		) p`, restaurantID, outletID, day)
	return err
}
