# Spec: Zero-External WhatsApp Pairing & Management inside OCP Desktop

Status: Ready for implementation (approved architecture; primary-source verified)
Base commit: `5f87967` (`C:\Users\HP\Downloads\ocp`)

---

## 1. Problem statement

WhatsApp pairing in the OCP Electron desktop app currently requires external components: an external browser (`shell.openExternal('http://localhost:8080')` in `DesktopOnboarding.tsx`), an external Evolution GO binary, and external PostgreSQL. Evolution GO is also CGO-only (`chai2010/webp`) so CI does not bundle it, and its license gate calls `https://license.evolutionfoundation.com.br/v1/activate` on startup, returning 503 `LICENSE_REQUIRED` without network activation. The result is that desktop WhatsApp pairing does not work offline or out of the box.

## 2. Context

Verified repository facts at `5f87967`:

- `evolution-go/go.mod:7` requires `github.com/chai2010/webp v1.4.0` (CGO-only). `pkg/sendMessage/service/send_service.go:23,1587` imports `webp.Encode`, `:2838` calls `webp.Decode`. `pkg/whatsmeow/service/whatsmeow.go:21` already uses pure-Go `golang.org/x/image/webp` for decode. `modernc.org/sqlite v1.64.0` is in `go.mod:32` and blank-imported in `cmd/evolution-go/main.go:23`.
- `evolution-go/pkg/config/config.go:144-223` `CreateUsersDB()` / `CreateAuthDB()` hardcode `postgres.Open(dbDSN)` using `POSTGRES_USERS_DB` or `POSTGRES_HOST/PORT/USER/PASSWORD/DB`. `Load()` at `:236-244` fatals on missing PG env and `panicIfEmpty(DATABASE_SAVE_MESSAGES)` / `panicIfEmpty(GLOBAL_API_KEY)`.
- `evolution-go/cmd/evolution-go/main.go:305-331` `initAuthDB()` writes `dbdata/users.db` relative to `os.Executable()` — read-only inside packaged Electron resources. `main.go:374-395` calls `config.Load()`, `cfg.CreateUsersDB()`, `initPostgresAuthDB(cfg)`, `initAuthDB(cfg)`.
- License gate: `evolution-go/pkg/core/c0.go:441-501` `InitializeRuntime` calls `_c4m` → `https://license.evolutionfoundation.com.br/v1/activate` when `_pl87` (GLOBAL_API_KEY) is set; `GateMiddleware` (`:638`) rejects with 503 unless `ValidateContext(rc)` (`:623`) passes, which checks `rc._txz.Load()` and `sha256(rc._kni + rc._z14) == rc.ContextHash()`.
- `evolution-go/pkg/routes/routes.go:62-94`: `GET /health`; admin group `/instance/create`, `/instance/all`, `/instance/info/:instanceId`, `/instance/delete/:instanceId`, `/instance/forcereconnect/:instanceId` (`AuthAdmin`); instance group `/instance/connect`, `/instance/status`, `/instance/qr`, `/instance/pair`, `/instance/disconnect`, `/instance/reconnect`, `/instance/logout` (`Auth`, looks up instance by `apikey` token).
- `evolution-go/pkg/middleware/auth_middleware.go:22-53`: both `Auth` and `AuthAdmin` read the `apikey` header.
- `frontend/electron/main.cjs`: `EVOLUTION_PORT = 8080`, `BOT_PORT = 8090`; `startEvolution()` (`:89-145`) gated on `OCP_ENABLE_WHATSAPP === '1'` (`:1123`), sets unused `DATABASE_URL` (evolution-go ignores it), passes no `cwd` so relative `manager/dist` and `dbdata/users.db` resolve against Electron's CWD; `getSecrets()` (`:178-229`) yields `adminKey`, `otpPepper`, `webhookSecret`, `evolutionKey`, `evolutionInstanceToken`; `installAdminKeyInjection()` (`:329-343`) injects `X-Admin-Key` for 8090; `mainWindow` `will-navigate` / `will-redirect` (`:595-626`) force `shell.openExternal` for non-8090 origins; `getDataDir()` = `app.getPath('userData')/data`; `stopBackend()` (`:532-534`) = `stopBot().then(stopEvolution)`; `restoreData` (`:973-1018`) restarts Evolution when it was running; `trustedSender()` / `handleTrusted()` (`:785-794`).
- `frontend/electron/preload.cjs:5-25` exposes no WhatsApp IPC.
- `frontend/package.json:81-90` `extraResources` only bundles `electron/resources/bot` → `bot` and `dist` → `frontend-dist`.
- `.github/workflows/release.yml:76-164` builds desktop natively on win/mac/linux; Evolution GO is explicitly not bundled due to CGO.
- `frontend/src/components/desktop/DesktopOnboarding.tsx:440-466` case 5 calls `el.openExternal('http://localhost:8080')` / `window.open(...)`; `frontend/src/components/OnboardingWizard.tsx:222-240` also instructs manual Evolution GO at `localhost:8080`.
- `bot/main.go:609-625` configures `http://localhost:8090/webhook/evolution`; `bot/config/config.go:138-141, 191-193` requires `EVOLUTION_API_URL`, `EVOLUTION_API_KEY`, `EVOLUTION_INSTANCE` (`OCP`), `EVOLUTION_INSTANCE_TOKEN`. `startBackend()` in `main.cjs:355-386` already sets these to 127.0.0.1:8080 / `evolutionKey` / `OCP` / `evolutionInstanceToken`.

## 3. Objective

WhatsApp pairing and instance management work 100% inside the OCP Electron desktop app with **zero external things**: no external browser, no external Evolution GO install, no external PostgreSQL, no external license server. Our own React UI drives the bundled headless `evolution-go` engine on `127.0.0.1:8080` via trusted Electron IPC.

## 4. Non-goals

- Hosted/cloud Evolution GO deployment changes (hosted stacks keep PostgreSQL and real license activation).
- Replacing Evolution GO with a different WhatsApp engine or changing the whatsmeow protocol layer.
- Evolution GO's manager SPA (`/manager`) — headless backend only; no manager bundle shipped.
- Removing the AGPL upstream license; OCP must retain attribution/AGPL compliance for the vendored fork.
- Multi-instance WhatsApp management UI (single fixed `OCP` instance is sufficient).
- End-to-end automated WhatsApp QR scan with a real phone (manual oracle only).

## 5. Inputs used

- Approved architecture decisions: Option A standalone local license bypass gated on `OCP_DESKTOP_STANDALONE=1`; our own React UI; `evolution-go` on `127.0.0.1:8080` started/stopped by Electron main.
- Primary-source inspection of files listed in §2.

## 6. Assumptions

1. `OCP_DESKTOP_STANDALONE=1` is set **only** by Electron main in desktop builds/runs, never in hosted deployments (documented and asserted in tests/CI check).
2. `evolution-go` is vendored as a fork inside the OCP repo (`evolution-go/`), so local modifications are ours to make; upstream sync is a separate concern.
3. A pure-Go WebP encoder (`github.com/HugoSmits86/nativewebp` or equivalent pure-Go lib) is acceptable to replace `chai2010/webp`; if none validates, drop WebP encode and fall back to lossless PNG-to-sticker conversion without breaking text/media sending.
4. Desktop is single-user/single-instance and only needs one WhatsApp instance named `OCP` with `token = secrets.evolutionInstanceToken`, created idempotently at startup.
5. `getDataDir()` (`userData/data`) and its `evolution/` subdirectory are writable in packaged apps on all 3 platforms.
6. No WhatsApp external network calls besides WhatsApp's own signaling servers and the bot's local webhook; the license endpoint is never contacted in standalone mode.

## 7. Requirements

### R1 — Pure-Go evolution-go build (CGO_ENABLED=0)
- Remove `github.com/chai2010/webp` from `evolution-go/go.mod` and all imports.
- Replace `webp.Encode` in `pkg/sendMessage/service/send_service.go:1587` with a pure-Go WebP encoder, and `webp.Decode` at `:2838` with `golang.org/x/image/webp` (already used in `pkg/whatsmeow/service/whatsmeow.go:21`).
- `CGO_ENABLED=0 go build ./cmd/evolution-go/` succeeds on win/mac/linux (GOOS matrix check).

### R2 — SQLite-only storage, no PostgreSQL, writable paths
- In `evolution-go/pkg/config/config.go`: when `OCP_DESKTOP_STANDALONE=1`, `CreateUsersDB()` and `CreateAuthDB()` use pure-Go `modernc.org/sqlite` via a path from `OCP_EVOLUTION_DATA_DIR` (or `OCP_EVOLUTION_DB_PATH`), defaulting to `./dbdata` only when not set. Skip `ensureDBExists()` (PG-specific) in standalone mode.
- `Load()` must not fatal on `POSTGRES_*` or `DATABASE_SAVE_MESSAGES` when `OCP_DESKTOP_STANDALONE=1`; `GLOBAL_API_KEY` remains required and is supplied by Electron.
- `cmd/evolution-go/main.go` `initAuthDB()` must honor `OCP_EVOLUTION_DATA_DIR` instead of `filepath.Dir(os.Executable()) + "/dbdata"` (keep existing behavior when env unset), with `_pragma=foreign_keys(1)&_busy_timeout=3000` preserved. `initPostgresAuthDB()` continues to be a no-op when `PostgresAuthDB == ""`.
- `evoPath` CWD is set by Electron to the writable `getDataDir()/evolution` directory so any remaining relative paths (e.g. `manager/dist`, `dbdata`) cannot touch read-only `resources`.

### R3 — Standalone local license bypass (Option A)
- In `evolution-go/pkg/core/c0.go` `InitializeRuntime`, **before** any `_c4m` / `_rh` / `_2s` network or license-file activation branch: when `os.Getenv("OCP_DESKTOP_STANDALONE") == "1"` and `_pl87 != ""`, set `rc._kni = rc._pl87`, `rc._s6a = sha256.Sum256([]byte(rc._kni + rc._z14))`, `rc._txz.Store(true)`, call `ActivateIntegrity(rc)`, skip remote activation and heartbeats, and return early (after `_rs.Store(rc)`).
- No code path in standalone mode may call `https://license.evolutionfoundation.com.br/...` (including heartbeat goroutines).
- When `OCP_DESKTOP_STANDALONE != "1"`, behavior is byte-for-byte unchanged.

### R4 — Electron gateway lifecycle & env correctness
- `frontend/electron/main.cjs` `startEvolution()`:
  - Always start Evolution on desktop (remove the `OCP_ENABLE_WHATSAPP === '1'` opt-in gate at `:1123`; failure to start must log a warning and degrade gracefully rather than crash startup).
  - `cwd: dataDir` where `dataDir = path.join(getDataDir(), 'evolution')`, created with `fs.mkdirSync(dataDir, { recursive: true })`.
  - Set `SERVER_PORT: '8080'`, `OCP_DESKTOP_STANDALONE: '1'`, `OCP_EVOLUTION_DATA_DIR: dataDir`, `GLOBAL_API_KEY: getSecrets().evolutionKey`, `DATABASE_SAVE_MESSAGES: 'true'` (required by `Load()` even in standalone unless R2 relaxes it; set for safety), `GIN_MODE: 'release'`. Remove bogus `DATABASE_URL`.
  - Keep `waitForPort(8080, 10000)` and verify `GET http://127.0.0.1:8080/health` returns 200 before resolving.
  - Idempotent instance creation: after health passes, `POST /instance/create` with admin `apikey: evolutionKey` and body `{"instanceName":"OCP","token":evolutionInstanceToken}` (verify exact field names against `pkg/instance/handler` before coding; ignore "already exists" 409/400 and confirm via `GET /instance/all`). Do not create duplicates on restart.
  - Bind `localhost` only (no 0.0.0.0 exposure).
- `stopEvolution()` terminates child on quit and on `restoreData` restart; single-instance lock already prevents port conflicts.
- `installAdminKeyInjection()` remains for 8090 only — do **not** inject `X-Admin-Key` globally. IPC (R5) injects `apikey` only for specific 8080 calls.

### R5 — Trusted Electron IPC for WhatsApp management
- `frontend/electron/preload.cjs` exposes a scoped `whatsapp` namespace (e.g. `window.electron.whatsapp`), with no generic HTTP/fetch forwarding, no arbitrary URL argument from renderer:
  - `getStatus(): Promise<{ gatewayReady: boolean; instanceState: string; connected: boolean; paired: boolean; webhookUrl: string }>`
  - `getQr(): Promise<{ qrcode: string; code: string } | { qrcode: null; reason: string }>` — calls `GET /instance/qr` with instance `apikey: evolutionInstanceToken`, returns base64 QR data (data URL or raw base64, documented).
  - `pair(phoneNumber: string): Promise<{ ok: boolean; error?: string }>` — validates phone digits, calls `POST /instance/pair` with instance `apikey` and `{"number": <digits>}` (validate against `pkg/instance/handler.Pair`).
  - `connect(): Promise<...>` → `POST /instance/connect`
  - `disconnect(): Promise<...>` → `POST /instance/disconnect`
  - `reconnect(): Promise<...>` → `POST /instance/reconnect`
  - `logout(): Promise<...>` → `DELETE /instance/logout`
  - `forcereconnect(): Promise<...>` → `POST /instance/forcereconnect/OCP` with admin `apikey: evolutionKey`
  - `deleteInstance(): Promise<...>` → `DELETE /instance/delete/OCP` with admin `apikey: evolutionKey`
  - `restartGateway(): Promise<...>` → `stopEvolution()` then `startEvolution()` + ensure instance (optional but useful for recovery).
  - `onStatusChanged(cb)` via `ipcMain` → `webContents.send('whatsapp:status-changed', ...)` polling gateway/instance status every ~3s while gateway is alive, with unsubscribe.
- All handlers in `main.cjs` MUST use `handleTrusted(channel, ...)` (which uses `trustedSender(event)` at `:785-789`) and validate all arguments. No `apikey` is ever returned to the renderer. Only `127.0.0.1:8080` is contacted, with `apikey` attached in main process.
- Export a pure helper module (e.g. `frontend/electron/whatsapp-client.cjs`) for HTTP calls + URL/arg validation so IPC handlers are unit-testable without Electron.

### R6 — React UI replaces external manager/browser
- `frontend/src/components/desktop/DesktopOnboarding.tsx` case 5: remove `openExternal('http://localhost:8080')` / `window.open`; embed our own WhatsApp pairing component with live status, QR image (`<img src="data:image/png;base64,...">` or returned data URL), "Refresh QR", phone pairing form, and "Skip / Connect later".
- Add `frontend/src/components/desktop/WhatsAppSettings.tsx` (or equivalent) reusable in onboarding and a desktop settings/WhatsApp entry point; show connection state, QR, pairing by number, disconnect/reconnect/logout, and clear error states ("gateway starting", "gateway unavailable — retry").
- `frontend/src/components/OnboardingWizard.tsx` step 3 (if used in desktop): remove `http://localhost:8080` / manual Evolution GO instructions so no UI points users to an external browser/manager.
- `frontend/src/main.tsx` tel:/mailto: interception stays unchanged (no `http://localhost:8080` interception needed since no UI navigates there).

### R7 — Bundling & CI (silent checks, no browser)
- `frontend/package.json` `extraResources`: add `{ "from": "electron/resources/evolution-go", "to": "evolution-go" }`.
- `.github/workflows/release.yml` `desktop` job: add native `CGO_ENABLED=0` build of `evolution-go` into `frontend/electron/resources/evolution-go/evolution-go[.exe]` per OS using `actions/setup-go` already present; remove/update the comment at `:149-152` saying Evolution GO is not bundled. Also add a `CGO_ENABLED=0 go build ./cmd/evolution-go/` check for the `evolution-go` module in CI (main or dedicated job).
- CI silent checks must fail the build if: `chai2010/webp` reappears in `evolution-go/go.mod`, `OCP_DESKTOP_STANDALONE=1` appears outside desktop-only code (grep guard), or `localhost:8080` appears in renderer `openExternal`/`window.open` calls.

## 8. Technical decisions

| Decision | Value | Rationale |
| --- | --- | --- |
| License | Option A: `OCP_DESKTOP_STANDALONE=1` local bypass | Approved; zero external license server |
| UI | Own React UI via IPC | Approved; no Evolution manager SPA |
| Gateway | `127.0.0.1:8080`, Electron-managed | Approved; local-only |
| DB | `modernc.org/sqlite` (pure Go) at `userData/data/evolution/evolution.db` and `users.db` | Already in go.mod; writable; no PostgreSQL |
| WebP | Pure-Go encoder replacement (or drop encode) | Enables `CGO_ENABLED=0` cross-platform bundling |
| Secrets | Existing `getSecrets().evolutionKey`, `evolutionInstanceToken` | Bot and gateway share keys; stable instance identity |
| Auth | Main process attaches `apikey`; renderer never sees keys | `AuthAdmin` / `Auth` contract preserved |
| Instance name | `OCP`, token `evolutionInstanceToken` | Matches `startBackend()` `EVOLUTION_INSTANCE` and `EVOLUTION_INSTANCE_TOKEN` |

## 9. UX/UI decisions

- Onboarding step 5 becomes an inline pairing panel: status badge, QR code when pairing is needed, "Refresh QR", optional phone-number pairing input, "Skip for now".
- Settings/page for WhatsApp: shows Connected / Pairing / Disconnected / Gateway unavailable, QR, reconnect/disconnect/logout actions, no external links.
- All network errors surface as actionable inline messages and never open a browser.

## 10. Acceptance criteria (testable)

1. `cd evolution-go && CGO_ENABLED=0 go build ./cmd/evolution-go/` succeeds on Windows, macOS, Linux; no `chai2010/webp` import remains.
2. With `OCP_DESKTOP_STANDALONE=1`, `OCP_EVOLUTION_DATA_DIR=<temp>`, `GLOBAL_API_KEY=test-key`, `SERVER_PORT=18080`, `DATABASE_SAVE_MESSAGES=true`, `evolution-go` starts with **no PostgreSQL**, `GET /health` → 200, `POST /instance/create` → 200/201, `GET /instance/qr` (with instance token) → 200 with base64 QR, and zero outbound HTTP calls to `license.evolutionfoundation.com.br` (verified by blocking egress / mocking HTTP transport in unit test).
3. Without `OCP_DESKTOP_STANDALONE`, license behavior is unchanged (unit test asserts bypass is off).
4. Packaged/dev Electron `main.cjs` spawns `evolution-go` with `cwd = userData/data/evolution`, `OCP_DESKTOP_STANDALONE=1`, `OCP_EVOLUTION_DATA_DIR` set, no `DATABASE_URL`; stops it cleanly on quit; restart after `restoreData` works.
5. `window.electron.whatsapp.*` IPC methods call only `127.0.0.1:8080` with correct `apikey` (admin vs instance), and all handlers reject untrusted senders (`trustedSender`). Renderer never receives any key.
6. No renderer code calls `openExternal` or `window.open` with `localhost:8080`; onboarding step 5 and `OnboardingWizard` step 3 contain no external-manager instructions.
7. Desktop CI artifacts contain `resources/evolution-go/evolution-go[.exe]` for win/mac/linux, built with `CGO_ENABLED=0`.

## 11. Validation plan (local + CI silent, no browser)

- **Go unit tests** (`evolution-go`): `TestStandaloneBypassSkipsRemoteActivation` (assert no HTTP to license host, `ValidateContext` true), `TestStandaloneSQLiteConfig`, `TestNoCGOWebPDependency` (go list -deps check), `TestWebPEncodeRoundTrip` (pure-Go encode/decode).
- **Go integration smoke** (local dev, headless HTTP only): launch `CGO_ENABLED=0` binary with standalone env, `curl` `/health`, `/instance/create`, `/instance/all`, `/instance/status`, `/instance/qr`, `/instance/connect`; assert no PG connection attempted.
- **Node unit tests** (`frontend`): `whatsapp-client.cjs` with mocked `http.request` verifying URL host/port, `apikey` header selection, endpoint paths, arg validation; `preload.cjs` bridge exposes expected channels only.
- **Electron main smoke** (scripted, no browser): start `main.cjs` via `xvfb-run` (Linux) or packaged build with `--headless`-style script calling IPC from a test renderer; assert process spawn env/cwd, port probe, shutdown.
- **Static CI silent checks**: grep guards listed in R7; `npm run build` (Vite/TS typecheck) passes; `CGO_ENABLED=0 go build` in Go job; `electron-builder` artifact check confirms bundled binary exists in built resources.
- **Manual oracle** (documented, not automated): on a desktop build, open in-app WhatsApp panel, scan QR with WhatsApp phone, confirm `connected`, send a test order webhook to `http://localhost:8090/webhook/evolution`.

## 12. Risks

- **WebP encoder fidelity**: pure-Go encoder may differ from libwebp in quality/size; mitigate with round-trip test and graceful fallback if encode fails (sticker send path must not crash).
- **Upstream evolution-go drift**: rebasing fork over upstream may undo standalone patches; mitigate by isolating all changes behind `OCP_DESKTOP_STANDALONE` guards and documenting patch set in a `STANDALONE_PATCHES.md`.
- **AGPL compliance**: vendoring AGPL `evolution-go` into a distributed desktop app requires license/attribution and source availability; confirm with maintainer before release.
- **SQLite concurrency**: whatsmeow + GORM + auth DB on SQLite can hit `database is locked`; mitigate with `_busy_timeout=3000`, `MaxOpenConns` tuning, WAL pragma.
- **License gate integrity hooks**: `ActivateIntegrity(rc)` (called in approved bypass) may spawn heartbeat/verify routines; inspect and ensure no outbound license calls in standalone mode.
- **First-run instance creation race**: bot starts immediately after gateway health and expects `OCP` instance to exist; serialize `ensureInstance()` before `startBackend()`.
- **Port 8080 collision**: existing `probePortFree` skips spawn if busy; with mandatory gateway, show explicit UI error + "Retry gateway" action instead of silent degradation.

## 13. Atomic tasks (dependency-ordered)

Each task is bounded to one agent round.

### T1 — Pure-Go WebP removal/replacement in evolution-go
- **Files**: `evolution-go/go.mod`, `evolution-go/go.sum`, `evolution-go/pkg/sendMessage/service/send_service.go`.
- **Objective**: `CGO_ENABLED=0 go build ./cmd/evolution-go/` succeeds; `chai2010/webp` gone; WebP encode uses pure-Go lib (or documented sticker fallback) and decode uses `golang.org/x/image/webp`.
- **Acceptance**: `CGO_ENABLED=0 go build ./cmd/evolution-go/` passes locally and with `GOOS=windows/darwin/linux`; `go list -deps` contains no `chai2010/webp`; unit round-trip test for encode/decode passes.

### T2 — Standalone SQLite config + writable data dir
- **Files**: `evolution-go/pkg/config/config.go`, `evolution-go/cmd/evolution-go/main.go`.
- **Objective**: `OCP_DESKTOP_STANDALONE=1` uses pure-Go SQLite with `OCP_EVOLUTION_DATA_DIR` for both users DB and auth DB; no `POSTGRES_*`/`DATABASE_SAVE_MESSAGES` fatal in standalone.
- **Acceptance**: Standalone launch with only `OCP_DESKTOP_STANDALONE=1`, `OCP_EVOLUTION_DATA_DIR=<tmp>`, `GLOBAL_API_KEY`, `SERVER_PORT` reaches `/health` 200 with no PostgreSQL; non-standalone config tests unchanged; `_pragma=foreign_keys(1)&_busy_timeout=3000` preserved.

### T3 — Standalone local license bypass
- **Files**: `evolution-go/pkg/core/c0.go`, new `evolution-go/pkg/core/c0_standalone_test.go`.
- **Objective**: `InitializeRuntime` bypasses `_c4m`/remote activation/heartbeats when `OCP_DESKTOP_STANDALONE=1`, setting `_kni`, `_s6a`, `_txz`, and `ActivateIntegrity(rc)` per approved decision.
- **Acceptance**: Unit test with HTTP transport blocked asserts `ValidateContext(rc)` true and zero license-host requests; gate middleware allows `/instance/*`; non-standalone path untouched.

### T4 — Standalone Go integration smoke test
- **Files**: `evolution-go/pkg/core/standalone_integration_test.go` (or `scripts/test-evolution-standalone.sh`).
- **Objective**: Automated headless proof of zero-external startup + admin/instance API flow.
- **Acceptance**: Starts binary with standalone env; `/health`, `/instance/create`, `/instance/all`, `/instance/status`, `/instance/qr` all succeed over loopback; no PG env; no license egress.

### T5 — Electron gateway lifecycle & env fix
- **Files**: `frontend/electron/main.cjs`.
- **Objective**: Always start bundled Evolution on desktop; correct env (`SERVER_PORT=8080`, `OCP_DESKTOP_STANDALONE=1`, `OCP_EVOLUTION_DATA_DIR`, `GLOBAL_API_KEY`, `DATABASE_SAVE_MESSAGES=true`, `GIN_MODE=release`), `cwd = getDataDir()/evolution`, remove `DATABASE_URL`, remove `OCP_ENABLE_WHATSAPP` gate, health-check, idempotent `ensureInstance('OCP', evolutionInstanceToken)`, clean stop on quit/restore.
- **Acceptance**: Spawn record asserted in test harness; restart does not duplicate `OCP` instance; main window startup not blocked if gateway missing; `stopEvolution()` kills child within 5s.

### T6 — Trusted WhatsApp IPC client + preload bridge
- **Files**: `frontend/electron/whatsapp-client.cjs` (new), `frontend/electron/main.cjs` (`registerIPC`), `frontend/electron/preload.cjs`, `frontend/electron/whatsapp-client.test.cjs` (new).
- **Objective**: Scoped IPC methods for status/QR/pair/connect/disconnect/reconnect/logout/forcereconnect/delete/restart + status change events, all via `handleTrusted`, correct `apikey` per endpoint, no key exposure to renderer.
- **Acceptance**: Node unit tests pass for URL/host, headers, endpoints, phone validation; untrusted-sender calls return `denied`; preload exposes only declared `whatsapp` methods.

### T7 — React WhatsApp pairing UI
- **Files**: `frontend/src/components/desktop/WhatsAppPanel.tsx` (new), `frontend/src/components/desktop/DesktopOnboarding.tsx`, `frontend/src/components/OnboardingWizard.tsx`, `frontend/src/lib/desktop.ts` (typed bridge if present).
- **Objective**: In-app QR display, status polling, phone pairing, connect/disconnect/reconnect/logout, error/retry states; remove all `openExternal('http://localhost:8080')` and manual-manager instructions.
- **Acceptance**: No `localhost:8080` in renderer `openExternal`/`window.open`; `npm run build` / `tsc --noEmit` passes; UI renders QR from IPC `getQr()` with no external navigation.

### T8 — Bundle + CI desktop matrix & silent guards
- **Files**: `frontend/package.json`, `.github/workflows/release.yml`, `docs/` note on AGPL + standalone patches (optional but recommended).
- **Objective**: Bundle `evolution-go` binary in `extraResources` and build it natively with `CGO_ENABLED=0` in desktop CI; add silent grep guards and remove stale comments.
- **Acceptance**: Desktop matrix jobs produce `resources/evolution-go/evolution-go[.exe]`; guards fail on `chai2010/webp` or `OCP_DESKTOP_STANDALONE=1` outside desktop scope or renderer `localhost:8080` external links; `npm run build` passes.

### T9 — End-to-end desktop verification (no browser)
- **Files**: `docs/DESKTOP_WHATSAPP.md` (runbook), test scripts as needed.
- **Objective**: Full scripted verification of packaged/dev desktop app: gateway starts, IPC returns QR, no external processes/browser/windows, shutdown clean, `restoreData` restart works.
- **Acceptance**: Acceptance criteria §10 items 1–7 all verified; manual oracle documented for real phone scan; risk items reviewed.

---

## 14. Auto-forecast

- `estimated_scope`: `large`
- `affected_files`: ~20 files across `evolution-go/` (go.mod, config, main, core, send service, tests), `frontend/electron/` (main.cjs, preload.cjs, new whatsapp-client.cjs + tests), `frontend/src/components/desktop/` (new WhatsAppPanel, DesktopOnboarding), `frontend/src/components/OnboardingWizard.tsx`, `frontend/package.json`, `.github/workflows/release.yml`, docs.
- `suggested_phases`:
  1. Foundation (T1–T4): standalone pure-Go evolution-go engine.
  2. Bundle & lifecycle (T5, T8 partially): Electron spawn + CI bundling.
  3. IPC (T6): trusted bridge.
  4. UI (T7): React pairing panel.
  5. Verification (T9): silent CI checks + manual oracle.

---

## 15. Task Contract

- **objective**: WhatsApp pairing/management works 100% inside OCP Electron desktop with zero external browser, Evolution GO install, PostgreSQL, or license server.
- **success_criteria**: §10 items 1–7; all atomic tasks T1–T9 acceptance criteria satisfied.
- **non_goals**: Hosted Evolution GO changes, Evolution manager SPA, multi-instance UI, AGPL removal, real-phone E2E automation.
- **assumptions**: §6 items 1–6.
- **open_questions**: Confirm exact JSON field names for `POST /instance/create` and `POST /instance/pair` in `evolution-go/pkg/instance/handler` at implementation time (T5/T6); confirm choice of pure-Go WebP encoder package vs sticker-encode fallback (T1).
- **accepted_tradeoffs**: Local license bypass gated on env var; single fixed `OCP` instance; pure-Go WebP may have slightly different compression than libwebp; AGPL source-availability obligation for distributed desktop builds.
- **validation**: §11 (Go unit + integration smoke, Node unit, Electron main smoke, static CI silent checks, documented manual phone scan).
- **ask_abort_triggers**: If standalone bypass cannot disable all outbound license calls/heartbeats; if no pure-Go WebP strategy passes round-trip tests without breaking sticker sending; if packaged `userData/data/evolution` is not writable on a target OS; if hosted deployments could ever inherit `OCP_DESKTOP_STANDALONE=1`.

## 16. Result Contract

- **status**: `pass` (spec authored; no implementation performed)
- **summary**: Detailed spec with 9 dependency-ordered atomic tasks, testable acceptance criteria, validation plan, and auto-forecast for zero-external desktop WhatsApp pairing.
- **artifacts**: `SPEC_DESKTOP_WHATSAPP_ZERO_EXTERNAL.md`
- **next_recommended**: `lead` to review scope estimate (`large`) and delegate T1–T4 (foundation) to `developer` first.
- **risks**: §12 (WebP fidelity, upstream drift, AGPL compliance, SQLite locking, license integrity hooks, first-run race, port 8080 collision).
- **skill_resolution**: No `Skill Resolution` block present; fallback to global `<available_skills>` — none loaded (spec authoring only; no contract/security/doc/test implementation change yet).
