import { loadRuntimeConfig } from '../config/runtime';

const API_BASE_URL: string = loadRuntimeConfig().apiBaseUrl;

export const apiBaseUrl = API_BASE_URL;

// Tenant slug from URL for local multi-tenant fallback: /r/:slug/*
function getTenantSlug(): string | null {
  if (typeof window === 'undefined') return null;
  const m = window.location.pathname.match(/^\/r\/([^/]+)/);
  if (!m) return null;
  const slug = m[1];
  const reserved = new Set(['menu', 'cart', 'checkout', 'order', 'offers', 'locations', 'about', 'faq', 'reviews', 'contact', 'privacy', 'terms', 'login', 'account']);
  if (reserved.has(slug)) return null;
  return slug;
}

// When VITE_TENANT_HEADER=1 (dev/local path-based multi-tenancy), send the
// slug in a header the backend resolves only if ALLOW_TENANT_HEADER=1.
// Otherwise fall back to the legacy query param for older backends. Production
// custom-domain deployments resolve tenants from Host and need neither.
const TENANT_HEADER_MODE = import.meta.env.VITE_TENANT_HEADER === '1';

export function tenantHeaders(): Record<string, string> {
  if (!TENANT_HEADER_MODE) return {};
  const slug = getTenantSlug();
  return slug ? { 'X-Tenant-Slug': slug } : {};
}

function withTenant(path: string): string {
  if (TENANT_HEADER_MODE) return path; // tenant travels in the header instead
  const slug = getTenantSlug();
  if (!slug) return path;
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}restaurant=${encodeURIComponent(slug)}`;
}

export async function apiGet<T>(path: string, headers: Record<string, string> = {}): Promise<T> {
  const response = await fetch(`${API_BASE_URL}${withTenant(path)}`, {
    headers: { Accept: 'application/json', ...tenantHeaders(), ...headers },
  });
  if (!response.ok) {
    // ApiError carries the HTTP status so callers can distinguish
    // "not found" (404) from a server fault or network failure.
    // The message format is unchanged for existing callers.
    throw new ApiError(response.status, `GET ${path} failed with HTTP ${response.status}`);
  }
  return response.json() as Promise<T>;
}

export async function apiPost<T>(path: string, body: unknown, headers: Record<string, string> = {}): Promise<T> {
  const response = await fetch(`${API_BASE_URL}${withTenant(path)}`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...tenantHeaders(), ...headers },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      payload && typeof payload === 'object' && 'error' in payload
        ? String((payload as { error: unknown }).error)
        : `HTTP ${response.status}`;
    throw new Error(message);
  }
  return payload as T;
}

const ADMIN_KEY_STORAGE = 'ocp_admin_key';

// In the desktop app the real admin key never reaches the renderer: the
// Electron main process injects it into outgoing requests. The renderer only
// needs a non-empty placeholder so the UI treats the session as authenticated.
export const DESKTOP_ADMIN_KEY = '__desktop__';

export function getAdminKey(): string {
  if (typeof localStorage === 'undefined') return '';
  try {
    return localStorage.getItem(ADMIN_KEY_STORAGE) ?? '';
  } catch {
    return ''; // storage blocked (SecurityError); treat as no key
  }
}

export const ADMIN_KEY_CHANGED_EVENT = 'ocp-admin-key-changed';

export function setAdminKey(key: string): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (key === '') {
      localStorage.removeItem(ADMIN_KEY_STORAGE); // clear, not empty-string
    } else {
      localStorage.setItem(ADMIN_KEY_STORAGE, key);
    }
  } catch {
    // storage full/blocked; still notify listeners below.
  }
  // `storage` does not fire in the window that wrote it; dispatch a custom
  // event so in-page consumers (e.g. realtime SSE) can react / reconnect.
  try {
    window.dispatchEvent(new CustomEvent(ADMIN_KEY_CHANGED_EVENT, { detail: key }));
  } catch {}
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export async function adminFetch<T>(path: string, options: RequestInit = {}): Promise<T> {
  const key = getAdminKey();
  if (!key) {
    throw new ApiError(401, 'No admin key configured');
  }
  const response = await fetch(`${API_BASE_URL}${withTenant(path)}`, {
    ...options,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Admin-Key': key,
      ...tenantHeaders(),
      ...(options.headers ?? {}),
    },
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    // The injected desktop key was rejected (misconfigured backend): drop the
    // placeholder so the key gate can be shown instead of a silently dead UI.
    if (response.status === 401 && getAdminKey() === DESKTOP_ADMIN_KEY) setAdminKey('');
    const message =
      payload && typeof payload === 'object' && 'error' in payload
        ? String((payload as { error: unknown }).error)
        : `HTTP ${response.status}`;
    throw new ApiError(response.status, message);
  }
  return payload as T;
}
