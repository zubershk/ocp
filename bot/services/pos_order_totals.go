package services

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"time"

	"orangecheesepizza/bot/models"
)

// resolvedDraftLine holds a menu-authoritative line resolved before the order
// header is inserted, so the header never has a zero-total window.
type resolvedDraftLine struct {
	item       DraftItem
	unitPaise  int64
	size       string
	crust      string
	itemName   string
	addonsSnap []map[string]interface{}
	addonPaise int64
	lineTotal  int64
	optionsJSON []byte
	addonsJSON  []byte
}

// resolveDraftLinesTx resolves all draft lines against the menu/addon catalog
// inside the caller transaction.
func resolveDraftLinesTx(tx *sql.Tx, items []DraftItem, restaurantID int) ([]resolvedDraftLine, error) {
	out := make([]resolvedDraftLine, 0, len(items))
	for _, item := range items {
		unitPaise, size, crust, itemName, err := canonicalDraftLine(tx, item, restaurantID)
		if err != nil {
			return nil, err
		}
		addonsSnap, err := resolveAddonsSnapshot(tx, item, restaurantID)
		if err != nil {
			return nil, err
		}
		var addonPaise int64
		for _, a := range addonsSnap {
			if p, ok := a["price"]; ok {
				if pf, ok := p.(float64); ok {
					addonPaise += rounding(pf)
				}
			}
		}
		lineTotal := (unitPaise + addonPaise) * int64(item.Quantity)
		optionsJSON, _ := json.Marshal(map[string]string{"size": size, "crust": crust})
		addonsJSON, _ := json.Marshal(addonsSnap)
		if len(addonsJSON) == 0 {
			addonsJSON = []byte("[]")
		}
		out = append(out, resolvedDraftLine{
			item: item, unitPaise: unitPaise, size: size, crust: crust, itemName: itemName,
			addonsSnap: addonsSnap, addonPaise: addonPaise, lineTotal: lineTotal,
			optionsJSON: optionsJSON, addonsJSON: addonsJSON,
		})
	}
	return out, nil
}

// computeDraftTotalsTx derives the authoritative subtotal, discount, tax and
// total from resolved lines using the same rules as recalculateOrderTotalsTx.
func computeDraftTotalsTx(q dbQuerier, lines []resolvedDraftLine, restaurantID int,
	containerCharge, tipAmount float64, complimentary bool) (discountPaise, taxPaise, totalPaise int64, err error) {
	var subtotalPaise int64
	for _, l := range lines {
		subtotalPaise += l.lineTotal
	}
	var taxPercent float64
	if err := q.QueryRow(
		`SELECT COALESCE(tax_percent, 0) FROM restaurants WHERE id = $1`,
		restaurantID).Scan(&taxPercent); err != nil {
		return 0, 0, 0, fmt.Errorf("tax lookup failed: %w", err)
	}
	taxPercentPaise := int64(taxPercent * 100)
	discountPaise, taxPaise, totalPaise = ComputeTotalsFromLines(subtotalPaise, "none", 0, taxPercentPaise)
	discountPaise, taxPaise, totalPaise = applyCharges(subtotalPaise, discountPaise, taxPaise,
		rounding(containerCharge), rounding(tipAmount), complimentary)
	return discountPaise, taxPaise, totalPaise, nil
}

var _ = (*models.Order)(nil)
var _ = time.Now
