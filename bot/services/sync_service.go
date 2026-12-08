package services

import (
	"encoding/json"
	"fmt"

	"orangecheesepizza/bot/database"
)

// SyncOp is one offline-captured operation pushed by a device (Phase 2).
type SyncOp struct {
	OpID    string          `json:"op_id"`
	Seq     int64           `json:"seq"`
	Type    string          `json:"type"`
	Payload json.RawMessage `json:"payload"`
}

// SyncOpResult is the per-op outcome returned to the device.
type SyncOpResult struct {
	OpID   string `json:"op_id"`
	Status string `json:"status"` // applied | duplicate | rejected
	Error  string `json:"error,omitempty"`
	OrderID int   `json:"order_id,omitempty"`
}

// ApplySyncBatch applies offline ops idempotently per device. Each op is
// deduped on (device_id, op_id); money ops are re-validated by the existing
// POS services (ledger is authoritative), never trusted from the payload.
func ApplySyncBatch(device Device, ops []SyncOp) ([]SyncOpResult, error) {
	posSvc := NewPOSOrderService()
	results := make([]SyncOpResult, 0, len(ops))
	for _, op := range ops {
		res := SyncOpResult{OpID: op.OpID, Status: "rejected"}
		// Claim the op BEFORE applying: exactly one worker owns it. A row left
		// in 'processing' means a prior attempt crashed mid-apply — replaying
		// is safe because create/payment ops carry sync-op idempotency keys.
		claimRes, claimErr := database.DB.Exec(`
			INSERT INTO sync_ops (op_id, device_id, restaurant_id, outlet_id, op_type, seq, status)
			VALUES ($1, $2, $3, $4, $5, $6, 'processing')
			ON CONFLICT (device_id, op_id) DO NOTHING`,
			op.OpID, device.ID, device.RestaurantID, device.OutletID, op.Type, op.Seq)
		if claimErr != nil {
			res.Error = claimErr.Error()
			results = append(results, res)
			continue
		}
		if n, _ := claimRes.RowsAffected(); n == 0 {
			var existing string
			_ = database.DB.QueryRow(`SELECT status FROM sync_ops WHERE device_id = $1 AND op_id = $2`, device.ID, op.OpID).Scan(&existing)
			if existing != "processing" {
				res.Status = "duplicate"
				results = append(results, res)
				continue
			}
			// else: fall through and re-apply (crash recovery).
		}
		var applyErr error
		switch op.Type {
		case "order.create":
			var draft DraftOrder
			if err := json.Unmarshal(op.Payload, &draft); err != nil {
				applyErr = fmt.Errorf("invalid draft payload: %w", err)
				break
			}
			draft.RestaurantID = device.RestaurantID
			draft.OutletID = device.OutletID
			draft.Source = SourcePOS
			if draft.IdempotencyKey == "" {
				draft.IdempotencyKey = "sync-" + op.OpID
			}
			created, err := posSvc.CreateOrderWithDraft(device.RestaurantID, device.OutletID, draft)
			if err != nil {
				applyErr = err
				break
			}
			res.OrderID = created.ID
		case "payment.record":
			var p struct {
				OrderID        int    `json:"order_id"`
				Method         string `json:"method"`
				AmountPaise    int64  `json:"amount_paise"`
				TenderedPaise  int64  `json:"tendered_paise"`
				Reference      string `json:"reference"`
				IdempotencyKey string `json:"idempotency_key"`
			}
			if err := json.Unmarshal(op.Payload, &p); err != nil {
				applyErr = fmt.Errorf("invalid payment payload: %w", err)
				break
			}
			idem := p.IdempotencyKey
			if idem == "" {
				idem = "sync-" + op.OpID
			}
			if _, _, _, _, err := posSvc.TakePayment(p.OrderID, device.RestaurantID, device.OutletID, p.Method, p.AmountPaise, p.TenderedPaise, p.Reference, 0, idem); err != nil {
				applyErr = err
				break
			}
			res.OrderID = p.OrderID
		case "order.confirm", "order.complete", "order.cancel", "order.hold", "order.resume":
			var p struct {
				OrderID int `json:"order_id"`
			}
			if err := json.Unmarshal(op.Payload, &p); err != nil {
				applyErr = fmt.Errorf("invalid order payload: %w", err)
				break
			}
			switch op.Type {
			case "order.confirm":
				applyErr = posSvc.ConfirmOrder(p.OrderID, device.RestaurantID, device.OutletID)
			case "order.complete":
				applyErr = posSvc.CompleteOrder(p.OrderID, device.RestaurantID, device.OutletID)
			case "order.cancel":
				applyErr = posSvc.CancelOrder(p.OrderID, device.RestaurantID, device.OutletID)
			case "order.hold":
				_, applyErr = posSvc.HoldOrder(p.OrderID, device.RestaurantID, device.OutletID, 0, "device-sync")
			case "order.resume":
				applyErr = posSvc.ResumeOrder(p.OrderID, device.RestaurantID, device.OutletID)
			}
			res.OrderID = p.OrderID
		default:
			applyErr = fmt.Errorf("unsupported op type %q", op.Type)
		}
		status := "applied"
		if applyErr != nil {
			status = "rejected"
			res.Error = applyErr.Error()
		}
		res.Status = status
		resultJSON, _ := json.Marshal(res)
		if _, err := database.DB.Exec(`
			UPDATE sync_ops SET status = $3, result = $4 WHERE device_id = $1 AND op_id = $2`,
			device.ID, op.OpID, status, resultJSON); err != nil {
			// Claim row vanished (should not happen) — surface as rejected.
			res.Status = "rejected"
			res.Error = err.Error()
		}
		if status == "applied" {
			_ = RecordDomainEvent(device.RestaurantID, device.OutletID, "sync_op", op.OpID, "sync."+op.Type, map[string]any{"device_id": device.ID, "order_id": res.OrderID})
		}
		results = append(results, res)
	}
	return results, nil
}
