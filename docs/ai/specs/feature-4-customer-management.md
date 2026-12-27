# Feature 4 Spec: Customer Management (Backend CRUD + Frontend Page)

**Status:** Spec only — do NOT implement.  
**Owner:** specifier -> developer -> reviewer  
**Repo root:** `C:\Users\HP\Downloads\ocp`

---

## Problem statement

The OCP admin dashboard can list customers (an existing `GET /admin/customers` endpoint), but there is no way to view a single customer's detail, edit their profile (name/address/landmark), delete a customer, or view a customer's order history from the admin frontend. The backend has the `Customer` model and internal service helpers, but no customer CRUD HTTP API beyond listing, and the frontend has no customer management page, API functions, route, or locale keys.

## Context / inputs used

| Artifact | Path | Relevance |
|---|---|---|
| Customer model | `bot/services/customer_service.go:17-29` | `Customer` struct (ID, WhatsAppNumber, Name, Email, DefaultAddress, Landmark, TotalOrders, TotalSpent, PasswordHash, EmailVerified, FirstName) |
| Existing list handler | `bot/admin/admin_handler.go:331-389` | `ListCustomers` — `GET /admin/customers` already returns `{ customers[], total }` with search/limit/offset |
| Existing route registration | `bot/main.go:349-522` | `adminGroup` with `RequireAdminKey`, `TenantMiddleware`, `InvalidatePublicCacheOnWrite`; `GET /admin/customers` at line 399 |
| Update by ID service | `bot/services/customer_service_append.go:12-62` | `UpdateCustomerProfileByID(customerID, restaurantID, fields)` — reusable for PUT |
| Orders by phone service | `bot/services/customer_service.go:248-289` | `CustomerOrdersFor(phone, limit, restaurantID)` — reusable for order history (orders keyed by `customer_phone`) |
| Order model | `bot/models/models.go:102-135` | `Order` struct fields used for history |
| Admin fetch helper | `frontend/src/services/api.ts:113-136` | `adminFetch<T>(path, options)` with `X-Admin-Key` auth |
| Admin page pattern | `frontend/src/pages/AdminCoupons.tsx` | Reference for query/mutation pattern, table layout, edit/delete |
| Router | `frontend/src/App.tsx:241-269` | Admin routes registered as lazy pages under `/admin/...` |
| Admin nav | `frontend/src/components/layout/AdminSubNav.tsx:7-32` | Sidebar item list (to/label/icon/group/roles) |
| Locales | `frontend/src/locales/{en,hi,ta}/index.ts` | Translation files, `admin:` section exists |
| shadcn components | `frontend/src/components/shadcn/{table,dialog,badge,button,input,card}.tsx` + `components/ui/Modal.tsx`, `ConfirmDialog.tsx` | Available UI primitives |

### Key facts the spec relies on

1. `GET /admin/customers` (list with `?search`, `?limit`, `?offset`) **already exists** via `ListCustomers` (`bot/main.go:399`). No new endpoint is required for listing; this spec documents it for completeness and aligns the frontend to it.
2. Tenant isolation: every admin request carries `restaurantID` in the Gin context (set by `TenantMiddleware`). Handlers read it via `c.GetInt("restaurantID")` and resolve via `services.ResolveRestaurant(...)`.
3. Orders are keyed by `customer_phone`, not `customer_id`. Order history for a customer must first resolve the customer (to get `whatsapp_number`), then query orders by phone.
4. Frontend admin calls use `adminFetch` (auth via `X-Admin-Key` from localStorage).

## Objective

Add customer management to the OCP admin:

**Backend (bot/):**
- `GET /admin/customers/:id` — customer detail
- `PUT /admin/customers/:id` — update name/address/landmark
- `DELETE /admin/customers/:id` — delete customer
- `GET /admin/customers/:id/orders` — customer order history (paginated)
- Supporting service methods (get-by-ID, delete, order count)

**Frontend (frontend/):**
- New page `CustomerManagement.tsx` — list with search (name/phone), pagination, table rows, edit modal, delete confirmation, link to detail
- New page `CustomerDetail.tsx` — customer detail + order history
- Customer API functions (typed service)
- Route(s) in `App.tsx` + nav item in `AdminSubNav.tsx`
- Locale keys for en/hi/ta

## Non-goals

- Creating customers from the admin (customers are created via the WhatsApp/order flow; `POST /admin/customers` is out of scope).
- Customer authentication / login / OTP.
- WhatsApp messaging or broadcast integration.
- Soft-delete / restore (hard delete only).
- Email field editing (email is account-sensitive; not in scope for this profile edit).
- Role-based permission beyond `owner`/`manager` for customer endpoints.

## Assumptions

- `ListCustomers` (existing) satisfies the list requirement; spec does not require re-implementing it.
- `UpdateCustomerProfileByID` (existing) satisfies the update requirement; it never blanks existing data for empty values.
- `TenantMiddleware` populates `restaurantID`; all customer endpoints are tenant-scoped.
- `adminFetch` throws `ApiError` with `.status` on non-ok responses; callers handle 404/401.
- `go build ./...` and `go vet ./...` run from `bot/`; `tsc -b` and `oxlint --no-ignore src` run from `frontend/`.

## Requirements

### R1 — Backend: GET /admin/customers/:id (customer detail)

**Path:** `GET /admin/customers/:id`  
**Middleware:** `RequireAdminKey`, `TenantMiddleware`, `RequireRole("owner","manager")`  
**Params:** `id` (customer primary key, int)  
**Query:** none  
**Success (200):**
```json
{
  "customer": {
    "id": 42,
    "whatsapp_number": "9876543210",
    "name": "Ravi Kumar",
    "email": "ravi@example.com",
    "default_address": "123 Main Street",
    "landmark": "Near park",
    "total_orders": 7,
    "total_spent": 3450.50,
    "created_at": "2026-01-15T10:30:00Z",
    "last_seen_at": "2026-12-20T18:15:00Z"
  }
}
```
**Errors:** 404 `{"error":"customer not found"}` when not found; 500 on DB error.

### R2 — Backend: PUT /admin/customers/:id (update)

**Path:** `PUT /admin/customers/:id`  
**Middleware:** `RequireAdminKey`, `TenantMiddleware`, `InvalidatePublicCacheOnWrite`, `RequireRole("owner","manager")`  
**Body:**
```json
{ "name": "Ravi Kumar", "default_address": "123 Main Street", "landmark": "Near park" }
```
All fields optional; only `name`, `default_address`, `landmark` allowed. Empty values ignored (never blank existing data).  
**Success (200):** `{ "customer": { ...updated CustomerDetail...} }`  
**Errors:** 400 invalid body; 404 not found; 500 DB error.

### R3 — Backend: DELETE /admin/customers/:id

**Path:** `DELETE /admin/customers/:id`  
**Middleware:** `RequireAdminKey`, `TenantMiddleware`, `InvalidatePublicCacheOnWrite`, `RequireRole("owner","manager")`  
**Success (200):** `{ "ok": true }`  
**Errors:** 404 not found; 500 DB error.

### R4 — Backend: GET /admin/customers/:id/orders (order history)

**Path:** `GET /admin/customers/:id/orders`  
**Middleware:** `RequireAdminKey`, `TenantMiddleware`, `RequireRole("owner","manager")`  
**Query:** `?limit` (1-100, default 20), `?offset` (default 0)  
**Success (200):**
```json
{
  "orders": [
    { "id": 101, "order_number": "ORD-1001", "customer_name": "Ravi Kumar",
      "customer_phone": "9876543210", "order_type": "delivery",
      "payment_method": "upi", "subtotal": 400, "delivery_fee": 50,
      "discount": 0, "total": 450, "status": "delivered",
      "created_at": "2026-12-10T19:00:00Z", "updated_at": "2026-12-10T19:45:00Z" }
  ],
  "total": 1
}
```

### R5 — Backend service methods (add to `bot/services/customer_service.go`)

- `GetCustomerByID(customerID, restaurantID int) (*Customer, error)` — SELECT by `id` [AND `restaurant_id`], scan same columns as `getCustomerFor`.
- `DeleteCustomer(customerID, restaurantID int) error` — DELETE by `id` [AND `restaurant_id`]; return error if no rows affected (caller maps to 404).
- `CountCustomerOrders(phone string, restaurantID int) (int, error)` — COUNT orders for phone + restaurant (for pagination total).

### R6 — Frontend: API service

New file `frontend/src/services/customerService.ts` with typed functions built on `adminFetch`:

- `listCustomers({ search, limit, offset })` → `GET /admin/customers?search=&limit=&offset=`
- `getCustomer(id)` → `GET /admin/customers/:id`
- `updateCustomer(id, { name?, default_address?, landmark? })` → `PUT /admin/customers/:id`
- `deleteCustomer(id)` → `DELETE /admin/customers/:id`
- `listCustomerOrders(id, { limit, offset })` → `GET /admin/customers/:id/orders?limit=&offset=`

Each returns the parsed JSON body; errors propagate as `ApiError`.

### R7 — Frontend: CustomerManagement page (`/admin/customers`)

New page `frontend/src/pages/CustomerManagement.tsx`:

- Page header + "Customers" title.
- Search input (name/phone) debounced, bound to query state; clears results on empty.
- Table columns: Name, Phone, Address, Landmark, Total Orders, Total Spent, Last Seen, Actions.
- Each row: name (link to customer detail), phone, address, landmark, total_orders, total_spent (currency), last seen/last order date.
- Actions per row: Edit (opens edit modal), Delete (opens delete confirmation).
- Empty state when no customers.
- Pagination controls (Prev/Next + page indicator) driven by `limit`/`offset`/`total`.
- Edit modal (shadcn Dialog): fields Name, Address, Landmark; Save/Cancel; on success show toast and refresh list; invalid/empty name shows inline error.
- Delete confirmation: "Are you sure you want to delete this customer?" with Confirm/Cancel; on success toast + refresh list.
- `last order` displayed from `last_seen_at` (or a "View orders" link to detail).
- Loading skeletons while fetching.
- Not-authenticated gate consistent with other admin pages (`getAdminKey()`).

### R8 — Frontend: CustomerDetail page (`/admin/customers/:id`)

New page `frontend/src/pages/CustomerDetail.tsx`:

- Customer header: name, phone, email, address, landmark, total orders, total spent.
- "Back to customers" link.
- Order history table: Order #, Date, Status, Total, Payment method, Order type.
- Pagination for orders.
- Empty state "No orders yet."
- Loading and error states.

### R9 — Frontend: routing + navigation

- `App.tsx`: lazy import `CustomerManagement` and `CustomerDetail`; routes:
  - `/admin/customers` → `CustomerManagement`
  - `/admin/customers/:id` → `CustomerDetail`
- `AdminSubNav.tsx`: add item `{ to: '/admin/customers', label: 'Customers', icon: <Users/>, group: 'Sell', roles: ['owner','manager','viewer'] }` placed near Orders/Chats.

### R10 — Frontend: locale keys (en, hi, ta)

Add an `admin.customers` section to each locale file:

English (`en`):
```ts
customers: {
  title: 'Customers',
  subtitle: 'Manage your customer base and order history.',
  search: 'Search by name or phone...',
  name: 'Name',
  phone: 'Phone',
  address: 'Address',
  landmark: 'Landmark',
  totalOrders: 'Total Orders',
  totalSpent: 'Total Spent',
  lastSeen: 'Last Seen',
  noCustomers: 'No customers found.',
  editCustomer: 'Edit Customer',
  deleteCustomer: 'Delete Customer',
  confirmDelete: 'Are you sure you want to delete this customer?',
  customerDeleted: 'Customer deleted.',
  customerUpdated: 'Customer updated.',
  saveChanges: 'Save Changes',
  cancel: 'Cancel',
  close: 'Close',
  viewOrders: 'View Orders',
  orderHistory: 'Order History',
  orderNumber: 'Order #',
  orderDate: 'Date',
  orderStatus: 'Status',
  orderTotal: 'Total',
  noOrders: 'No orders yet.',
}
```
Provide equivalent Hindi (`hi`) and Tamil (`ta`) translations (Tamil draft flagged for native review, matching existing file convention).

### R11 — Acceptance criteria (validation)

- `go build ./...` passes from `bot/`
- `go vet ./...` passes from `bot/`
- `npx.cmd tsc -b` passes from `frontend/`
- `npx.cmd --yes oxlint --no-ignore src` passes with 0 warnings from `frontend/`
- `GET /admin/customers/:id` returns 200 with customer detail; 404 when missing
- `PUT /admin/customers/:id` updates name/address/landmark only; empty values never blank existing data; 404 when missing
- `DELETE /admin/customers/:id` removes customer; 404 when missing
- `GET /admin/customers/:id/orders` returns paginated order history
- `GET /admin/customers` list works with `?search` (name/phone), `?limit`, `?offset` (already existing)
- `/admin/customers` route renders; list displays; search filters; pagination works
- Edit modal updates a customer and the list refreshes
- Delete confirmation removes a customer and the list refreshes
- Clicking a customer row opens `/admin/customers/:id` detail with order history

## Technical decisions

| Decision | Rationale |
|---|---|
| List stays on existing `ListCustomers` (`GET /admin/customers`) | Already implemented with search/limit/offset + tenant scope; avoids duplicate endpoint |
| Handlers added to `bot/admin/admin_handler.go` | Consistent with all other admin handlers in the same file |
| Service methods added to `bot/services/customer_service.go` | Co-located with existing `Customer` model and `getCustomerFor`/`UpdateCustomerProfile*` helpers |
| PUT reuses `UpdateCustomerProfileByID` | Already handles tenant isolation, allowlisted columns, and "never blank empty" semantics |
| Orders keyed by phone, not customer ID | Matches `orders.customer_phone` schema; resolve customer→phone then `CustomerOrdersFor` |
| New frontend service file `customerService.ts` | Keeps `api.ts` minimal; matches existing `orderService.ts`/`menuService.ts` pattern |
| shadcn `Dialog` for edit + `ConfirmDialog` for delete | Matches existing shadcn UI inventory already imported in the project |
| `owner`/`manager` roles on all customer endpoints | Matches `ListCustomers` existing authorization; viewers can read |

## UX/UI decisions

- Reuse shadcn `Table`, `Card`, `CardContent`, `Input`, `Button`, `Badge` (already available).
- Edit/delete use shadcn `Dialog` (`components/shadcn/dialog.tsx`) and `ConfirmDialog` (`components/ui/ConfirmDialog.tsx`).
- Currency formatted as `₹` with 2 decimals for `total_spent` and order totals.
- Dates shown as short relative/absolute strings (use `date-fns` already a dependency).
- Search debounced (~300ms) client-side before each query refetch.
- Row "Name" is a link to `/admin/customers/:id`; "Actions" cell holds Edit/Delete icon buttons.
- Empty states and skeletons match existing admin page style.

## Risks

- Route ordering: Gin static `/admin/customers` vs param `/admin/customers/:id` — Gin handles static-vs-param correctly, but `/admin/customers/:id/orders` must not shadow `/admin/customers/:id`. Verified no existing `/customers/*` param routes conflict.
- `CustomerOrdersFor` loads order items per order (`loadOrderLines`) — acceptable for small history lists; could be heavy if a customer has hundreds of orders. Mitigation: default `limit=20`.
- `DeleteCustomer` hard-deletes; orders referencing the phone remain (no FK cascade specified in scope).
- Tamil locale translations are drafts and need native review (noted in file header convention).
- Frontend type safety: backend JSON field names must match TS interfaces exactly (e.g., `whatsapp_number` vs `phone`).

## Atomic tasks / vertical slices

**Phase 1 — Backend API**
1. Add service methods `GetCustomerByID`, `DeleteCustomer`, `CountCustomerOrders` to `bot/services/customer_service.go`.
2. Add handlers `GetCustomer`, `UpdateCustomer`, `DeleteCustomer`, `ListCustomerOrders` to `bot/admin/admin_handler.go`.
3. Register routes in `bot/main.go` after `ListCustomers` (line 399).
4. Validate: `go build ./...` and `go vet ./...` from `bot/`.

**Phase 2 — Frontend API + pages**
5. Create `frontend/src/services/customerService.ts` with typed CRUD functions.
6. Create `frontend/src/pages/CustomerManagement.tsx` (list, search, pagination, edit modal, delete confirm, detail link).
7. Create `frontend/src/pages/CustomerDetail.tsx` (detail + order history).
8. Register routes in `frontend/src/App.tsx` (lazy imports + `/admin/customers` and `/admin/customers/:id`).
9. Add nav item in `frontend/src/components/layout/AdminSubNav.tsx`.
10. Validate: `npx.cmd tsc -b` and `npx.cmd --yes oxlint --no-ignore src` from `frontend/`.

**Phase 3 — Locales**
11. Add `admin.customers` keys to `frontend/src/locales/en/index.ts`.
12. Add Hindi translations to `frontend/src/locales/hi/index.ts`.
13. Add Tamil translations to `frontend/src/locales/ta/index.ts`.

---

## Auto-forecast

- `estimated_scope`: `large` (>400 lines across Go + TS + locales)
- `affected_files`:
  - `bot/admin/admin_handler.go` (edit)
  - `bot/services/customer_service.go` (edit)
  - `bot/main.go` (edit — route registrations)
  - `frontend/src/services/customerService.ts` (new)
  - `frontend/src/pages/CustomerManagement.tsx` (new)
  - `frontend/src/pages/CustomerDetail.tsx` (new)
  - `frontend/src/App.tsx` (edit — routes)
  - `frontend/src/components/layout/AdminSubNav.tsx` (edit — nav item)
  - `frontend/src/locales/en/index.ts` (edit)
  - `frontend/src/locales/hi/index.ts` (edit)
  - `frontend/src/locales/ta/index.ts` (edit)
- `suggested_phases`: Phase 1 backend API, Phase 2 frontend pages, Phase 3 locales

---

## Task Contract

- `objective`: Ship customer management — backend CRUD/detail/order-history endpoints under `/admin/customers` and a frontend list/detail page with search, pagination, edit, and delete, wired into routing, navigation, and locales.
- `success_criteria`: All four validation commands pass (`go build`, `go vet`, `tsc -b`, `oxlint --no-ignore src` 0 warnings); customer list displays with working search/pagination; edit and delete are functional; customer detail + order history page loads.
- `non_goals`: Customer creation (POST), customer auth/OTP, WhatsApp/broadcast, soft-delete/restore, email editing.
- `assumptions`: `ListCustomers` already satisfies list; `TenantMiddleware` sets `restaurantID`; `UpdateCustomerProfileByID` reusable for PUT; orders keyed by `customer_phone`; `adminFetch` handles admin auth.
- `open_questions`: none
- `accepted_tradeoffs`: Reuse existing list/update/order-by-phone services; hard delete; default order limit 20; Tamil translations are drafts.
- `validation`: `go build ./... && go vet ./...` from `bot/`; `npx.cmd tsc -b && npx.cmd --yes oxlint --no-ignore src` from `frontend/`; manual smoke of list/search/edit/delete/detail in browser against a running bot.
- `ask_abort_triggers`: If `GET /admin/customers` list endpoint is found to be missing or non-functional; if `TenantMiddleware` does not populate `restaurantID`; if `go vet`/`go build` fail on existing code before changes.
