import { adminFetch } from './api';

// ---------------------------------------------------------------------------
// Typed customer CRUD built on adminFetch (X-Admin-Key auth).
// Backend field names are kept snake_case to match the JSON responses.
// ---------------------------------------------------------------------------

export interface Customer {
  id: number;
  whatsapp_number: string;
  name: string;
  email: string;
  default_address: string;
  landmark: string;
  total_orders: number;
  total_spent: number;
  created_at: string;
  last_seen_at: string;
}

export interface CustomerListResponse {
  customers: Customer[];
  total: number;
}

export interface CustomerDetailResponse {
  customer: Customer;
}

export interface CustomerOrder {
  id: number;
  order_number: string;
  customer_name: string;
  customer_phone: string;
  order_type: string;
  payment_method: string;
  subtotal: number;
  delivery_fee: number;
  discount: number;
  total: number;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface CustomerOrdersResponse {
  orders: CustomerOrder[];
  total: number;
}

export interface ListCustomersParams {
  search?: string;
  limit?: number;
  offset?: number;
}

export interface ListCustomerOrdersParams {
  limit?: number;
  offset?: number;
}

export interface UpdateCustomerPayload {
  name?: string;
  default_address?: string;
  landmark?: string;
}

/** GET /admin/customers?search=&limit=&offset= */
export function listCustomers(params: ListCustomersParams = {}): Promise<CustomerListResponse> {
  const qs = new URLSearchParams();
  if (params.search) qs.set('search', params.search);
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  if (params.offset !== undefined) qs.set('offset', String(params.offset));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return adminFetch<CustomerListResponse>(`/admin/customers${suffix}`);
}

/** GET /admin/customers/:id */
export function getCustomer(id: number): Promise<CustomerDetailResponse> {
  return adminFetch<CustomerDetailResponse>(`/admin/customers/${id}`);
}

/** PUT /admin/customers/:id — only allowlisted, non-empty fields are sent. */
export function updateCustomer(
  id: number,
  payload: UpdateCustomerPayload,
): Promise<CustomerDetailResponse> {
  const body: Record<string, unknown> = {};
  if (payload.name !== undefined) body.name = payload.name;
  if (payload.default_address !== undefined) body.default_address = payload.default_address;
  if (payload.landmark !== undefined) body.landmark = payload.landmark;
  return adminFetch<CustomerDetailResponse>(`/admin/customers/${id}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

/** DELETE /admin/customers/:id */
export function deleteCustomer(id: number): Promise<{ ok: boolean }> {
  return adminFetch<{ ok: boolean }>(`/admin/customers/${id}`, { method: 'DELETE' });
}

/** GET /admin/customers/:id/orders?limit=&offset= */
export function listCustomerOrders(
  id: number,
  params: ListCustomerOrdersParams = {},
): Promise<CustomerOrdersResponse> {
  const qs = new URLSearchParams();
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  if (params.offset !== undefined) qs.set('offset', String(params.offset));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return adminFetch<CustomerOrdersResponse>(`/admin/customers/${id}/orders${suffix}`);
}
