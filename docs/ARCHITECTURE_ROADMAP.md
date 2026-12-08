# OCP Architecture Roadmap (Petpooja-class evolution)

Status key: ✅ implemented in working tree (uncommitted) · 🚧 foundation only · ⏳ planned

## Phase 0 — Stabilize
- ✅ `scripts/check-electron-ipc.mjs` — preload↔main IPC parity check.
- ✅ `.github/workflows/desktop-smoke.yml` — nightly/tag packaged-app boot smoke
  (build bot → electron-builder `--dir` → launch → poll `:8090/health` → clean quit).
- SQLite dialect divergence list (allowed desktop differences): no `LISTEN/NOTIFY`
  pubsub (in-process only), no advisory locks (in-process phone locks), row locks are
  no-ops under the single-connection SQLite driver. New PG-only features need an
  explicit desktop fallback decision.

## Phase 1 — Modular monolith + outbox + versioned API ✅ foundation
- `domain_events` outbox (migration 055) with `RecordDomainEventTx` wired into
  order status changes (same-tx) and sync application.
- `/api/v1` alias group mirrors menu/config + sync surface; `/api/*` unchanged.
- Module boundaries remain package-level (`services` domains); OpenAPI generation
  and a CI contract-diff check are still ⏳.

## Phase 2 — Offline-first sync 🟡 foundation
- Server: `sync_ops` ledger (unique `(device_id, op_id)` dedupe), `ApplySyncBatch`
  delegating `order.create`/`payment.record`/status ops to the existing POS
  services (money re-validated server-side), domain-event pull with cursor.
- Client: `frontend/src/services/posSync.ts` — pairing, persistent outbox queue,
  idempotent flush, heartbeat. **Not yet wired into POS checkout** (POS still
  requires a live bot); wiring + offline UX (banner, queue depth, exception
  queue) is the remaining Phase 2 work.
- Rollout gate: per-tenant `offline_sync` feature flag (default off).

## Phase 3 — Frontend split 🟡 foundation
- KDS station board at `/pos/kds` (realtime order columns, polling fallback).
- Full split into separately-built `apps/*` bundles + Android shell: ⏳
  (POS/Admin/landing remain one SPA; desktop boots to `/admin`, web `/` is the
  marketing landing).

## Phase 4 — Device fleet ✅ foundation
- `devices` + `pairing_codes` (migration 055): admin-issued 10-minute pairing
  codes, per-device tokens (hashed at rest, restaurant+outlet scoped),
  heartbeat with catalog-version reporting, revoke + remote lock.
- Admin API: `POST /admin/devices/pairing`, `GET /admin/devices`,
  `POST /admin/devices/:id/revoke|lock`.
- OTA rings / skew dashboard: ⏳ (electron-builder publisher channels exist;
  fleet dashboard does not yet).

## Phase 5 — Integrations hub 🟡 foundation
- `integration_inbox` (migration 056): idempotent `(channel, external_id)` ingestion,
  dead-letter status/attempts, admin diagnostics via `ListInbox`.
- `POST /webhook/integrations/:channel`: per-channel HMAC-SHA256
  (`INTEGRATION_<CHANNEL>_SECRET`, fail-closed when unset), 1 MB body cap, 202 + dedupe.
- Channel adapters (aggregators/payments), Tally export: ⏳ behind this inbox.

## Phase 6 — Scale-out triggers 🟡 foundation
- `feature_flags` table + admin API (`GET/PUT /admin/feature-flags`) for staged rollouts.
- `sales_daily` read model (migration 056) + `RefreshDailySales` recompute job function.
- Redis pubsub / service carve-outs: ⏳ trigger-based (instances > 3, SSE > 5k, sync > 500 ops/min).

## Release readiness notes (2026-12-08)
- Migrations live in **two dirs that must stay byte-identical**: `bot/migrations`
  (hosted/Postgres, filesystem) and `bot/database/migrations` (embedded for
  desktop/SQLite). `validate_infra` now enforces parity in CI — a file added to
  only one dir silently never runs in the other mode.
- `feature_flags` (migration 021, organization-level) and
  `restaurant_feature_flags` (migration 055, tenant-level) are distinct tables
  by design; do not merge them.
- Code signing in `release.yml` is secret-gated (`WINDOWS_CSC_LINK`,
  `MAC_CSC_LINK`, `APPLE_*`); without secrets, builds remain unsigned as before.
- Verified locally: fresh SQLite boot with all migrations incl. 055/056,
  pairing/sync/webhook flows end-to-end, packaged exe launch + `/health`.

## Decisions needed
1. Android tablet POS priority vs Electron-only.
2. First aggregator + payment gateway for Phase 5 adapters.
3. Franchise hierarchy depth (multi-brand) vs single-brand multi-outlet.
