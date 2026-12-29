import { adminFetch, apiGet, apiPost, apiBaseUrl } from './api';
import { getCustomerToken } from './authService';

// ------------------------------------------------------------------
// Website order API (Phase 2.2 + security fix)
// POST /api/orders  â€” backend recalculates all prices from PostgreSQL
// GET  /api/orders/:id â€” requires the per-order access token issued at
//                        creation (X-Order-Token header).
// ------------------------------------------------------------------

const TOKEN_STORE = 'ocp_order_tokens';

function loadTokens(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(TOKEN_STORE) ?? '{}') as Record<string, string>;
  } catch {
    return {};
  }
}

export function saveOrderToken(orderNumber: string, id: number | undefined, token: string): void {
  if (!token) return;
  const tokens = loadTokens();
  tokens[orderNumber] = token;
  if (id) tokens[String(id)] = token;
  try { localStorage.setItem(TOKEN_STORE, JSON.stringify(tokens)); } catch {}
}

function tokenFor(idOrNumber: string): string {
  return loadTokens()[idOrNumber] ?? '';
}

export interface CreateOrderItemPayload {
  id: string;
  size?: string;
  crust?: string;
  quantity: number;
  /** Set when the line is a combo â€” billed at the combo price. */
  combo_slug?: string;
  /** The items the customer picked within the combo. */
  combo_selection?: { menu_item_id: number; size?: string; quantity: number }[];
}

export interface CreateOrderPayload {
  customer: { name: string; phone: string; email?: string };
  delivery_type: 'delivery' | 'pickup';
  address?: string;
  landmark?: string;
  payment_method: 'cod' | 'upi' | 'online';
  items: CreateOrderItemPayload[];
  /** Applied promo code â€” the backend validates and prices it server-side. */
  coupon_code?: string;
}

// RFC4122 v4 UUID using crypto when available, with a safe fallback.
function newIdempotencyKey(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c?.randomUUID) return c.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    return (ch === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

interface ApiOrderResponse {
  order: {
    id: number;
    order_number: string;
    status: string;
    customer_name: string;
    customer_phone: string;
    email?: string;
    delivery_type: 'delivery' | 'pickup';
    address?: string;
    landmark?: string;
    payment_method: string;
    items: {
      name: string;
      slug?: string;
      size?: string;
      crust?: string;
      quantity: number;
      unit_price: number;
      line_total: number;
      /** Present on combo lines: what was picked inside the combo. */
      combo_slug?: string;
      combo_items?: { name: string; size?: string; quantity: number }[];
    }[];
    events?: {
      event_type: string;
      description: string;
      created_at: string;
    }[];
    subtotal: number;
    delivery_fee: number;
    discount: number;
    total: number;
    created_at: string;
    access_token?: string;
  };
  notification?: { sent: boolean; skipped?: boolean; reason?: string };
}

export type OrderView = {
  id: number;
  orderNumber: string;
  status: string;
  customerName: string;
  customerPhone: string;
  email?: string;
  deliveryType: 'delivery' | 'pickup';
  address: string;
  landmark: string;
  paymentMethod: string;
  items: {
    name: string;
    slug?: string;
    size?: string;
    crust?: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
    /** Present on combo lines: what was picked inside the combo. */
    comboSlug?: string;
    comboItems?: { name: string; size?: string; quantity: number }[];
  }[];
  events?: {
    eventType: string;
    description: string;
    createdAt: string;
  }[];
  subtotal: number;
  deliveryFee: number;
  discount: number;
  total: number;
  createdAt: string;
  etaMinutes?: number;
  notification?: { sent: boolean; skipped?: boolean; reason?: string };
};

function toView(raw: ApiOrderResponse['order'], notification?: ApiOrderResponse['notification']): OrderView {
  return {
    id: raw.id,
    orderNumber: raw.order_number,
    status: raw.status,
    customerName: raw.customer_name,
    customerPhone: raw.customer_phone,
    email: raw.email,
    deliveryType: raw.delivery_type,
    address: raw.address ?? '',
    landmark: raw.landmark ?? '',
    paymentMethod: raw.payment_method,
    items: raw.items.map((it) => ({
      name: it.name,
      slug: it.slug || undefined,
      size: it.size,
      crust: it.crust,
      quantity: it.quantity,
      unitPrice: it.unit_price,
      lineTotal: it.line_total,
      comboSlug: it.combo_slug || undefined,
      comboItems: it.combo_items ?? undefined,
    })),
    events: raw.events?.map((e) => ({
      eventType: e.event_type,
      description: e.description,
      createdAt: e.created_at,
    })),
    subtotal: raw.subtotal,
    deliveryFee: raw.delivery_fee,
    discount: raw.discount,
    total: raw.total,
    createdAt: raw.created_at,
    etaMinutes: (raw as any).eta_minutes ?? 0,
    notification,
  };
}

export const orderService = {
  /** Creates a real order. Throws with the server's validation message on failure. */
  async createOrder(payload: CreateOrderPayload, idempotencyKey?: string): Promise<OrderView> {
    // Send an Idempotency-Key so a retry / double-submit cannot create two
    // orders and two WhatsApp alerts. The backend de-dupes on this header.
    // Callers should pass a STABLE key for the whole checkout attempt; a new
    // one is generated only when none is supplied.
    const response = await apiPost<ApiOrderResponse>('/api/orders', payload, {
      'Idempotency-Key': idempotencyKey || newIdempotencyKey(),
    });
    const view = toView(response.order, response.notification);
    // Persist the per-order access token so THIS device can track later.
    saveOrderToken(view.orderNumber, view.id, response.order.access_token ?? '');
    return view;
  },

  /** Submits a verified-purchase review for a delivered order. */
  async submitReview(
    idOrNumber: string,
    orderId: number,
    payload: { rating: number; title: string; body: string; item_ratings: { item_slug: string; rating: number }[] },
  ): Promise<void> {
    const token = tokenFor(idOrNumber);
    const response = await fetch(`${apiBaseUrl}/api/reviews`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(token ? { 'X-Order-Token': token } : {}),
      },
      body: JSON.stringify({ order_id: orderId, ...payload }),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null) as { error?: string } | null;
      throw new Error(data?.error ?? `Review failed (${response.status})`);
    }
  },

  /** Loads an order by numeric ID or order number. Returns null on 404. */
  async cancelOrder(idOrNumber: string): Promise<void> {
    const token = tokenFor(idOrNumber);
    const bearer = getCustomerToken();
    const response = await fetch(`${apiBaseUrl}/api/orders/${encodeURIComponent(idOrNumber)}/cancel`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(token ? { 'X-Order-Token': token } : {}),
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new Error(data?.error ?? 'Cancel failed');
    }
  },

  async getOrder(idOrNumber: string): Promise<OrderView | null> {
    try {
      const token = tokenFor(idOrNumber);
      const bearer = getCustomerToken();
      const response = await apiGet<ApiOrderResponse>(
        `/api/orders/${encodeURIComponent(idOrNumber)}`,
        {
          ...(token ? { 'X-Order-Token': token } : {}),
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        },
      );
      return toView(response.order, response.notification);
    } catch (error) {
      if (error instanceof Error && error.message.includes('404')) {
        return null;
      }
      throw error;
    }
  },
};

// ------------------------------------------------------------------
// Admin order API (X-Admin-Key auth)
// Backend: GET/PATCH/POST /admin/orders ... (see bot/main.go)
// ------------------------------------------------------------------

export interface AdminOrderItem {
  id?: number;
  name: string;
  slug?: string;
  size?: string;
  crust?: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  combo_slug?: string;
  addons?: { name: string; quantity?: number; price?: number }[];
}

export interface AdminOrder {
  id: number;
  order_number: string;
  customer_name: string;
  customer_phone: string;
  order_type: string;
  address?: string;
  landmark?: string;
  payment_method: string;
  subtotal: number;
  delivery_fee: number;
  discount: number;
  tax_amount?: number;
  container_charge?: number;
  tip_amount?: number;
  total: number;
  status: string;
  created_at: string;
  updated_at: string;
  items: AdminOrderItem[];
  source?: string;
  table_id?: number | null;
  guest_count?: number | null;
  has_payments?: boolean;
}

export interface AdminOrderListResponse {
  items: AdminOrder[];
  total: number;
}

export interface ListOrdersParams {
  search?: string;
  status?: string;
  limit?: number;
  offset?: number;
}

/** GET /admin/orders?search=&status=&limit=&offset= */
export async function listOrders(params: ListOrdersParams = {}): Promise<AdminOrderListResponse> {
  const requested = Math.min(params.limit ?? 20, 50);
  // Ask for one extra item (capped at the backend max of 50) so the caller can
  // tell whether a next page exists without a total-count header.
  const fetchLimit = Math.min(requested + 1, 50);
  const qs = new URLSearchParams();
  if (params.search) qs.set('search', params.search);
  if (params.status && params.status !== 'all') qs.set('status', params.status);
  qs.set('limit', String(fetchLimit));
  if (params.offset !== undefined) qs.set('offset', String(params.offset));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const raw = await adminFetch<unknown>(`/admin/orders${suffix}`);
  const all: AdminOrder[] = Array.isArray(raw) ? (raw as AdminOrder[]) : [];
  const hasMore = all.length > requested;
  return {
    items: all.slice(0, requested),
    total: hasMore ? requested + 1 : all.length,
  };
}

/** GET /admin/orders/:id */
export async function getAdminOrder(id: number | string): Promise<AdminOrder> {
  return adminFetch<AdminOrder>(`/admin/orders/${encodeURIComponent(String(id))}`);
}

/** PATCH /admin/orders/:id/status  { status } */
export async function updateAdminOrderStatus(
  id: number | string,
  status: string,
): Promise<AdminOrder> {
  return adminFetch<AdminOrder>(`/admin/orders/${encodeURIComponent(String(id))}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ status }),
  });
}

/** POST /admin/orders/:id/cancel */
export async function cancelAdminOrder(id: number | string): Promise<void> {
  await adminFetch<void>(`/admin/orders/${encodeURIComponent(String(id))}/cancel`, {
    method: 'POST',
  });
}

/** POST /admin/orders/:id/print */
export async function printAdminOrder(id: number | string): Promise<void> {
  await adminFetch<void>(`/admin/orders/${encodeURIComponent(String(id))}/print`, {
    method: 'POST',
  });
}
