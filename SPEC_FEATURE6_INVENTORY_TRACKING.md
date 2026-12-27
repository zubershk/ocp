# Feature 6: Inventory Tracking — Implementation Specification

**Status:** Spec only (no implementation)
**Repository:** C:\Users\HP\Downloads\ocp
**Owner:** specifier -> developer (on approval)
**Estimated scope:** medium (~300-450 lines across backend + frontend)
**Affected files:** ~12 files
**Suggested phases:** 5 (see Atomic Tasks below)

---

## Problem Statement

Menu items have no stock quantity tracking. Admins cannot see current inventory levels, cannot adjust stock, and cannot identify low-stock or out-of-stock items from the admin dashboard. This feature adds a `stock_quantity` column to `menu_items`, exposes stock management via backend admin API, and provides a frontend inventory management page.

---

## Context

### Existing files and patterns (read for this spec)

| Area | File | Key lines / notes |
|------|------|-------------------|
| MenuItem model | `bot/models/models.go:19-45` | Struct has ID..UpdatedAt, NO `stock_quantity` |
| menu_items table | `bot/database/migrations/001_initial_schema.sql:13-25` | Columns: id, category_id, name, description, price, image_url, available, sort_order, active, created_at, updated_at. NO stock column |
| Migration runner | `bot/database/migrate.go` | Embeds `bot/database/migrations/*.sql`; filesystem candidates `migrations` / `bot/migrations`; sorted by name; tracked in `schema_migrations` table |
| Parallel migration dir | `bot/migrations/` | Must be byte-identical to `bot/database/migrations/` (validated by `bot/scripts/validate_infra/main.go`) |
| Latest migration | `bot/database/migrations/057_fix_bot_message_newlines.sql` | Next number: **058** |
| Menu service | `bot/services/menu_service.go` | `MenuService` struct; methods use `services.ResolveRestaurant(restaurantID)` for tenant scoping |
| Admin handler | `bot/admin/admin_handler.go` | `AdminHandler` with `menuService` field; `CreateMenuItem`/`UpdateMenuItem`/`DeleteMenuItem`/`GetMenu` patterns; `auditLog()` helper; `safeError()` helper |
| Admin routes | `bot/main.go:348-370` | `adminGroup` with `RequireAdminKey()`, `TenantMiddleware()`, `InvalidatePublicCacheOnWrite()`; menu CRUD at lines 367-370 |
| Frontend catalog page | `frontend/src/pages/AdminCatalog.tsx` | Pattern for admin tables, modals, mutations, CSV export, `adminFetch` |
| Frontend API client | `frontend/src/services/api.ts` | `adminFetch(path, options)` sends `X-Admin-Key` header; `apiGet` for unauthenticated GET |
| Frontend menu service | `frontend/src/services/menuService.ts` | Public menu service; admin calls use `adminFetch` directly in pages |
| App routes | `frontend/src/App.tsx` | Lazy-loaded admin routes; `/admin/catalog` at line 251 |
| Admin nav | `frontend/src/components/layout/AdminSubNav.tsx` | `items` array at line 7 with `to`, `label`, `icon`, `group`, `roles` |
| Locales | `frontend/src/locales/{en,hi,ta}/index.ts` | `admin:` section at en:97, hi:97, ta:99 |

### Existing endpoint pattern (menu CRUD, `bot/main.go:367-370`)
```go
adminGroup.GET("/menu", adminHandler.GetMenu)
adminGroup.POST("/menu", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("menu.update"), adminHandler.CreateMenuItem)
adminGroup.PUT("/menu/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("menu.update"), adminHandler.UpdateMenuItem)
adminGroup.DELETE("/menu/:id", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("menu.update"), adminHandler.DeleteMenuItem)
```

---

## Objective

Add stock quantity tracking to menu items so restaurant admins can:
1. View current stock levels for all menu items in a dashboard
2. Adjust stock (increase / decrease / set to a value)
3. Filter to low-stock items
4. Visually distinguish out-of-stock items
5. Export a stock report CSV

Deliverables: DB migration + model field + 3 backend API endpoints + service methods + frontend page + route + nav item + locale keys.

---

## Non-goals

- Automatic stock deduction when orders are placed (future feature)
- Stock-level alerts / notifications (email, WhatsApp, in-app)
- Multi-outlet / multi-location stock tracking
- Stock adjustment history beyond the existing `admin_audit_log`
- Public (customer-facing) stock display

---

## Inputs used

- `bot/models/models.go` (MenuItem struct)
- `bot/database/migrations/001_initial_schema.sql` (menu_items table)
- `bot/database/migrations/057_fix_bot_message_newlines.sql` (migration format reference; next = 058)
- `bot/database/migrate.go` (migration runner; both `bot/migrations/` and `bot/database/migrations/` must stay in sync)
- `bot/services/menu_service.go` (service method patterns; `ResolveRestaurant`)
- `bot/admin/admin_handler.go` (handler patterns; `auditLog`, `safeError`, `RequireRole`)
- `bot/main.go:348-370` (admin route registration)
- `frontend/src/pages/AdminCatalog.tsx` (frontend admin page patterns)
- `frontend/src/services/api.ts` (`adminFetch`, `getAdminKey`)
- `frontend/src/services/menuService.ts` (where stock API functions are added)
- `frontend/src/App.tsx` (route registration)
- `frontend/src/components/layout/AdminSubNav.tsx` (nav item registration)
- `frontend/src/locales/{en,hi,ta}/index.ts` (locale keys)

---

## Assumptions

1. Migration number `058` is next after `057`.
2. The migration SQL must be created in **both** `bot/database/migrations/` and `bot/migrations/` and kept byte-identical (validated by `validate_infra`).
3. `stock_quantity` is `INT NOT NULL DEFAULT 0`; negative values are rejected by the API.
4. All stock endpoints are tenant-scoped via `services.ResolveRestaurant(c.GetInt("restaurantID"))` (same pattern as existing menu CRUD).
5. Stock endpoints require `RequireRole("owner", "manager")` (same as `CreateMenuItem`/`UpdateMenuItem`/`DeleteMenuItem`).
6. Default low-stock threshold is `5`, overridable via `?threshold=N` query param.
7. `PUT /admin/menu/:id/stock` sets an **absolute** stock quantity. The frontend computes increase/decrease locally and sends the resulting absolute value.
8. Existing `GET /admin/menu` will include `stock_quantity` in its response once the service query scans the new column (needed for the dashboard "all items" view).
9. Frontend validation commands run with `npx.cmd` (Windows) as specified in the acceptance criteria.

---

## Requirements

### R1 — Database migration
Create migration `058_add_stock_quantity_to_menu_items.sql` that adds:
```sql
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS stock_quantity INT NOT NULL DEFAULT 0;
```
Add an index for low-stock queries:
```sql
CREATE INDEX IF NOT EXISTS idx_menu_items_stock_quantity ON menu_items(stock_quantity);
```
File must exist in both `bot/database/migrations/` and `bot/migrations/` (byte-identical).

### R2 — MenuItem model
Add field to `bot/models/models.go`:
```go
StockQuantity int `json:"stock_quantity"`
```
Placed after `Active` (before `CreatedAt`) to match the column order, or at end of the scalar fields. JSON tag `stock_quantity`.

### R3 — Backend service methods (in `bot/services/menu_service.go`)
Add to `MenuService`:
- `GetItemStock(itemID, restaurantID int) (int, error)` — returns `stock_quantity` for one item, tenant-scoped. Returns `sql.ErrNoRows` if not found.
- `SetItemStock(itemID, restaurantID, stockQuantity int) error` — updates `stock_quantity`, tenant-scoped. Returns `sql.ErrNoRows` if no rows affected.
- `GetLowStockItems(restaurantID, threshold int) ([]models.MenuItem, error)` — returns items where `stock_quantity <= $2`, ordered by `stock_quantity ASC, name`, tenant-scoped. Includes `stock_quantity` in the SELECT.

Also update existing admin-facing queries to scan `stock_quantity` so `GET /admin/menu` returns it:
- `GetAllMenuItemsWithOptionsFor` SELECT list
- `GetItemByID` SELECT list (and its Scan)

Do **not** add `stock_quantity` to `websiteItemColumns` / `scanWebsiteItem` (public customer-facing API stays unchanged).

### R4 — Backend handler methods (in `bot/admin/admin_handler.go`)
Add to `AdminHandler`:
- `GetMenuItemStock(c *gin.Context)` — GET `/admin/menu/:id/stock`
- `UpdateMenuItemStock(c *gin.Context)` — PUT `/admin/menu/:id/stock`
- `GetLowStockMenuItems(c *gin.Context)` — GET `/admin/menu/low-stock`

Each handler:
- Parses `:id` via `strconv.Atoi`; 400 on invalid
- Resolves restaurant via `services.ResolveRestaurant(c.GetInt("restaurantID"))`
- Calls the corresponding service method
- On `sql.ErrNoRows`: 404 `{"error": "item not found"}`
- On other error: 500 `{"error": safeError(err)}`
- Calls `auditLog(c, ...)` on successful write (PUT)
- Validates `stock_quantity >= 0` in PUT body; 400 on negative or non-integer

PUT request body:
```json
{ "stock_quantity": 100 }
```

GET `/admin/menu/:id/stock` response:
```json
{ "item_id": 123, "stock_quantity": 50 }
```

PUT `/admin/menu/:id/stock` response:
```json
{ "ok": true, "item_id": 123, "stock_quantity": 100 }
```

GET `/admin/menu/low-stock` response:
```json
{ "items": [ { "id":..., "name":..., "stock_quantity":..., ... } ], "threshold": 5 }
```

### R5 — Backend routes (in `bot/main.go`)
Register under `adminGroup` (after existing menu routes at line 370):
```go
adminGroup.GET("/menu/:id/stock", adminHandler.RequireRole("owner", "manager"), adminHandler.GetMenuItemStock)
adminGroup.PUT("/menu/:id/stock", adminHandler.RequireRole("owner", "manager"), adminHandler.RequirePermission("menu.update"), adminHandler.UpdateMenuItemStock)
adminGroup.GET("/menu/low-stock", adminHandler.RequireRole("owner", "manager"), adminHandler.GetLowStockMenuItems)
```

### R6 — Frontend stock API functions
Add to `frontend/src/services/menuService.ts` (or a new `inventoryService.ts`; spec chooses `menuService.ts` to keep menu-related admin calls together):

Types:
```ts
interface StockItem {
  id: number
  name: string
  stock_quantity: number
  category_id?: number
  price?: number
  available?: boolean
  image_url?: string
}
interface StockUpdate {
  stock_quantity: number
}
```

Functions:
- `getItemStock(itemId: number): Promise<{ item_id: number; stock_quantity: number }>` — `adminFetch(`/admin/menu/${itemId}/stock`)`
- `updateItemStock(itemId: number, stockQuantity: number): Promise<{ ok: boolean; item_id: number; stock_quantity: number }>` — `adminFetch(`/admin/menu/${itemId}/stock`, { method: 'PUT', body: JSON.stringify({ stock_quantity }) })`
- `getLowStockItems(threshold?: number): Promise<{ items: StockItem[]; threshold: number }>` — `adminFetch(`/admin/menu/low-stock?threshold=${threshold ?? 5}`)`

### R7 — Frontend page: `frontend/src/pages/AdminInventory.tsx`
New page component with:
- **Stock dashboard**: table/grid of all menu items with current stock levels (fetch via existing `GET /admin/menu` which now includes `stock_quantity`, or via a dedicated all-items query — spec uses existing admin menu endpoint)
- **Color-coded stock status badge**:
  - `stock_quantity == 0` → out-of-stock (red/destructive)
  - `0 < stock_quantity <= threshold` → low-stock (amber/warning)
  - `stock_quantity > threshold` → in-stock (green/default)
- **Stock adjustment modal**: triggered per item; three modes — Increase (add N), Decrease (subtract N, clamped at 0), Set to specific value; submits via `updateItemStock`
- **Low stock filter toggle**: when on, shows only items where `stock_quantity <= threshold` (uses `getLowStockItems`)
- **Search by item name**: client-side filter over item name
- **Export stock report CSV**: columns id, name, category, stock_quantity, status, price
- Default threshold constant `5` (matching backend)
- Uses `adminFetch`, `useToast`, `useQueryClient` (same patterns as `AdminCatalog.tsx`)
- Type `MenuItem` extended with `stock_quantity?: number`

### R8 — Frontend route
Add to `frontend/src/App.tsx`:
```tsx
const AdminInventory = lazy(() => import('./pages/AdminInventory'));
...
<Route path="/admin/inventory" element={<AdminSuspense><AdminPageShell><AdminInventory /></AdminPageShell></AdminSuspense>} />
```
Placed near `/admin/catalog` route (line 251).

### R9 — Frontend nav item
Add to `frontend/src/components/layout/AdminSubNav.tsx` `items` array (in the Catalog group, after `/admin/catalog`):
```ts
{ to: '/admin/inventory', label: 'Inventory', icon: Package, group: 'Catalog', roles: ['owner', 'manager', 'viewer'] },
```
Icon: `Package` (already imported in AdminSubNav). If `Package` is already used by Combos/Packs, any available inventory-appropriate icon from the existing import list is acceptable.

### R10 — Locale keys
Add an `inventory` section to `frontend/src/locales/en/index.ts` (source of truth), then mirror in `hi/index.ts` and `ta/index.ts`:

English (source):
```ts
inventory: {
  title: 'Inventory',
  subtitle: 'Track and manage stock levels for menu items.',
  stock: 'Stock',
  inStock: 'In Stock',
  lowStock: 'Low Stock',
  outOfStock: 'Out of Stock',
  threshold: 'Low stock threshold',
  adjustStock: 'Adjust Stock',
  increase: 'Increase',
  decrease: 'Decrease',
  setTo: 'Set to',
  quantity: 'Quantity',
  newQuantity: 'New quantity',
  update: 'Update',
  cancel: 'Cancel',
  search: 'Search items...',
  lowStockOnly: 'Low stock only',
  export: 'Export CSV',
  noItems: 'No menu items found.',
  stockUpdated: 'Stock updated successfully.',
  stockUpdateFailed: 'Failed to update stock.',
  failedToLoad: 'Failed to load inventory.',
},
```

---

## Technical decisions

| Decision | Rationale |
|----------|-----------|
| `stock_quantity INT NOT NULL DEFAULT 0` | Existing items start at 0; no NULL handling needed; matches spec |
| Migration in both `bot/migrations/` and `bot/database/migrations/` | `validate_infra` requires byte-identical parity; migrate.go reads filesystem `bot/migrations/` first |
| PUT sets absolute quantity | Simplest contract (`{ stock_quantity: number }`); frontend computes increase/decrease locally |
| Tenant-scoped via `ResolveRestaurant` | Consistent with all existing admin menu endpoints |
| `RequireRole("owner", "manager")` for stock | Same as existing menu write routes |
| Existing `GET /admin/menu` returns `stock_quantity` | Avoids a 4th endpoint; dashboard can use one call for all items |
| Low-stock default threshold = 5 | Per spec |
| Audit log on stock write | Consistent with `UpdateMenuItem` audit pattern |
| Frontend stock functions in `menuService.ts` | Per spec option; keeps menu-related admin API together |

---

## UX/UI decisions

- Stock status badge colors: green (in-stock), amber (low-stock), red/destructive (out-of-stock)
- Adjustment modal: numeric input with min=0; Increase/Decrease/Set radio or tabs; preview of resulting quantity
- Low-stock filter toggle persists in component state (not URL) for simplicity
- CSV export filename: `inventory-report.csv`
- Empty state when no items match filters
- Loading and error states with toasts

---

## Acceptance criteria

1. `go build ./...` passes from `bot/`
2. `go vet ./...` passes from `bot/`
3. `npx.cmd tsc -b` passes from `frontend/`
4. `npx.cmd --yes oxlint --no-ignore src` passes with 0 warnings from `frontend/`
5. Stock levels display correctly for each menu item in AdminInventory
6. Stock adjustment works (increase / decrease / set to specific value)
7. Low stock filter works (shows only items at or below threshold)
8. Out-of-stock items (stock_quantity == 0) are visually distinct (red badge)
9. Migration applies cleanly (`stock_quantity` column present with default 0)
10. API returns 400 for negative stock_quantity; 404 for unknown item id

---

## Validation plan

| Command | Directory | Purpose |
|---------|-----------|---------|
| `go build ./...` | `bot/` | Backend compiles (migration, model, service, handler, routes) |
| `go vet ./...` | `bot/` | Backend static analysis |
| `npx.cmd tsc -b` | `frontend/` | Frontend type-check |
| `npx.cmd --yes oxlint --no-ignore src` | `frontend/` | Frontend lint, 0 warnings |
| Manual: apply migration 058 against a test DB | `bot/` | Verify `stock_quantity` column exists |
| Manual: hit `GET /admin/menu/low-stock?threshold=5` | Backend | Verify low-stock list |
| Manual: `PUT /admin/menu/:id/stock` with `{ "stock_quantity": 0 }` | Backend | Verify out-of-stock |
| Manual: `PUT /admin/menu/:id/stock` with `{ "stock_quantity": -1 }` | Backend | Verify 400 rejection |

---

## Risks

| Risk | Mitigation |
|------|------------|
| Migration 058 not applied to both dirs → validate_infra fails | Create identical file in `bot/migrations/` and `bot/database/migrations/` |
| `stock_quantity` not scanned in `GetItemByID` / `GetAllMenuItemsWithOptionsFor` → dashboard shows 0/null | Add column to both SELECT and Scan lists |
| Frontend `stock_quantity` missing from MenuItem type → tsc error | Add `stock_quantity?: number` to AdminInventory's MenuItem interface |
| Negative stock sent to API → invalid state | Backend validates `stock_quantity >= 0`, returns 400 |
| oxlint flags unused imports/vars in new page | Follow existing AdminCatalog import discipline; run lint as validation |

---

## Atomic tasks / vertical slices

### Phase 1: Backend — Database + Model
- **T1.1** Create migration `058_add_stock_quantity_to_menu_items.sql` in `bot/database/migrations/` and `bot/migrations/` (ALTER TABLE + index).
- **T1.2** Add `StockQuantity int \`json:"stock_quantity"\`` to `MenuItem` in `bot/models/models.go`.
- **T1.3** Update `GetAllMenuItemsWithOptionsFor` and `GetItemByID` in `bot/services/menu_service.go` to SELECT and scan `stock_quantity`.

**Validation:** `go build ./...` and `go vet ./...` from `bot/`.

### Phase 2: Backend — Service + Handler + Routes
- **T2.1** Add service methods `GetItemStock`, `SetItemStock`, `GetLowStockItems` to `MenuService` in `bot/services/menu_service.go`.
- **T2.2** Add handler methods `GetMenuItemStock`, `UpdateMenuItemStock`, `GetLowStockMenuItems` to `AdminHandler` in `bot/admin/admin_handler.go` (with validation, 404/400 handling, audit log).
- **T2.3** Register the 3 routes in `bot/main.go` under `adminGroup`.

**Validation:** `go build ./...` and `go vet ./...` from `bot/`.

### Phase 3: Frontend — API + Types
- **T3.1** Add stock API functions (`getItemStock`, `updateItemStock`, `getLowStockItems`) and `StockItem` type to `frontend/src/services/menuService.ts`.
- **T3.2** Add `stock_quantity?: number` to the `MenuItem` interface used by AdminInventory (in `AdminInventory.tsx`).

**Validation:** `npx.cmd tsc -b` from `frontend/`.

### Phase 4: Frontend — Page + Route + Nav
- **T4.1** Create `frontend/src/pages/AdminInventory.tsx` (dashboard, badges, modal, filters, search, CSV export).
- **T4.2** Add lazy import + route `/admin/inventory` in `frontend/src/App.tsx`.
- **T4.3** Add Inventory nav item (Catalog group) in `frontend/src/components/layout/AdminSubNav.tsx`.

**Validation:** `npx.cmd tsc -b` and `npx.cmd --yes oxlint --no-ignore src` from `frontend/`.

### Phase 5: Locales + Final validation
- **T5.1** Add `inventory` section to `frontend/src/locales/en/index.ts`.
- **T5.2** Mirror `inventory` keys in `frontend/src/locales/hi/index.ts` and `frontend/src/locales/ta/index.ts`.
- **T5.3** Run all validation commands: `go build ./...`, `go vet ./...` (bot/); `npx.cmd tsc -b`, `npx.cmd --yes oxlint --no-ignore src` (frontend/).

---

## Task Contract

- `objective`: Spec for adding stock quantity tracking to menu items — backend API (3 endpoints), frontend inventory page, migrations, model, locales — with acceptance criteria and validation commands. No implementation performed.
- `success_criteria`: Spec document is complete, unambiguous, and includes exact file paths, API signatures, types, locale keys, acceptance criteria, validation commands, and atomic tasks split into 5 phases.
- `non_goals`: Implementation (coding), automatic stock deduction, stock alerts, multi-outlet stock, public stock display.
- `assumptions`: Migration 058; both migration dirs in sync; tenant scoping; `RequireRole("owner","manager")`; default threshold 5; PUT sets absolute quantity; `npx.cmd` on Windows.
- `open_questions`: none
- `accepted_tradeoffs`: Stock functions live in `menuService.ts` (not a new file) to minimize new files; existing `GET /admin/menu` returns `stock_quantity` to avoid a 4th endpoint for the all-items dashboard view.
- `validation`: `go build ./...`, `go vet ./...` from `bot/`; `npx.cmd tsc -b`, `npx.cmd --yes oxlint --no-ignore src` from `frontend/`.
- `ask_abort_triggers`: If `bot/migrations/` does not exist or cannot be written; if frontend package manager is not `npm`/`npx`; if `ResolveRestaurant` or `adminFetch` signatures differ from those observed.

---

## Auto-forecast

- `estimated_scope`: `medium`
- `affected_files`:
  - `bot/database/migrations/058_add_stock_quantity_to_menu_items.sql`
  - `bot/migrations/058_add_stock_quantity_to_menu_items.sql`
  - `bot/models/models.go`
  - `bot/services/menu_service.go`
  - `bot/admin/admin_handler.go`
  - `bot/main.go`
  - `frontend/src/services/menuService.ts`
  - `frontend/src/pages/AdminInventory.tsx` (new)
  - `frontend/src/App.tsx`
  - `frontend/src/components/layout/AdminSubNav.tsx`
  - `frontend/src/locales/en/index.ts`
  - `frontend/src/locales/hi/index.ts`
  - `frontend/src/locales/ta/index.ts`
- `suggested_phases`: 5 phases as listed in Atomic Tasks above.
