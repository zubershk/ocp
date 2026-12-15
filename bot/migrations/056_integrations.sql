-- ============================================================
-- 056_integrations.sql
-- Phase 5/6 foundations: integration inbox (idempotent channel
-- ingestion with dead-letter handling) and reporting read model.
-- ============================================================

CREATE TABLE IF NOT EXISTS integration_inbox (
    id           BIGSERIAL PRIMARY KEY,
    channel      TEXT NOT NULL,
    external_id  TEXT NOT NULL,
    payload      JSONB NOT NULL,
    status       TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received','processed','failed','dead')),
    attempts     INT NOT NULL DEFAULT 0,
    last_error   TEXT,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    processed_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_integration_inbox_channel_ext ON integration_inbox(channel, external_id);
CREATE INDEX IF NOT EXISTS idx_integration_inbox_status ON integration_inbox(channel, status, id);

CREATE TABLE IF NOT EXISTS sales_daily (
    restaurant_id   INT NOT NULL,
    outlet_id       INT NOT NULL DEFAULT 0,
    day             DATE NOT NULL,
    orders_count    INT NOT NULL DEFAULT 0,
    gross_paise     BIGINT NOT NULL DEFAULT 0,
    payments_paise  BIGINT NOT NULL DEFAULT 0,
    refunds_paise   BIGINT NOT NULL DEFAULT 0,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (restaurant_id, outlet_id, day)
);

COMMENT ON TABLE integration_inbox IS 'Idempotent ingestion inbox for external channels (aggregators, payments, WhatsApp)';
COMMENT ON TABLE sales_daily IS 'Reporting read model refreshed from orders/order_payments';
