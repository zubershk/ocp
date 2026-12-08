-- ============================================================
-- 055_platform_sync.sql
-- Phase 1/2/4 foundations: domain-event outbox, paired devices,
-- idempotent offline sync ops, and per-tenant feature flags.
-- ============================================================

CREATE TABLE IF NOT EXISTS domain_events (
    id             BIGSERIAL PRIMARY KEY,
    restaurant_id  INT NOT NULL,
    outlet_id      INT NOT NULL DEFAULT 0,
    aggregate_type TEXT NOT NULL,
    aggregate_id   TEXT NOT NULL,
    event_type     TEXT NOT NULL,
    payload        JSONB,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_domain_events_tenant_id ON domain_events(restaurant_id, id);

CREATE TABLE IF NOT EXISTS devices (
    id                BIGSERIAL PRIMARY KEY,
    restaurant_id     INT NOT NULL,
    outlet_id         INT NOT NULL DEFAULT 0,
    name              TEXT NOT NULL DEFAULT '',
    token_hash        TEXT NOT NULL UNIQUE,
    status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    locked            BOOLEAN NOT NULL DEFAULT false,
    catalog_version   BIGINT NOT NULL DEFAULT 0,
    last_heartbeat_at TIMESTAMPTZ,
    revoked_at        TIMESTAMPTZ,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_devices_tenant ON devices(restaurant_id, outlet_id);

CREATE TABLE IF NOT EXISTS pairing_codes (
    id            BIGSERIAL PRIMARY KEY,
    code_hash     TEXT NOT NULL UNIQUE,
    restaurant_id INT NOT NULL,
    outlet_id     INT NOT NULL DEFAULT 0,
    expires_at    TIMESTAMPTZ NOT NULL,
    used_at       TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sync_ops (
    id            BIGSERIAL PRIMARY KEY,
    op_id         TEXT NOT NULL,
    device_id     BIGINT NOT NULL,
    restaurant_id INT NOT NULL,
    outlet_id     INT NOT NULL DEFAULT 0,
    op_type       TEXT NOT NULL,
    seq           BIGINT NOT NULL DEFAULT 0,
    status        TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing','applied','rejected','duplicate')),
    result        JSONB,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sync_ops_device_op ON sync_ops(device_id, op_id);

-- NOTE: named restaurant_feature_flags — migration 021 already owns the
-- org-level `feature_flags` table; CREATE TABLE IF NOT EXISTS on that name
-- would silently no-op and break every query below.
CREATE TABLE IF NOT EXISTS restaurant_feature_flags (
    restaurant_id INT NOT NULL,
    flag_key      TEXT NOT NULL,
    enabled       BOOLEAN NOT NULL DEFAULT false,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (restaurant_id, flag_key)
);

COMMENT ON TABLE domain_events IS 'Transactional outbox: machine-facing domain events pulled by sync clients';
COMMENT ON TABLE sync_ops IS 'Idempotent offline sync operations applied per device (op_id dedupe)';
COMMENT ON TABLE devices IS 'Paired POS/sync devices scoped to restaurant+outlet';
