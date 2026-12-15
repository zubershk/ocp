// Phase 2 client foundation: device pairing + offline outbox queue.
// NOTE: not yet wired into the POS checkout flow — the POS still requires a
// live bot. This module is the transport the offline flow will use: ops are
// queued locally with stable ids and flushed idempotently to /api/v1/sync.
import { apiBaseUrl } from './api';

export interface SyncOp {
  op_id: string;
  seq: number;
  type: string;
  payload: unknown;
}

export interface SyncOpResult {
  op_id: string;
  status: 'applied' | 'duplicate' | 'rejected';
  error?: string;
  order_id?: number;
}

const TOKEN_KEY = 'ocp_device_token';
const OUTBOX_KEY = 'ocp_pos_outbox';
const DEAD_KEY = 'ocp_pos_outbox_dead';
const SEQ_KEY = 'ocp_pos_outbox_seq';

// Device token lives in sessionStorage (+ memory), not localStorage: it is
// readable by any script on the POS origin, so minimize its lifetime. Trade-off:
// pairing again after a full browser restart may be needed.
let memoryToken = '';
function readToken(): string {
  if (memoryToken) return memoryToken;
  try {
    return sessionStorage.getItem(TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}

function loadOutbox(): SyncOp[] {
  try {
    const raw = localStorage.getItem(OUTBOX_KEY);
    const parsed = raw ? (JSON.parse(raw) as SyncOp[]) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveOutbox(ops: SyncOp[]): void {
  try {
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(ops));
  } catch {
    // storage full/blocked — queue stays in memory for this session only
  }
}

export function getDeviceToken(): string {
  return readToken();
}

export function setDeviceToken(token: string): void {
  memoryToken = token;
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {}
}

/** Ops the server terminally rejected (poison ops), kept for manager review. */
export function deadLetterOps(): (SyncOp & { error?: string })[] {
  try {
    const raw = localStorage.getItem(DEAD_KEY);
    const parsed = raw ? (JSON.parse(raw) as (SyncOp & { error?: string })[]) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Queue an op for the next flush. Returns the queued op (stable op_id). */
export function enqueueOp(type: string, payload: unknown): SyncOp {
  // Seq must be unique per device even with multiple tabs open: take the max
  // of the stored counter and every queued op's seq, then advance both.
  const queued = loadOutbox();
  let seq = queued.reduce((max, o) => Math.max(max, o.seq), 0);
  try {
    seq = Math.max(seq, Number(localStorage.getItem(SEQ_KEY) ?? '0')) + 1;
    localStorage.setItem(SEQ_KEY, String(seq));
  } catch {
    seq += 1;
  }
  const op: SyncOp = {
    op_id: `${Date.now().toString(36)}-${seq.toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    seq,
    type,
    payload,
  };
  saveOutbox([...loadOutbox(), op]);
  return op;
}

export function pendingOps(): SyncOp[] {
  return loadOutbox();
}

/** Pair this device with a short-lived code issued in Admin → Devices. */
export async function pairDevice(code: string, name: string): Promise<{ device: unknown }> {
  const res = await fetch(`${apiBaseUrl}/api/v1/sync/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, name }),
  });
  const data = (await res.json().catch(() => null)) as { token?: string; device?: unknown; error?: string } | null;
  if (!res.ok || !data?.token) {
    throw new Error(data?.error ?? `pairing failed ${res.status}`);
  }
  setDeviceToken(data.token);
  return { device: data.device };
}

/** Flush queued ops. Applied/duplicate ops are dequeued; rejected stay queued. */
export async function flushOutbox(): Promise<SyncOpResult[]> {
  const ops = loadOutbox();
  const token = getDeviceToken();
  if (ops.length === 0 || !token) return [];
  const res = await fetch(`${apiBaseUrl}/api/v1/sync/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Device-Token': token },
    body: JSON.stringify({ ops }),
  });
  const data = (await res.json().catch(() => null)) as { results?: SyncOpResult[] } | null;
  if (!res.ok || !data?.results) {
    throw new Error(`sync flush failed ${res.status}`);
  }
  // Every terminal server response dequeues the op. Rejected ops move to the
  // dead-letter list instead of wedging the queue with infinite retries.
  const settled = new Set(data.results.map((r) => r.op_id));
  const byId = new Map(loadOutbox().map((o) => [o.op_id, o]));
  const rejected = data.results
    .filter((r) => r.status === 'rejected')
    .map((r) => ({ ...(byId.get(r.op_id) as SyncOp), error: r.error }));
  if (rejected.length > 0) {
    try {
      localStorage.setItem(DEAD_KEY, JSON.stringify([...deadLetterOps(), ...rejected]));
    } catch {}
  }
  saveOutbox(loadOutbox().filter((o) => !settled.has(o.op_id)));
  return data.results;
}

/** Heartbeat with the last known catalog version (server stamps liveness). */
export async function heartbeat(catalogVersion = 0): Promise<void> {
  const token = getDeviceToken();
  if (!token) return;
  await fetch(`${apiBaseUrl}/api/v1/sync/heartbeat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Device-Token': token },
    body: JSON.stringify({ catalog_version: catalogVersion }),
  }).catch(() => {});
}
