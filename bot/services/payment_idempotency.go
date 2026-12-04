package services

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"
)

// ------------------------------------------------------------------
// Payment idempotency (PR 5 hardening 1/6).
//
// Invariant: same idempotency key -> same payment operation ->
// never two ledger rows. Reuses the orders.idempotency_key pattern
// from migration 004 (nullable key + partial UNIQUE index):
//
//	1. SELECT by key first (cheap replay path for retries).
//	2. INSERT with the key.
//	3. On unique-violation, SELECT the winner and report replayed.
//
// The key travels in the `Idempotency-Key` header (preferred) or the
// `idempotency_key` body field. An empty key preserves the legacy
// single-attempt behavior.
// ------------------------------------------------------------------

// MaxIdempotencyKeyLen caps stored keys (matches VARCHAR(120)).
const MaxIdempotencyKeyLen = 120

// ErrIdempotencyKeyTooLong is returned when a client sends a key that
// cannot be stored. Keys are never truncated: truncating two distinct
// keys ("<120-char-prefix>AAA" vs "<120-char-prefix>BBB") into the same
// stored value would merge two distinct operations into one payment.
var ErrIdempotencyKeyTooLong = errors.New("idempotency key too long")

// NormalizeIdempotencyKey trims a client-supplied key and rejects it
// when it exceeds the stored limit. Empty input stays empty (no
// idempotency requested); 1..120 characters are stored verbatim.
func NormalizeIdempotencyKey(key string) (string, error) {
	key = strings.TrimSpace(key)
	if utf8.RuneCountInString(key) > MaxIdempotencyKeyLen {
		return "", fmt.Errorf("%w: max %d characters", ErrIdempotencyKeyTooLong, MaxIdempotencyKeyLen)
	}
	return key, nil
}

// IsUniqueViolation reports whether err is a unique-violation on the named
// constraint. Used to detect a concurrent duplicate that won the INSERT race
// after our pre-check. Recognizes BOTH Postgres ("duplicate key ... <name>")
// and SQLite ("UNIQUE constraint failed: table.column") error shapes; on
// SQLite the named constraint is mapped to the reported table.column form.
func IsUniqueViolation(err error, constraint string) bool {
	if err == nil || constraint == "" {
		return false
	}
	msg := err.Error()
	// Postgres unique violation.
	if strings.Contains(msg, "duplicate key") && strings.Contains(msg, constraint) {
		return true
	}
	// SQLite unique violation.
	if !strings.Contains(strings.ToLower(msg), "unique constraint failed") {
		return false
	}
	if strings.Contains(msg, constraint) {
		return true
	}
	if needles, ok := sqliteUniqueCols[constraint]; ok {
		for _, n := range needles {
			if strings.Contains(msg, n) {
				return true
			}
		}
	}
	return false
}

// sqliteUniqueCols maps Postgres constraint names to the SQLite
// "table.column[, table.column]" substrings reported in UNIQUE errors.
var sqliteUniqueCols = map[string][]string{
	"uq_orders_idempotency_restaurant":   {"orders.idempotency_key"},
	"uq_orders":                          {"orders.idempotency_key"},
	"uq_order_payments_idempotency":      {"order_payments.idempotency_key"},
	"uq_order_payments_idempotency_key":  {"order_payments.idempotency_key"},
	"uq_open_order_per_table":            {"orders.table_id"},
	"uq_addon_groups_restaurant_item_name": {"addon_groups.restaurant_id, addon_groups.menu_item_id, addon_groups.name"},
	"message_key":                        {"message_key"},
}

// ValidPaymentMethods are the ledger-accepted methods for money in.
// 'refund' rows are written only by RecordRefund, never by callers.
var ValidPaymentMethods = map[string]bool{
	"cash":   true,
	"upi":    true,
	"card":   true,
	"online": true,
	"other":  true,
}

// ValidatePaymentInput rejects unknown methods and non-positive amounts
// before anything touches the ledger.
func ValidatePaymentInput(method string, amountPaise int64) error {
	if !ValidPaymentMethods[method] {
		return fmt.Errorf("unsupported payment method %q", method)
	}
	return ValidatePaymentAmount(amountPaise)
}

// ValidatePaymentAmount rejects non-positive amounts. Pure: no DB.
func ValidatePaymentAmount(amountPaise int64) error {
	if amountPaise <= 0 {
		return errors.New("payment amount must be positive")
	}
	if amountPaise > 10_000_000_00 { // 1 crore paise = 1 lakh rupees
		return errors.New("payment amount too large")
	}
	return nil
}

// isAcceptedPayMethod reports whether method may hit the ledger for the
// restaurant: a system rail, or an active restaurant-configured method.
// q is usually the payment transaction so the check serializes with the
// insert. Inactive or unknown configured keys are rejected.
func isAcceptedPayMethod(q dbQuerier, method string, restaurantID int) (bool, error) {
	if ValidPaymentMethods[method] {
		return true, nil
	}
	var active bool
	err := q.QueryRow(`SELECT active FROM restaurant_payment_methods WHERE restaurant_id=$1 AND key=$2`, restaurantID, method).Scan(&active)
	if err == sql.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return active, nil
}

// ValidatePaymentReference rejects oversized references stored in the ledger.
func ValidatePaymentReference(ref string) error {
	if len(ref) > 500 {
		return errors.New("payment reference too long (max 500)")
	}
	return nil
}
