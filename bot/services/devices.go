package services

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"strings"
	"time"

	"orangecheesepizza/bot/database"
)

// Device is a paired POS/sync device scoped to a restaurant+outlet (migration 055).
type Device struct {
	ID              int64     `json:"id"`
	RestaurantID    int       `json:"restaurant_id"`
	OutletID        int       `json:"outlet_id"`
	Name            string    `json:"name"`
	Status          string    `json:"status"`
	Locked          bool      `json:"locked"`
	CatalogVersion  int64     `json:"catalog_version"`
	LastHeartbeatAt *time.Time `json:"last_heartbeat_at,omitempty"`
	CreatedAt       time.Time `json:"created_at"`
}

var ErrDeviceNotFound = errors.New("device not found")
var ErrPairingInvalid = errors.New("pairing code invalid, used or expired")

func randomHexToken(bytes int) (string, error) {
	b := make([]byte, bytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// CreatePairingCode issues a short-lived (10 min) code for a device to exchange.
func CreatePairingCode(restaurantID, outletID int) (string, error) {
	raw, err := randomHexToken(8)
	if err != nil {
		return "", err
	}
	code := strings.ToUpper(raw[:12])
	_, err = database.DB.Exec(`
		INSERT INTO pairing_codes (code_hash, restaurant_id, outlet_id, expires_at)
		VALUES ($1, $2, $3, $4)`, hashHex(code), restaurantID, outletID, time.Now().Add(10*time.Minute))
	if err != nil {
		return "", fmt.Errorf("create pairing code: %w", err)
	}
	return code, nil
}

// ExchangePairingCode consumes a code and registers a device, returning the raw token once.
func ExchangePairingCode(code, name string) (Device, string, error) {
	code = strings.ToUpper(strings.TrimSpace(code))
	var restaurantID, outletID int
	// Atomically claim the code: exactly one concurrent exchange can win.
	err := database.DB.QueryRow(`
		UPDATE pairing_codes SET used_at = NOW()
		WHERE code_hash = $1 AND used_at IS NULL AND expires_at > NOW()
		RETURNING restaurant_id, outlet_id`, hashHex(code)).Scan(&restaurantID, &outletID)
	if err != nil {
		return Device{}, "", ErrPairingInvalid
	}
	token, err := randomToken()
	if err != nil {
		return Device{}, "", err
	}
	name = strings.TrimSpace(name)
	if name == "" {
		name = "POS device"
	}
	var id int64
	err = database.DB.QueryRow(`
		INSERT INTO devices (restaurant_id, outlet_id, name, token_hash)
		VALUES ($1, $2, $3, $4) RETURNING id`, restaurantID, outletID, name, hashHex(token)).Scan(&id)
	if err != nil {
		// Code was already claimed above, so it is burned — admin must reissue.
		log.Printf("[devices] pairing claimed but device insert failed (code burned, reissue needed): %v", err)
		return Device{}, "", fmt.Errorf("register device: %w", err)
	}
	dev, err := GetDevice(id, restaurantID)
	if err != nil {
		return Device{}, "", err
	}
	return dev, token, nil
}

// AuthenticateDeviceToken resolves a raw device token to its device.
func AuthenticateDeviceToken(token string) (Device, error) {
	token = strings.TrimSpace(token)
	if token == "" {
		return Device{}, ErrDeviceNotFound
	}
	var d Device
	err := database.DB.QueryRow(`
		SELECT id, restaurant_id, outlet_id, name, status, locked, catalog_version, last_heartbeat_at, created_at
		FROM devices WHERE token_hash = $1 AND status = 'active'`, hashHex(token)).
		Scan(&d.ID, &d.RestaurantID, &d.OutletID, &d.Name, &d.Status, &d.Locked, &d.CatalogVersion, &d.LastHeartbeatAt, &d.CreatedAt)
	if err != nil {
		return Device{}, ErrDeviceNotFound
	}
	return d, nil
}

// GetDevice loads one device within a restaurant.
func GetDevice(id int64, restaurantID int) (Device, error) {
	var d Device
	err := database.DB.QueryRow(`
		SELECT id, restaurant_id, outlet_id, name, status, locked, catalog_version, last_heartbeat_at, created_at
		FROM devices WHERE id = $1 AND restaurant_id = $2`, id, restaurantID).
		Scan(&d.ID, &d.RestaurantID, &d.OutletID, &d.Name, &d.Status, &d.Locked, &d.CatalogVersion, &d.LastHeartbeatAt, &d.CreatedAt)
	if err != nil {
		return Device{}, ErrDeviceNotFound
	}
	return d, nil
}

// ListDevices lists devices for a restaurant (optionally one outlet).
func ListDevices(restaurantID, outletID int) ([]Device, error) {
	q := `SELECT id, restaurant_id, outlet_id, name, status, locked, catalog_version, last_heartbeat_at, created_at
		FROM devices WHERE restaurant_id = $1`
	args := []any{restaurantID}
	if outletID != 0 {
		q += ` AND outlet_id = $2`
		args = append(args, outletID)
	}
	q += ` ORDER BY id`
	rows, err := database.DB.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	devices := []Device{}
	for rows.Next() {
		var d Device
		if err := rows.Scan(&d.ID, &d.RestaurantID, &d.OutletID, &d.Name, &d.Status, &d.Locked, &d.CatalogVersion, &d.LastHeartbeatAt, &d.CreatedAt); err != nil {
			return nil, err
		}
		devices = append(devices, d)
	}
	return devices, rows.Err()
}

// HeartbeatDevice stamps liveness and reports the device's known catalog version.
func HeartbeatDevice(deviceID int64, catalogVersion int64) error {
	_, err := database.DB.Exec(`
		UPDATE devices SET last_heartbeat_at = NOW(), catalog_version = $2 WHERE id = $1`,
		deviceID, catalogVersion)
	return err
}

// RevokeDevice permanently disables a device token.
func RevokeDevice(id int64, restaurantID int) error {
	res, err := database.DB.Exec(`
		UPDATE devices SET status = 'revoked', revoked_at = NOW() WHERE id = $1 AND restaurant_id = $2`, id, restaurantID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrDeviceNotFound
	}
	return nil
}

// SetDeviceLocked toggles the remote lock enforced at next heartbeat/sync.
func SetDeviceLocked(id int64, restaurantID int, locked bool) error {
	res, err := database.DB.Exec(`
		UPDATE devices SET locked = $3 WHERE id = $1 AND restaurant_id = $2`, id, restaurantID, locked)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrDeviceNotFound
	}
	return nil
}
