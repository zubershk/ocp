package services

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"time"

	"orangecheesepizza/bot/database"
	"orangecheesepizza/bot/models"
)

// ------------------------------------------------------------------
// Server-side totals (PR 5 hardening 4/6).
//
// Security requirement, not just correctness: the client never
// decides the payable amount. Every mutation that can change what
// an order costs (create, discount apply/remove) ends here:
//
//	items (menu-authoritative prices)
//	 ↓
//	canonical pricing (size + crust, paise)
//	 ↓
//	discount (validated rule)
//	 ↓
//	tax (restaurant rate)
//	 ↓
//	authoritative totals persisted on the order
//
// CalculatePOSPrice stays advisory-only for UI estimates; the submit
// path always recalculates through RecalculateOrderTotals.
// ------------------------------------------------------------------

// ComputeTotalsFromLines applies discount then tax to a subtotal.
// All values in paise. The discount is capped at the subtotal so a
// flat discount can never drive the total negative.
func ComputeTotalsFromLines(subtotalPaise int64, discountType string, discountValuePaise int64, taxPercentPaise int64) (discountPaise, taxPaise, totalPaise int64) {
	afterDiscount, discountPaise := ComputeDiscountAmount(subtotalPaise, discountType, discountValuePaise)
	if discountPaise > subtotalPaise {
		discountPaise = subtotalPaise
	}
	if taxPercentPaise > 0 {
		taxPaise = (afterDiscount * taxPercentPaise) / 10000
	}
	totalPaise = afterDiscount + taxPaise
	return discountPaise, taxPaise, totalPaise
}

// paiseToRupees converts minor units for DECIMAL(10,2) columns.
func paiseToRupees(paise int64) float64 {
	return float64(paise) / 100
}

// splitDue derives the collectible due and the overpaid excess from the
// ledger figures. due clamps at zero; overpaid preserves the negative
// tail so callers can distinguish Paid from Overpaid. Pure.
func splitDue(totalPaise, paidPaise, refundedPaise int64) (duePaise, overpaidPaise int64) {
	net := totalPaise - paidPaise + refundedPaise
	if net < 0 {
		return 0, -net
	}
	return net, 0
}

// applyCharges folds operator-entered charges into the payable total.
// subtotal/discount/tax come from ComputeTotalsFromLines; container and
// tip are operator-entered rupees converted to paise by the caller.
// Complimentary zeroes the payable amount: the discount absorbs the full
// subtotal and tax is cleared, so orders.total and the ledger due agree.
// Pure: unit-testable without a database.
func applyCharges(subtotalPaise, discountPaise, taxPaise, containerPaise, tipPaise int64, complimentary bool) (discountPaiseOut, taxPaiseOut, totalPaise int64) {
	if complimentary {
		return subtotalPaise, 0, 0
	}
	return discountPaise, taxPaise, subtotalPaise-discountPaise+taxPaise+containerPaise+tipPaise
}

// dbQuerier is satisfied by both *sql.DB and *sql.Tx, so total
// recalculation can run inside a caller's transaction (creation) or
// in its own (discount apply/remove).
type dbQuerier interface {
	QueryRow(query string, args ...any) *sql.Row
	Query(query string, args ...any) (*sql.Rows, error)
	Exec(query string, args ...any) (sql.Result, error)
}

// loadDiscountForRecalc resolves the order's linked discount into a
// validated (type, value-paise) pair. Unlinked, foreign, inactive,
// expired, or below-minimum discounts resolve to ("none", 0): totals
// stay correct even if the rule changed after linking.
func loadDiscountForRecalc(q dbQuerier, discountID sql.NullInt64, orderRestaurantID int, subtotalPaise int64, now time.Time) (string, int64) {
	if !discountID.Valid {
		return "none", 0
	}
	var dType string
	var dValue float64
	var active bool
	var startsAt, endsAt sql.NullTime
	var minSubtotal float64
	err := q.QueryRow(`
		SELECT type, value, active, starts_at, ends_at, min_subtotal
		FROM discounts WHERE id = $1 AND restaurant_id = $2`,
		discountID.Int64, orderRestaurantID).Scan(
		&dType, &dValue, &active, &startsAt, &endsAt, &minSubtotal)
	if err != nil {
		return "none", 0
	}
	rule := DiscountRule{Type: dType, Active: active, MinSubtotal: rounding(minSubtotal)}
	if startsAt.Valid {
		rule.StartsAt = startsAt.Time
	}
	if endsAt.Valid {
		rule.EndsAt = endsAt.Time
	}
	if dType == "percent" {
		rule.Value = int64(dValue * 100) // 10% -> 1000 (0-10000 scale)
	} else {
		rule.Value = rounding(dValue) // rupees -> paise
	}
	if ok, _ := ValidateDiscountRules(rule, subtotalPaise, now); !ok {
		return "none", 0
	}
	return dType, rule.Value
}

// RecalculateOrderTotals recomputes an order's subtotal, discount,
// tax, and total from menu-authoritative prices and persists them.
// Operator-entered container charge and tip fold into the payable
// total; a complimentary order zeroes it. Frozen (completed/cancelled)
// orders are rejected: history must not change.
// Returns the canonical summary in paise.
func RecalculateOrderTotals(orderID, restaurantID int) (PriceSummary, error) {
	return recalculateOrderTotalsTx(database.DB, orderID, restaurantID)
}

// recalculateOrderTotalsTx is RecalculateOrderTotals runnable inside an
// existing transaction — used by CreateOrder so header, lines, and
// totals commit atomically with no zero-total window in between.
func recalculateOrderTotalsTx(q dbQuerier, orderID, restaurantID int) (PriceSummary, error) {
	var summary PriceSummary

	var discountID sql.NullInt64
	var status string
	var containerCharge, tipAmount float64
	var isComplimentary bool
	err := q.QueryRow(
		`SELECT discount_id, status, COALESCE(container_charge, 0), COALESCE(tip_amount, 0), COALESCE(is_complimentary, false) FROM orders WHERE id = $1 AND restaurant_id = $2`,
		orderID, restaurantID).Scan(&discountID, &status, &containerCharge, &tipAmount, &isComplimentary)
	if err == sql.ErrNoRows {
		return summary, ErrOrderNotFound
	}
	if err != nil {
		return summary, err
	}
	if !CanMutateOrder(status) {
		return summary, fmt.Errorf("%w: cannot recalculate %q order", ErrInvalidOrderTransition, status)
	}

	rows, err := q.Query(
		`SELECT quantity, unit_price, COALESCE(addons_snapshot,'[]'::jsonb) FROM order_items WHERE order_id = $1`,
		orderID)
	if err != nil {
		return summary, err
	}
	// Drain the lines BEFORE any further query: q may be an open
	// transaction whose single connection is held by rows. Issuing
	// another statement on the same tx mid-iteration interleaves on
	// the wire (pq: unexpected Parse response) or deadlocks.
	type orderLine struct {
		quantity   int
		unitPaise  int64
		addonPaise int64
	}
	var lines []orderLine
	for rows.Next() {
		var quantity int
		var unitPrice float64
		var addonsRaw []byte
		if err := rows.Scan(&quantity, &unitPrice, &addonsRaw); err != nil {
			rows.Close()
			return summary, err
		}
		unitPaise := rounding(unitPrice)
		var addonPaise int64
		if len(addonsRaw) > 0 && string(addonsRaw) != "[]" {
			var snap []map[string]interface{}
			if err := json.Unmarshal(addonsRaw, &snap); err == nil {
				for _, a := range snap {
					if p, ok := a["price"]; ok {
						switch v := p.(type) {
						case float64:
							addonPaise += rounding(v)
						case int:
							addonPaise += int64(v) * 100
						case int64:
							addonPaise += v * 100
						}
					}
				}
			}
		}
		lines = append(lines, orderLine{
			quantity:   quantity,
			unitPaise:  unitPaise,
			addonPaise: addonPaise,
		})
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return summary, err
	}
	rows.Close()

	var subtotalPaise int64
	itemCount := 0
	for _, line := range lines {
		subtotalPaise += (line.unitPaise + line.addonPaise) * int64(line.quantity)
		itemCount += line.quantity
	}

	dType, dValue := loadDiscountForRecalc(q, discountID, restaurantID, subtotalPaise, time.Now())

	var taxPercent float64
	// A failed tax lookup must not silently under-charge: surface it.
	if err := q.QueryRow(
		`SELECT COALESCE(tax_percent, 0) FROM restaurants WHERE id = $1`,
		restaurantID).Scan(&taxPercent); err != nil {
		return summary, fmt.Errorf("tax lookup failed: %w", err)
	}
	taxPercentPaise := int64(taxPercent * 100) // 5% -> 500

	discountPaise, taxPaise, totalPaise := ComputeTotalsFromLines(subtotalPaise, dType, dValue, taxPercentPaise)
	discountPaise, taxPaise, totalPaise = applyCharges(subtotalPaise, discountPaise, taxPaise, rounding(containerCharge), rounding(tipAmount), isComplimentary)

	_, err = q.Exec(`
		UPDATE orders
		SET subtotal = $3, discount = $4, tax_amount = $5, total = $6,
		    updated_at = CURRENT_TIMESTAMP
		WHERE id = $1 AND restaurant_id = $2`,
		orderID, restaurantID,
		paiseToRupees(subtotalPaise), paiseToRupees(discountPaise),
		paiseToRupees(taxPaise), paiseToRupees(totalPaise))
	if err != nil {
		return summary, err
	}

	summary = PriceSummary{
		Subtotal:  subtotalPaise,
		Discount:  discountPaise,
		Tax:       taxPaise,
		Total:     totalPaise,
		ItemCount: itemCount,
	}
	return summary, nil
}

// canonicalUnitPrice resolves one unit's price from the menu (not from
// any client-supplied amount): base/size price plus crust extra.
func canonicalUnitPrice(q dbQuerier, menuItemID int, size, crustSlug string, restaurantID int) (int64, error) {
	var name string
	var price float64
	var pr, pm, pl sql.NullFloat64
	err := q.QueryRow(`
		SELECT name, price, price_regular, price_medium, price_large
		FROM menu_items WHERE id = $1 AND active = true AND restaurant_id = $2`,
		menuItemID, restaurantID).Scan(&name, &price, &pr, &pm, &pl)
	if err == sql.ErrNoRows {
		return 0, fmt.Errorf("item %d not found", menuItemID)
	}
	if err != nil {
		return 0, err
	}
	item := &models.MenuItem{Price: price}
	if pr.Valid {
		v := pr.Float64
		item.PriceRegular = &v
	}
	if pm.Valid {
		v := pm.Float64
		item.PriceMedium = &v
	}
	if pl.Valid {
		v := pl.Float64
		item.PriceLarge = &v
	}
	item.BuildPriceBySize()
	unitPaise, _, err := pricingFromItemQ(q, item, size, crustSlug, restaurantID)
	if err != nil {
		return 0, err
	}
	return unitPaise, nil
}
