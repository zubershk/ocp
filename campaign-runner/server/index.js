import express from 'express';
import cors from 'cors';
import multer from 'multer';
import crypto from 'crypto';
import pg from 'pg';
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync, openSync, closeSync, fsyncSync, realpathSync } from 'fs';
import { join, dirname, resolve, extname, basename, sep } from 'path';
import { fileURLToPath } from 'url';
import { validateExternalImageUrlSync } from './imagePolicy.js';
import ExcelJS from 'exceljs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const DATA_DIR = join(ROOT, 'data');
const UPLOADS_DIR = join(ROOT, 'uploads');
for (const d of [DATA_DIR, UPLOADS_DIR]) if (!existsSync(d)) mkdirSync(d, { recursive: true });

// Minimal .env loader (no extra dependency): fills missing vars from
// campaign-runner/.env, repo-root .env, then bot/.env — explicit env wins.
function loadEnvFile(p) {
  let text = null;
  try { text = readFileSync(p, 'utf8'); } catch { return; }
  for (const line of text.split('\n')) {
    let t = line.trim();
    if (!t || t.startsWith('#') || !t.includes('=')) continue;
    if (t.startsWith('export ')) t = t.slice(7).trim();
    const eq = t.indexOf('=');
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if (v.startsWith('"') || v.startsWith("'")) {
      const q = v[0];
      const end = v.indexOf(q, 1);
      if (end > 0) v = v.slice(1, end);
    } else {
      // Strip inline comments (`VALUE   # note`): .env.example uses them and
      // they used to become part of the value.
      const hash = v.search(/\s#/);
      if (hash >= 0) v = v.slice(0, hash).trim();
    }
    if (!k || k in process.env) continue;
    process.env[k] = v;
  }
}
for (const p of [join(ROOT, '..', 'bot', '.env'), join(ROOT, '..', '.env'), join(ROOT, '.env')]) {
  const before = Object.keys(process.env);
  loadEnvFile(p);
  const added = Object.keys(process.env).filter(k => !before.includes(k));
  if (added.length > 0) console.warn(`[campaign-runner] loaded ${added.length} var(s) from ${p.split('/').pop()} fallback: ${added.join(', ')}`);
}

// ── Shared persistence configuration ──
// campaign_state in Postgres is the source of truth when enabled (default),
// so restarts and multiple replicas never lose state. CAMPAIGN_PG_ENABLED=false
// keeps the legacy data/*.json files for local development.
const CAMPAIGN_DATABASE_URL = process.env.CAMPAIGN_DATABASE_URL || process.env.BOT_DATABASE_URL || 'postgresql://ocp:password@localhost:5432/ocp?sslmode=disable';
const CAMPAIGN_PG_ENABLED = String(process.env.CAMPAIGN_PG_ENABLED ?? 'true').toLowerCase() !== 'false';
// Fixed advisory-lock key for the scheduler (distinct from bot migrations'
// 87654321). Kept inside the JS safe-integer range for pg's int8 binding.
const SCHEDULER_LOCK_KEY = 765432109876543;

// Env-only bot configuration (SSRF-safe, no UI override)
// Default http://localhost:8090 for local dev; docker-compose overrides with http://bot:8090
const BOT_API_URL = (process.env.BOT_API_URL || 'http://localhost:8090').replace(/\/$/, '');
const BOT_ADMIN_KEY = process.env.BOT_ADMIN_KEY || process.env.CAMPAIGN_ADMIN_KEY || '';
if (!BOT_ADMIN_KEY) console.warn('WARN: BOT_ADMIN_KEY is not set — all /api/* (except /api/bot-health) will return 500. Set it in campaign-runner/.env, root .env, or bot/.env.');
const SMS_API_URL = process.env.SMS_API_URL || '';
const SMS_ACCOUNT_SID = process.env.SMS_ACCOUNT_SID || '';
const SMS_AUTH_TOKEN = process.env.SMS_AUTH_TOKEN || '';
const SMS_FROM_NUMBER = process.env.SMS_FROM_NUMBER || '';
const SMS_GATEWAY_URL = process.env.SMS_GATEWAY_URL || '';
const SMS_API_KEY = process.env.SMS_API_KEY || '';
const SMS_DAILY_LIMIT = parseInt(process.env.SMS_DAILY_LIMIT || '100', 10);

// Daily SMS counter (resets at midnight)
let smsDailyCount = 0;
let smsDailyDate = new Date().toDateString();

function resetDailyCounter() {
  const today = new Date().toDateString();
  if (today !== smsDailyDate) {
    smsDailyDate = today;
    smsDailyCount = 0;
  }
}
function canSendSMS() {
  resetDailyCounter();
  return smsDailyCount < SMS_DAILY_LIMIT;
}
function incrementSmsCount() {
  resetDailyCounter();
  smsDailyCount++;
}
function getBotConfig() {
  return { url: BOT_API_URL, key: BOT_ADMIN_KEY };
}
function clog(campaignId, op, details = {}) {
  // structured log without secrets
  try {
    console.log(JSON.stringify({ ts: new Date().toISOString(), campaignId: campaignId || null, op, ...details }));
  } catch { console.log(`[${campaignId || '-'}] ${op}`); }
}

const app = express();
// Behind a reverse proxy set TRUST_PROXY (e.g. "1", "loopback" or an IP list)
// so req.ip is the client and the rate limiter buckets per client. Leave unset
// when directly exposed - trusting X-Forwarded-For blindly is spoofable.
const TRUST_PROXY = (process.env.TRUST_PROXY || '').trim();
if (TRUST_PROXY) {
  const asNumber = Number(TRUST_PROXY);
  app.set('trust proxy', Number.isInteger(asNumber) && String(asNumber) === TRUST_PROXY ? asNumber : TRUST_PROXY);
}
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'none'");
  next();
});
app.disable('x-powered-by');
const allowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || 'http://localhost:5174,http://localhost:3001').split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);
    if (allowedOrigins.includes(origin)) return cb(null, true);
    return cb(new Error('Not allowed by CORS'));
  },
  credentials: false,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'X-Admin-Key'],
  maxAge: 600,
}));
app.use(express.json({ limit: '100kb' }));
const rateBuckets = new Map();
function rateLimit({ windowMs, max }) {
  return (req, res, next) => {
    const key = req.ip + ':' + req.path;
    const now = Date.now();
    let bucket = rateBuckets.get(key);
    if (!bucket || now - bucket.start > windowMs) bucket = { start: now, count: 0 };
    bucket.count++;
    rateBuckets.set(key, bucket);
    if (rateBuckets.size > 1000) {
      for (const [k, v] of rateBuckets) if (now - v.start > windowMs) rateBuckets.delete(k);
    }
    if (bucket.count > max) return res.status(429).json({ error: 'rate limited' });
    next();
  };
}
app.use('/api/', rateLimit({ windowMs: 60 * 1000, max: 120 }));
function requireAdmin(req, res, next) {
  const key = String(req.headers['x-admin-key'] || '');
  const want = String(BOT_ADMIN_KEY || '');
  if (!want) return res.status(500).json({ error: 'admin key not configured' });
  const a = crypto.createHash('sha256').update(key).digest();
  const b = crypto.createHash('sha256').update(want).digest();
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'unauthorized' });
  next();
}
app.get('/health', (_req, res) => res.json({ ok: true }));
app.get('/api/bot-health', async (_req, res) => {
  try {
    const cfg = getBotConfig();
    const controller = new AbortController(); const to = setTimeout(() => controller.abort(), 5000);
    const r = await fetch(`${cfg.url}/health`, { signal: controller.signal });
    clearTimeout(to);
    if (!r.ok) throw new Error('bot unhealthy');
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ ok: false, error: 'bot unreachable' });
  }
});
// Auth gate for all other /api/* (fail closed)
app.use('/api/', (req, res, next) => {
  if (req.path === '/bot-health') return next();
  return requireAdmin(req, res, next);
});
// Extra strict limit note: per-route limits applied on send/upload handlers below
app.use('/uploads', (req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // attachment prevents HTML execution as page
  res.setHeader('Content-Disposition', 'inline');
  next();
}, express.static(UPLOADS_DIR, { dotfiles: 'deny', setHeaders(res, pth) { if (!pth.match(/\.(jpg|jpeg|png|webp|gif)$/i)) res.setHeader('Content-Type', 'application/octet-stream'); } }));
const allowedUploadExt = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const allowedUploadMime = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
function fileFilter(_req, file, cb) {
  const ext = extname(file.originalname).toLowerCase();
  if (!allowedUploadExt.has(ext)) return cb(new Error('type not allowed'), false);
  cb(null, true);
}
const upload = multer({ dest: UPLOADS_DIR, limits: { fileSize: 5 * 1024 * 1024 }, fileFilter });
// Customer import accepts CSV + Excel (first sheet, phone,name,tags,email columns)
const allowedImportExt = new Set(['.csv', '.xlsx', '.xls']);
function importFileFilter(_req, file, cb) {
  const ext = extname(file.originalname).toLowerCase();
  if (!allowedImportExt.has(ext)) return cb(new Error('import type not allowed'), false);
  cb(null, true);
}
const uploadImport = multer({ dest: UPLOADS_DIR, limits: { fileSize: 5 * 1024 * 1024 }, fileFilter: importFileFilter });
function sniffImageType(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

// ── Encryption at rest for PII stores ──
// Encrypts customers, customer_tags, campaigns, invalid_phones so phone,
// name, email and notes are never plaintext on disk. Key from
// CAMPAIGN_ENCRYPTION_KEY (32 random bytes hex), falling back to a
// SHA-256 of BOT_ADMIN_KEY with a startup warning.
const ENCRYPTED_STORES = new Set(['customers', 'customer_tags', 'campaigns', 'invalid_phones']);
function getEncryptionKey() {
  const explicit = process.env.CAMPAIGN_ENCRYPTION_KEY;
  const raw = explicit || process.env.BOT_ADMIN_KEY || '';
  if (!raw) throw new Error('CAMPAIGN_ENCRYPTION_KEY or BOT_ADMIN_KEY required for at-rest encryption');
  if (!explicit) {
    console.warn('WARN: CAMPAIGN_ENCRYPTION_KEY not set - deriving the encryption key from BOT_ADMIN_KEY. Rotating the admin key makes encrypted campaign data unreadable; set CAMPAIGN_ENCRYPTION_KEY to decouple them.');
  }
  return crypto.createHash('sha256').update(raw).digest();
}
let ENC_KEY = null;
try { ENC_KEY = getEncryptionKey(); } catch {
  console.warn('WARN: no encryption key - PII stores can still be read but writing them will fail (fail closed)');
}

function encryptValue(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return 'ocp-enc:v1:' + iv.toString('hex') + ':' + tag.toString('hex') + ':' + encrypted.toString('base64');
}
function decryptValue(token) {
  if (!token.startsWith('ocp-enc:v1:')) throw new Error('not encrypted');
  const rest = token.slice('ocp-enc:v1:'.length);
  const parts = rest.split(':');
  if (parts.length !== 3) throw new Error('invalid encrypted token');
  const iv = Buffer.from(parts[0], 'hex');
  const tag = Buffer.from(parts[1], 'hex');
  const encrypted = Buffer.from(parts[2], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}
function encryptJson(data) {
  return encryptValue(JSON.stringify(data));
}
function decryptJson(token) {
  return JSON.parse(decryptValue(token));
}
// ── Data helpers (in-memory cache + Postgres write-through) ──
// Replaces the old single-replica assumption ("data/*.json is owned by one
// process; two containers sharing the volume can lost-update"). State now
// lives in shared Postgres campaign_state: replicas hydrate on boot, refresh
// periodically, and serialize their writes per key. load()/save() stay
// synchronous so every route and helper is unchanged. With PG disabled the
// legacy hardened JSON files are used for single-process local dev.
function safeParse(text, fb) {
  try {
    return JSON.parse(text, (k, v) => (k === '__proto__' || k === 'constructor' || k === 'prototype' ? undefined : v));
  } catch (e) {
    throw e;
  }
}
const STORES = ['settings', 'customers', 'customer_tags', 'campaigns', 'invalid_phones', 'media', 'templates'];
const STORE_CACHE = new Map();   // name -> parsed value (decrypted in memory)
// name -> { chain, pending, version, epoch, lastWritten }
//   version: Postgres xmin::text of the row our cached value is based on
//            (null = we have no corresponding row yet).
//   epoch:   bumped whenever our cache is refreshed to a different DB version.
//            Saves queued under an older epoch are stale and get dropped rather
//            than clobbering a value another replica has since written.
const storeMeta = new Map();
let pgClient = null;             // dedicated client for state reads / refresh / hydration
let pgWriteClient = null;        // dedicated client for transactional, CAS-protected writes
let writeChain = Promise.resolve(); // process-wide mutex: one write txn at a time
let refreshTimer = null;

function scrubSettings(obj) {
  // Legacy settings.json held secrets; never keep them in the shared store.
  if (obj && typeof obj === 'object' && !Array.isArray(obj) && ('botAdminKey' in obj || 'botApiUrl' in obj)) {
    const { botAdminKey: _k, botApiUrl: _u, ...rest } = obj;
    return rest;
  }
  return obj;
}
function decodeStoreValue(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.enc === 'string') {
    if (!ENC_KEY) throw new Error('encrypted store but no encryption key');
    return scrubSettings(decryptJson(raw.enc));
  }
  return raw.data === undefined ? null : scrubSettings(raw.data);
}
function encodeStoreValue(name, data) {
  // Encrypt PII at rest in Postgres just as the JSON files were encrypted.
  return (ENCRYPTED_STORES.has(name) && ENC_KEY) ? { enc: encryptJson(data) } : { data };
}
function decodeFileValue(name, raw) {
  let value;
  if (ENCRYPTED_STORES.has(name) && ENC_KEY) {
    try {
      value = decryptJson(raw);
    } catch {
      // Existing plaintext file: parse it; hydration re-saves it encrypted.
      value = safeParse(raw, null);
    }
  } else {
    value = safeParse(raw, null);
  }
  if (value === null || value === undefined) throw new Error('empty');
  return scrubSettings(value);
}
function saveFileSync(name, data) {
  const p = join(DATA_DIR, `${name}.json`);
  const tmp = `${p}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  let json = JSON.stringify(data, null, 2);
  if (ENCRYPTED_STORES.has(name)) {
    // Fail closed: never write PII stores in plaintext just because the key
    // is missing.
    if (!ENC_KEY) throw new Error(`refusing to write ${name} unencrypted: CAMPAIGN_ENCRYPTION_KEY is not set`);
    json = encryptJson(data);
  }
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeFileSync(fd, json);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, p);
  try {
    const dfd = openSync(DATA_DIR, 'r');
    try { fsyncSync(dfd); } finally { closeSync(dfd); }
  } catch {}
}
function load(name, fb = []) {
  if (!/^[a-z_]+$/.test(name)) throw new Error('invalid store');
  return STORE_CACHE.has(name) ? STORE_CACHE.get(name) : fb;
}
function getStoreMeta(name) {
  let meta = storeMeta.get(name);
  if (!meta) {
    meta = { chain: Promise.resolve(), pending: 0, version: null, epoch: 0, lastWritten: 0 };
    storeMeta.set(name, meta);
  }
  return meta;
}
// Emit a structured, secret-free record whenever optimistic concurrency
// rejects a write. Operators can alert on `op: store-write-conflict`.
function logStoreConflict(name, cachedVersion, dbVersion, action) {
  console.error(JSON.stringify({
    ts: new Date().toISOString(), op: 'store-write-conflict', store: name,
    cachedVersion, dbVersion, action,
  }));
}
// Adopt a freshly read DB row into the local cache and invalidate saves that
// were queued against the older value. Returns true if the row was adopted.
function adoptDbRow(name, value, version, meta) {
  if (value === null || value === undefined) return false;
  // Never swap campaign state out from under an in-process send: the sender owns it.
  if (name === 'campaigns' && activeSenders.size > 0) return false;
  STORE_CACHE.set(name, value);
  meta.version = version;
  meta.lastWritten = Date.now();
  meta.epoch++;
  return true;
}
// One write transaction at a time on the dedicated write connection. Other
// replicas are fenced out by the advisory lock taken inside casWrite.
function enqueueDbWrite(fn) {
  const run = writeChain.then(fn, fn);
  writeChain = run.catch(() => {});
  return run;
}
// Connect (or reconnect) the dedicated transactional write client.
async function ensureWriteClient() {
  if (pgWriteClient) return pgWriteClient;
  if (!CAMPAIGN_PG_ENABLED) return null;
  const client = new pg.Client({ connectionString: CAMPAIGN_DATABASE_URL, connectionTimeoutMillis: 5000 });
  client.on('error', (e) => console.error(JSON.stringify({
    ts: new Date().toISOString(), op: 'store-write-client-error', error: String(e.message || e),
  })));
  try {
    await client.connect();
  } catch (e) {
    try { await client.end(); } catch {}
    throw e;
  }
  pgWriteClient = client;
  return client;
}
// Optimistic-concurrency write-through. Inside a single transaction we take an
// advisory lock keyed by the store name, re-read the row, and overwrite it ONLY
// if its version (Postgres xmin) still matches the version our cached value was
// based on. If another replica changed the key meanwhile we do not clobber it:
// we adopt the winner's value and bump the epoch so saves queued against our now
// stale state are dropped rather than written. save() stays synchronous.
async function casWrite(name, payload, meta) {
  const cachedVersion = meta.version;
  const client = await ensureWriteClient();
  let conflicted = false, dbValue = null, dbVersion = null, newVersion = null;
  try {
    await enqueueDbWrite(async () => {
      await client.query('BEGIN');
      try {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [name]);
        const { rows } = await client.query(
          'SELECT value, xmin::text AS ver FROM campaign_state WHERE key = $1', [name]);
        const current = rows[0];
        const currentVer = current ? current.ver : null;
        if (currentVer === cachedVersion) {
          const r = await client.query(
            `INSERT INTO campaign_state (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
             RETURNING xmin::text AS ver`,
            [name, payload],
          );
          newVersion = r.rows?.[0]?.ver ?? null;
        } else {
          conflicted = true;
          dbVersion = currentVer;
          dbValue = current ? decodeStoreValue(current.value) : null;
        }
        await client.query('COMMIT');
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch {}
        throw e;
      }
    });
  } catch (e) {
    // A failed transaction leaves this connection unusable; force a reconnect.
    if (pgWriteClient === client) {
      try { await client.end(); } catch {}
      pgWriteClient = null;
    }
    throw e;
  }
  if (conflicted) {
    const adopted = adoptDbRow(name, dbValue, dbVersion, meta);
    logStoreConflict(name, cachedVersion, dbVersion,
      adopted ? 'refreshed-to-winner' : 'skipped-no-swap');
    if (!dbValue) STORE_CACHE.delete(name);
    return;
  }
  meta.version = newVersion;
}
function save(name, data) {
  if (!/^[a-z_]+$/.test(name)) throw new Error('invalid store');
  STORE_CACHE.set(name, data);
  const meta = getStoreMeta(name);
  meta.pending++;
  meta.lastWritten = Date.now();
  const baseEpoch = meta.epoch;
  if (!pgClient || !pgWriteClient) {
    // Legacy dev / degraded path: synchronous durable write, no async work to flush.
    try { saveFileSync(name, data); } catch (e) {
      console.error(JSON.stringify({ ts: new Date().toISOString(), op: 'store-write-failed', store: name, error: String(e.message || e) }));
    }
    meta.pending = Math.max(0, meta.pending - 1);
    return;
  }
  const payload = JSON.stringify(encodeStoreValue(name, data));
  // Per-key chain keeps same-key saves in call order; the global write mutex in
  // casWrite prevents transactions on different keys from overlapping.
  meta.chain = meta.chain.then(async () => {
    try {
      if (baseEpoch !== meta.epoch) {
        // Our cache moved to a newer DB version after this save was queued:
        // the payload is stale, so drop it instead of clobbering the winner.
        logStoreConflict(name, meta.version, meta.version, 'stale-save-skipped');
        return;
      }
      await casWrite(name, payload, meta);
      meta.lastWritten = Date.now();
    } catch (e) {
      console.error(JSON.stringify({ ts: new Date().toISOString(), op: 'store-write-failed', store: name, error: String(e.message || e) }));
      // Last resort: keep a durable local copy so a crash cannot lose the write.
      try { saveFileSync(name, data); } catch {}
    } finally {
      meta.pending = Math.max(0, meta.pending - 1);
    }
  });
}
async function flushStores() {
  await Promise.all([...storeMeta.values()].map(m => m.chain.catch(() => {})));
  await writeChain.catch(() => {});
}
function corruptBackup(name, err) {
  const p = join(DATA_DIR, `${name}.json`);
  try {
    const bak = `${p}.corrupt-${Date.now()}.bak`;
    renameSync(p, bak);
    console.error(JSON.stringify({ ts: new Date().toISOString(), op: 'load-corrupt', store: name, backup: bak, error: String(err?.message || err) }));
  } catch {}
}
function hydrateFrom(rows) {
  const seen = new Set();
  for (const row of rows) {
    try {
      const value = decodeStoreValue(row.value);
      if (value === null || value === undefined) continue;
      STORE_CACHE.set(row.key, value);
      // Remember the row version our cached value came from. Every later write
      // is a CAS against this token (see casWrite), so a stale replica can never
      // silently overwrite a row another replica has changed in the meantime.
      storeMeta.set(row.key, {
        chain: Promise.resolve(), pending: 0, version: row.ver ?? null,
        epoch: 0, lastWritten: Date.now(),
      });
      seen.add(row.key);
    } catch (e) {
      console.error(JSON.stringify({ ts: new Date().toISOString(), op: 'store-decode-failed', store: row.key, error: String(e.message || e) }));
    }
  }
  return seen;
}
function hydrateFromFiles(seen = new Set()) {
  for (const name of STORES) {
    if (seen.has(name)) continue;
    const p = join(DATA_DIR, `${name}.json`);
    if (!existsSync(p)) continue;
    try {
      const raw = readFileSync(p, 'utf-8');
      const value = decodeFileValue(name, raw);
      STORE_CACHE.set(name, value);
      // No PG row exists yet: version null makes the first write an INSERT.
      storeMeta.set(name, { chain: Promise.resolve(), pending: 0, version: null, epoch: 0, lastWritten: Date.now() });
      seen.add(name);
      // Legacy secrets were scrubbed on hydration; rewrite the file encrypted
      // so the next boot starts clean, and migrate it into PG when enabled.
      if (!raw.startsWith('ocp-enc:v1:') || pgClient) save(name, value);
    } catch (e) {
      corruptBackup(name, e);
    }
  }
  return seen;
}
function startStoreRefresh() {
  const ms = parseInt(process.env.CAMPAIGN_PG_REFRESH_MS || '5000', 10);
  if (!Number.isFinite(ms) || ms < 1000) return;
  refreshTimer = setInterval(async () => {
    if (!pgClient) return;
    try {
      const { rows } = await pgClient.query('SELECT key, value, xmin::text AS ver FROM campaign_state');
      for (const row of rows) {
        const meta = storeMeta.get(row.key);
        if (meta?.pending) continue;                       // our own write is in flight
        // Our own last write already advanced meta.version: adopting it again is
        // a no-op. A different version means another replica changed the row.
        if (meta && row.ver === meta.version) continue;
        const value = decodeStoreValue(row.value);
        if (value === null || value === undefined) continue;
        if (meta) {
          adoptDbRow(row.key, value, row.ver, meta);
        } else {
          STORE_CACHE.set(row.key, value);
          storeMeta.set(row.key, { chain: Promise.resolve(), pending: 0, version: row.ver ?? null, epoch: 0, lastWritten: Date.now() });
        }
      }
    } catch (e) {
      console.error(JSON.stringify({ ts: new Date().toISOString(), op: 'store-refresh-failed', error: String(e.message || e) }));
    }
  }, ms);
  refreshTimer.unref();
}
async function initStore() {
  if (CAMPAIGN_PG_ENABLED) {
    try {
      pgClient = new pg.Client({ connectionString: CAMPAIGN_DATABASE_URL, connectionTimeoutMillis: 5000 });
      await pgClient.connect();
      // Safety net for runners that boot before the bot migration runs.
      await pgClient.query(`CREATE TABLE IF NOT EXISTS campaign_state (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      // Writes use a dedicated connection so their BEGIN/COMMIT pairs cannot
      // interleave with hydration/refresh reads on pgClient.
      await ensureWriteClient();
      const { rows } = await pgClient.query('SELECT key, value, xmin::text AS ver FROM campaign_state');
      // Only lift legacy JSON stores that have NO PG row. Passing `seen` also
      // preserves each hydrated row's version token — without it a file-backed
      // store would be re-saved on every boot with a null version, turning the
      // next write into a spurious conflict.
      const seen = hydrateFrom(rows);
      hydrateFromFiles(seen);
      startStoreRefresh();
      console.log('Campaign state: Postgres (campaign_state)');
      return;
    } catch (e) {
      console.error(JSON.stringify({ ts: new Date().toISOString(), op: 'store-pg-unavailable', error: String(e.message || e), fallback: 'json' }));
      try { await pgClient?.end(); } catch {}
      try { await pgWriteClient?.end(); } catch {}
      pgClient = null;
      pgWriteClient = null;
    }
  }
  hydrateFromFiles();
  console.log('Campaign state: JSON files (legacy)');
}
function uid() { return crypto.randomUUID(); }

// ═══════════════════════════════════════════
// SETTINGS (safe, env-only secrets)
// ═══════════════════════════════════════════
const DEFAULT_SETTINGS = {
  delayMs: 5000,
  batchSize: 3,
  dailySendCap: 250,
  brandName: '',
  brandLogo: '',
  brandColor: '#ea580c',
  footerText: 'Sent via OCP Campaign Runner',
  defaultCountryCode: '91',
};
function getSettings() {
  let stored = {};
  try { stored = load('settings', {}); } catch { stored = {}; }
  return {
    delayMs: typeof stored.delayMs === 'number' ? stored.delayMs : DEFAULT_SETTINGS.delayMs,
    batchSize: typeof stored.batchSize === 'number' ? stored.batchSize : DEFAULT_SETTINGS.batchSize,
    dailySendCap: typeof stored.dailySendCap === 'number' ? stored.dailySendCap : DEFAULT_SETTINGS.dailySendCap,
  };
}
// IST calendar day (YYYY-MM-DD) — the operator's wall clock. All dashboard
// day buckets and the daily cap use this so evening sends land on the right day.
function istDay(ts) {
  if (ts === undefined || ts === null) return null;
  const d = new Date(typeof ts === 'number' ? ts : ts);
  if (Number.isNaN(d.getTime())) return null;
  try {
    return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  } catch {
    return d.toISOString().slice(0, 10);
  }
}
// Messages successfully sent today (IST day) — enforced by checkDailyCap.
// Scans live results + archives so resume-all restarts count exactly once.
function sentToday() {
  const day = istDay(Date.now());
  let n = 0;
  try {
    for (const c of load('campaigns')) {
      for (const bucket of [c.results, c.resultsArchive]) {
        if (!Array.isArray(bucket)) continue;
        for (const r of bucket) {
          if (r.ok && istDay(r.sentAt) === day) n++;
        }
      }
    }
  } catch { /* ignore */ }
  return n;
}
function checkDailyCap(additional) {
  const { dailySendCap: cap } = getSettings();
  if (!cap || cap <= 0) return { ok: true, sent: sentToday(), cap: 0, unique24h: uniqueSent24h() };
  const sent = sentToday();
  if (sent + (additional || 0) > cap) {
    return { ok: false, sent, cap, error: `daily send cap reached (${sent}/${cap} sent today)` };
  }
  // Tier guard: Meta counts UNIQUE users per rolling 24h, not calendar-day sends.
  const uniq = uniqueSent24h();
  if (uniq.size + (additional || 0) > cap) {
    return { ok: false, sent, cap, error: `unique-recipient guard reached (${uniq.size}/${cap} in trailing 24h)` };
  }
  return { ok: true, sent, cap, unique24h: uniq.size };
}
// Remaining sendable count under BOTH guards (calendar-day sends and
// trailing-24h uniques). Infinity when uncapped. Read fresh on every call.
function capRoom() {
  const { dailySendCap: cap } = getSettings();
  if (!cap || cap <= 0) return { room: Infinity, cap: 0, sent: sentToday(), unique: uniqueSent24h().size, binding: 'none' };
  const sent = sentToday();
  const unique = uniqueSent24h().size;
  const dayRoom = cap - sent;
  const uniqueRoom = cap - unique;
  return { room: Math.max(0, Math.min(dayRoom, uniqueRoom)), cap, sent, unique, binding: dayRoom <= uniqueRoom ? 'day' : 'unique' };
}
// Clamp a recipient list to what the cap allows right now.
// Never rejects partial room: { keep, deferred, note }.
// Rejects only when NOTHING fits: { rejected: true, error, status: 429 }.
function clampToCap(phones) {
  const list = Array.isArray(phones) ? phones : [];
  const { room, cap, sent, unique, binding } = capRoom();
  if (!Number.isFinite(room)) return { keep: list, deferred: 0, note: null, rejected: false };
  if (room <= 0) {
    const error = binding === 'unique'
      ? `unique-recipient guard reached (${unique}/${cap} in trailing 24h) — no room left today`
      : `daily send cap reached (${sent}/${cap} sent today)`;
    return { keep: [], deferred: list.length, note: null, rejected: true, error, status: 429 };
  }
  if (list.length <= room) return { keep: list, deferred: 0, note: null, rejected: false };
  const deferred = list.length - room;
  return {
    keep: list.slice(0, room), deferred, rejected: false,
    note: `daily cap ${cap}: sending first ${room} of ${list.length} — ${deferred} deferred (raise the cap in Settings or resume tomorrow)`,
  };
}
// Distinct phones successfully messaged in the trailing 24h (live + archive).
function uniqueSent24h() {
  const cutoff = Date.now() - 86400000;
  const set = new Set();
  try {
    for (const c of load('campaigns')) {
      for (const bucket of [c.results, c.resultsArchive]) {
        if (!Array.isArray(bucket)) continue;
        for (const r of bucket) {
          if (!r.ok) continue;
          const t = Date.parse(r.sentAt);
          if (!Number.isNaN(t) && t >= cutoff && r.phone) set.add(normPhone(r.phone));
        }
      }
    }
  } catch { /* ignore */ }
  return set;
}
// Delivered phones for ONE campaign across live results AND the archive.
// The archive holds deliveries from before a resume-all restart; ignoring
// it makes resume-pending re-send already-delivered contacts. Normalized,
// so format drift cannot slip a delivered number back into pending.
function deliveredPhones(c) {
  const set = new Set();
  if (!c) return set;
  for (const bucket of [c.results, c.resultsArchive]) {
    if (!Array.isArray(bucket)) continue;
    for (const r of bucket) {
      if (!r.ok) continue;
      const n = normPhone(r.phone);
      if (n) set.add(n);
    }
  }
  return set;
}
// Learned blocklist: numbers WhatsApp reports as unregistered. Auto-skipped
// before any send attempt so dead numbers never count as sends.
function loadBlocklist() {
  try {
    const b = load('invalid_phones', []);
    return Array.isArray(b) ? new Set(b.map(String).filter(Boolean)) : new Set();
  } catch { return new Set(); }
}
function addToBlocklist(phones) {
  if (!phones || phones.length === 0) return;
  try {
    const set = loadBlocklist();
    let dirty = false;
    for (const p of phones) {
      const n = normPhone(p);
      if (isSendablePhone(n) && !set.has(n)) { set.add(n); dirty = true; }
    }
    if (dirty) save('invalid_phones', [...set].slice(-20000));
  } catch { /* ignore */ }
}
function seedBlocklistFromResults() {
  try {
    const found = [];
    for (const c of load('campaigns')) {
      for (const bucket of [c.results, c.resultsArchive]) {
        if (!Array.isArray(bucket)) continue;
        for (const r of bucket) {
          if (!r.ok && /not registered on WhatsApp/i.test(r.error || '')) found.push(r.phone);
        }
      }
    }
    if (found.length > 0) {
      const before = loadBlocklist().size;
      addToBlocklist(found);
      clog(null, 'blocklist-seed', { added: loadBlocklist().size - before });
    }
  } catch { /* ignore */ }
}
function publicSettings() {
  let stored = {};
  try { stored = load('settings', {}); } catch { stored = {}; }
  // never expose botAdminKey/botApiUrl from file; use env
  const s = getSettings();
  return {
    botApiUrl: BOT_API_URL,
    configured: Boolean(BOT_ADMIN_KEY),
    delayMs: s.delayMs,
    batchSize: Math.min(20, Math.max(1, s.batchSize || DEFAULT_SETTINGS.batchSize)),
    dailySendCap: s.dailySendCap,
    sentToday: sentToday(),
    unique24h: uniqueSent24h().size,
    blockedCount: loadBlocklist().size,
    brandName: typeof stored.brandName === 'string' ? stored.brandName.slice(0, 100) : '',
    brandLogo: typeof stored.brandLogo === 'string' ? stored.brandLogo.slice(0, 512) : '',
    brandColor: typeof stored.brandColor === 'string' ? stored.brandColor.slice(0, 20) : DEFAULT_SETTINGS.brandColor,
    footerText: typeof stored.footerText === 'string' ? stored.footerText.slice(0, 200) : DEFAULT_SETTINGS.footerText,
    defaultCountryCode: typeof stored.defaultCountryCode === 'string' ? stored.defaultCountryCode.slice(0, 4) : '91',
  };
}
app.get('/api/settings', (_req, res) => {
  res.json(publicSettings());
});
app.put('/api/settings', (req, res) => {
  const b = req.body || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
  if (has('botApiUrl') || has('botAdminKey') || has('__proto__') || has('constructor') || has('prototype')) {
    return res.status(400).json({ error: 'botApiUrl/botAdminKey not configurable via API' });
  }
  const out = {};
  try { out._prev = load('settings', {}); } catch { out._prev = {}; }
  const prev = out._prev;
  delete out._prev;
  if (b.delayMs !== undefined) {
    const d = Number(b.delayMs);
    if (!Number.isInteger(d) || d < 500 || d > 10000) return res.status(400).json({ error: 'delayMs must be 500-10000' });
    out.delayMs = d;
  } else out.delayMs = prev.delayMs ?? DEFAULT_SETTINGS.delayMs;
  if (b.batchSize !== undefined) {
    const n = Number(b.batchSize);
    if (!Number.isInteger(n) || n < 1 || n > 20) return res.status(400).json({ error: 'batchSize must be 1-20' });
    out.batchSize = n;
  } else out.batchSize = prev.batchSize ?? DEFAULT_SETTINGS.batchSize;
  if (b.dailySendCap !== undefined) {
    const n = Number(b.dailySendCap);
    if (!Number.isInteger(n) || n < 0 || n > 10000) {
      return res.status(400).json({ error: 'dailySendCap must be 0 (unlimited) or 1-10000' });
    }
    out.dailySendCap = n;
  } else out.dailySendCap = prev.dailySendCap ?? DEFAULT_SETTINGS.dailySendCap;
  if (b.brandName !== undefined) {
    if (typeof b.brandName !== 'string' || b.brandName.length > 100) return res.status(400).json({ error: 'invalid brandName' });
    out.brandName = b.brandName;
  } else out.brandName = prev.brandName ?? '';
  if (b.brandLogo !== undefined) {
    if (typeof b.brandLogo !== 'string' || b.brandLogo.length > 512) return res.status(400).json({ error: 'invalid brandLogo' });
    if (b.brandLogo && !/^https?:\/\//i.test(b.brandLogo) && !/^\/uploads\/(?:\d+\/)?[^/]+$/.test(b.brandLogo)) {
      return res.status(400).json({ error: 'brandLogo must be http(s) or /uploads/' });
    }
    out.brandLogo = b.brandLogo;
  } else out.brandLogo = prev.brandLogo ?? '';
  if (b.brandColor !== undefined) {
    if (typeof b.brandColor !== 'string' || !/^#[0-9a-fA-F]{3,8}$/.test(b.brandColor)) return res.status(400).json({ error: 'invalid brandColor' });
    out.brandColor = b.brandColor;
  } else out.brandColor = prev.brandColor ?? DEFAULT_SETTINGS.brandColor;
  if (b.footerText !== undefined) {
    if (typeof b.footerText !== 'string' || b.footerText.length > 200) return res.status(400).json({ error: 'invalid footerText' });
    out.footerText = b.footerText;
  } else out.footerText = prev.footerText ?? DEFAULT_SETTINGS.footerText;
  if (b.defaultCountryCode !== undefined) {
    if (typeof b.defaultCountryCode !== 'string' || !/^\d{1,4}$/.test(b.defaultCountryCode)) return res.status(400).json({ error: 'invalid defaultCountryCode' });
    out.defaultCountryCode = b.defaultCountryCode;
  } else out.defaultCountryCode = prev.defaultCountryCode ?? '91';
  save('settings', out);
  clog(null, 'settings-update', {});
  res.json({ ok: true });
});

// ── Customer helpers ──
function isSendablePhone(phone) {
  return typeof phone === 'string' && /^[0-9]{10}$/.test(phone);
}
function normPhone(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (d.length === 10) return d;
  if (d.length === 12 && d.startsWith('91')) return d.slice(2);
  if (d.length === 11 && d.startsWith('0')) return d.slice(1);
  return d;
}
// ── Customer merge (bot + local file) ──
// Bot is source of truth for phone/name/email/order stats; local file holds
// imported/manual contacts plus notes/tags. Merge dedupes by normalized phone.
// Overlap: prefer richer record — bot id/stats kept, local name/tags/notes/email
// fill in when bot fields are empty; tags are unioned. Local-only keeps source:'local'.
function loadLocalCustomers() {
  const lc = load('customers');
  return Array.isArray(lc) ? lc : [];
}
function loadLocalTagsMap() {
  const t = load('customer_tags', {});
  return (t && typeof t === 'object' && !Array.isArray(t)) ? t : {};
}
function unionTags(...lists) {
  const set = new Set();
  for (const l of lists) {
    if (!Array.isArray(l)) continue;
    for (const t of l) {
      const s = String(t || '').trim().slice(0, 50);
      if (s) set.add(s);
    }
  }
  return [...set];
}
function normalizeBotCustomer(c, localTags) {
  const phone = normPhone(c.phone);
  const tags = unionTags(localTags[phone], localTags[c.phone]);
  return {
    id: String(c.id), phone, name: c.name || '', tags,
    email: c.email || '', total_orders: c.total_orders, total_spent: c.total_spent,
    createdAt: c.created_at, last_seen_at: c.last_seen_at, source: 'bot',
  };
}
function normalizeLocalCustomer(c, localTags) {
  const phone = normPhone(c.phone);
  const tags = unionTags(c.tags, localTags[phone], localTags[c.phone]);
  return {
    id: c.id || String(phone), phone, name: c.name || '', tags,
    email: c.email || '', notes: c.notes || '',
    total_orders: c.total_orders, total_spent: c.total_spent,
    createdAt: c.createdAt || c.addedAt, source: 'local',
  };
}
function mergeCustomerLists(botCustomers, localCustomers) {
  const map = new Map();
  for (const b of botCustomers) {
    const np = normPhone(b.phone);
    if (!np) continue;
    if (map.has(np)) {
      const ex = map.get(np);
      ex.tags = unionTags(ex.tags, b.tags);
      if (!ex.name && b.name) ex.name = b.name;
      if (!ex.email && b.email) ex.email = b.email;
      continue;
    }
    map.set(np, { ...b, phone: np });
  }
  for (const l of localCustomers) {
    const np = normPhone(l.phone);
    if (!np) continue;
    if (map.has(np)) {
      const ex = map.get(np);
      map.set(np, {
        ...ex,
        localId: l.id || ex.localId,
        name: ex.name || l.name || '',
        email: ex.email || l.email || '',
        notes: l.notes || ex.notes || '',
        tags: unionTags(ex.tags, l.tags),
        total_orders: ex.total_orders ?? l.total_orders,
        total_spent: ex.total_spent ?? l.total_spent,
        createdAt: ex.createdAt || l.createdAt,
        source: 'bot',
      });
    } else {
      map.set(np, { ...l, phone: np, source: 'local' });
    }
  }
  return [...map.values()];
}
// Full bot list via offset pagination (bot caps limit at 2000/page).
// Without this, bot contacts beyond the freshest 2000 are invisible to
// audience resolution AND render with empty names in byPhone.
async function fetchAllBotCustomers({ search = '' } = {}) {
  const all = [];
  let total = null;
  for (let page = 0; page < 10; page++) {
    const q = `?limit=2000&offset=${page * 2000}${search ? `&search=${encodeURIComponent(search)}` : ''}`;
    const data = await botApi(`/admin/customers${q}`, { timeoutMs: 15000 });
    const batch = Array.isArray(data.customers) ? data.customers : [];
    if (typeof data.total === 'number') total = data.total;
    all.push(...batch);
    if (batch.length < 2000) break;
  }
  return { customers: all, total };
}
async function getMergedCustomers({ search = '' } = {}) {
  const localRaw = loadLocalCustomers();
  const localTags = loadLocalTagsMap();
  let botRaw = null;
  let botTotal = null;
  let botOk = false;
  if (BOT_ADMIN_KEY) {
    try {
      const data = await fetchAllBotCustomers({ search });
      botRaw = data.customers || [];
      botTotal = typeof data.total === 'number' ? data.total : null;
      botOk = true;
    } catch (err) { clog(null, 'customers-bot-fallback', {}); }
  }
  if (!botOk) {
    let locals = localRaw.map(c => normalizeLocalCustomer(c, localTags));
    if (search) {
      const q = search.toLowerCase();
      locals = locals.filter(c => String(c.phone || '').includes(q) || String(c.name || '').toLowerCase().includes(q));
    }
    return { customers: locals, botOk: false, botTotal: null };
  }
  const botNormed = (botRaw || []).map(c => normalizeBotCustomer(c, localTags));
  let localNormed = localRaw.map(c => normalizeLocalCustomer(c, localTags));
  if (search) {
    const q = search.toLowerCase();
    localNormed = localNormed.filter(c => String(c.phone || '').includes(q) || String(c.name || '').toLowerCase().includes(q));
  }
  return { customers: mergeCustomerLists(botNormed, localNormed), botOk: true, botTotal };
}
async function allCustomers() {
  const { customers } = await getMergedCustomers();
  return customers;
}
function modeOf(campaign) {
  if (campaign.recipientMode) return campaign.recipientMode;
  if (campaign.recipientTag && campaign.recipientTag !== 'all') return 'tag';
  return 'all';
}
function validatePhoneList(list) {
  const seen = new Set();
  let skipped = 0;
  if (!Array.isArray(list)) return { phones: [], skipped: 0 };
  if (list.length > 2000) list = list.slice(0, 2000);
  for (const raw of list) {
    const p = normPhone(raw);
    if (isSendablePhone(p)) seen.add(p);
    else skipped++;
  }
  return { phones: [...seen], skipped };
}
async function resolvePhonesAsync(campaign) {
  const blocked = loadBlocklist();
  const stripBlocked = (phones) => {
    if (blocked.size === 0) return { phones, blocked: 0 };
    const kept = phones.filter(p => !blocked.has(normPhone(p)));
    return { phones: kept, blocked: phones.length - kept.length };
  };
  if (modeOf(campaign) === 'custom') {
    const v = validatePhoneList(campaign.recipientPhones);
    const s = stripBlocked(v.phones);
    return { phones: s.phones, skipped: v.skipped + s.blocked, blocked: s.blocked };
  }
  const customers = await allCustomers();
  let filtered = customers;
  if (modeOf(campaign) === 'tag' && campaign.recipientTag && campaign.recipientTag !== 'all') {
    filtered = customers.filter(c => (c.tags || []).includes(campaign.recipientTag));
  }
  const seen = new Set();
  let skipped = 0;
  for (const c of filtered) {
    const p = normPhone(c.phone);
    if (isSendablePhone(p)) seen.add(p);
    else skipped++;
  }
  const s = stripBlocked([...seen]);
  return { phones: s.phones, skipped: skipped + s.blocked, blocked: s.blocked };
}

// ── Image resolver (centralized SSRF policy) ──
function resolveImagePayload(imageUrl) {
  if (!imageUrl) return '';
  if (/^https?:\/\//i.test(imageUrl)) {
    // Centralized external URL validation (allowlist + private IP).
    // When IMAGE_ALLOWLIST is empty, this rejects all http(s) (uploads-only mode).
    validateExternalImageUrlSync(imageUrl);
    return imageUrl;
  }
  const dm = /^data:image\/(jpeg|png|webp|gif);base64,(.*)$/i.exec(imageUrl);
  if (dm) {
    if (dm[2].length > 7 * 1024 * 1024) throw new Error('image too large (max 5MB)');
    // Validate decoded payload, not just MIME declaration
    let buf;
    try {
      buf = Buffer.from(dm[2], 'base64');
    } catch {
      throw new Error('invalid image data');
    }
    if (buf.length > 5 * 1024 * 1024) throw new Error('image too large (max 5MB)');
    const sniff = sniffImageType(buf);
    if (!sniff) throw new Error('invalid image content');
    return dm[2];
  }
  // accept /uploads/<file> and /uploads/<rid>/<file>
  const m = /^\/uploads\/(?:\d+\/)?([^/]+)$/.exec(imageUrl);
  if (!m) throw new Error('image must be an http(s) URL or a library image');
  const filename = m[1];
  if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) throw new Error('invalid image path');
  const resolvedUploads = resolve(UPLOADS_DIR);
  const fp = resolve(UPLOADS_DIR, filename);
  // containment: file must be directly under UPLOADS_DIR (flat runner store)
  // tenant uploads live on bot; runner only serves its own library
  if (fp !== join(resolvedUploads, filename)) throw new Error('invalid image path');
  if (!existsSync(fp)) throw new Error('image file not found on server');
  // Symlink escape check: realpath must stay inside UPLOADS_DIR
  try {
    const real = realpathSync(fp);
    const realUploads = realpathSync(resolvedUploads);
    if (real !== join(realUploads, filename) && !real.startsWith(realUploads + sep)) {
      throw new Error('invalid image path');
    }
  } catch (e) {
    if (e.message === 'invalid image path') throw e;
    // realpathSync throws on missing file, but existsSync already checked; treat as not found
    throw new Error('image file not found on server');
  }
  const buf = readFileSync(fp);
  if (buf.length > 5 * 1024 * 1024) throw new Error('image too large (max 5MB)');
  const sniff = sniffImageType(buf);
  if (!sniff) throw new Error('invalid image content');
  return buf.toString('base64');
}

// ── Merge tags ──
function renderMessage(template, contact, settings, variables) {
  const vars = {
    name: contact?.name || '',
    phone: contact?.phone || '',
    brand_name: settings.brandName || '',
    time: new Date().toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }),
    ...(variables || {}),
  };
  return String(template || '').replace(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g, (m, k) =>
    Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k] ?? '') : m,
  );
}
function sanitizeVariables(v) {
  const out = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  // Reserved: contact/system tags always win in renderMessage — user variables
  // must not clobber them (e.g. an empty `name` row blanked every recipient).
  const reserved = new Set(['name', 'phone', 'brand_name', 'time']);
  for (const [k, val] of Object.entries(v).slice(0, 20)) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k)) continue;
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (reserved.has(k)) continue;
    out[k] = String(val ?? '').slice(0, 200);
  }
  return out;
}

// ── Bot API helper (timeout + ok check, no secret leak) ──
async function botApi(path, opts = {}) {
  const cfg = getBotConfig();
  if (!cfg.key) throw Object.assign(new Error('bot admin key not configured'), { status: 500 });
  const url = `${cfg.url}${path}`;
  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs || 15000;
  const to = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...opts,
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', 'X-Admin-Key': cfg.key, ...(opts.headers || {}) },
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const err = new Error(data?.error || `bot API ${res.status}`);
      err.status = res.status;
      err.retryAfter = res.headers.get('retry-after');
      err.data = undefined;
      throw err;
    }
    return data;
  } catch (e) {
    if (e.name === 'AbortError') {
      const err = new Error('bot request timeout');
      err.status = 504;
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(to);
  }
}

// ── SMS sending (Twilio-compatible) ──
async function sendSMS({ to, message, mediaUrl } = {}) {
  if (!phone || typeof phone !== 'string') throw Object.assign(new Error('SMS "to" is required'), { status: 400 });
  const norm = normPhone(phone);
  if (!isSendablePhone(norm)) throw Object.assign(new Error('invalid phone'), { status: 400 });

  // Check daily SMS limit
  resetDailyCounter();
  if (smsDailyCount >= SMS_DAILY_LIMIT) {
    throw Object.assign(new Error(`Daily SMS limit (${SMS_DAILY_LIMIT}) reached. Try again tomorrow.`), { status: 429 });
  }

  // Determine which gateway to use
  const useCustomGateway = SMS_GATEWAY_URL && SMS_API_KEY;

  let res;
  if (useCustomGateway) {
    // Use your own SMS gateway
    const form = new URLSearchParams();
    form.append('to', norm);
    form.append('from', SMS_FROM_NUMBER);
    form.append('message', message.slice(0, 1600));
    if (mediaUrl) form.append('media_url', mediaUrl);

    res = await fetch(SMS_GATEWAY_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${SMS_API_KEY}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form,
    });
  } else if (SMS_API_URL && SMS_ACCOUNT_SID && SMS_AUTH_TOKEN) {
    // Use Twilio
    const url = SMS_API_URL.replace('{ACCOUNT_SID}', SMS_ACCOUNT_SID);
    const form = new URLSearchParams();
    form.append('To', norm);
    form.append('From', SMS_FROM_NUMBER);
    form.append('Body', message.slice(0, 1600));
    if (mediaUrl) form.append('MediaUrl', mediaUrl);

    res = await fetch(url, {
      method: 'POST',
      headers: { 'Authorization': 'Basic ' + Buffer.from(`${SMS_ACCOUNT_SID}:${SMS_AUTH_TOKEN}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
    });
  } else {
    throw Object.assign(new Error('SMS not configured. Set SMS_GATEWAY_URL+SMS_API_KEY for your own gateway, or SMS_API_URL+SMS_ACCOUNT_SID+SMS_AUTH_TOKEN for Twilio.'), { status: 500 });
  }

  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const err = new Error(data?.message || `SMS API ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }

  // Increment daily count on successful send
  incrementSmsCount();
  return data;
}

// ── WhatsApp SMS sending (free, via bot/Evolution GO) ──
async function sendWhatsApp({ to, message, mediaUrl } = {}) {
  // WhatsApp is free via Evolution GO - no SMS provider needed
  if (!BOT_API_URL || !BOT_ADMIN_KEY) {
    throw Object.assign(new Error('Bot not configured (set BOT_API_URL, BOT_ADMIN_KEY)'), { status: 500 });
  }
  if (!phone || typeof phone !== 'string') throw Object.assign(new Error('SMS "to" is required'), { status: 400 });
  const norm = normPhone(phone);
  if (!isSendablePhone(norm)) throw Object.assign(new Error('invalid phone'), { status: 400 });
  const res = await botApi(`/admin/conversations/${encodeURIComponent(norm)}/send`, {
    method: 'POST',
    body: JSON.stringify({ phone: norm, message: message.slice(0, 1600) }),
  });
  return data || { ok: true, messageId: `wa-${Date.now()}` };
}

async function botApiWithRetry(path, opts = {}, retries = 3) {
  let attempt = 0;
  let delayMs = 1000;
  while (true) {
    try {
      return await botApi(path, opts);
    } catch (e) {
      const status = e.status || 0;
      // 504 = our own abort (unknown outcome on non-idempotent sends) — never
      // auto-retry; surface it so the caller records `unknown`, not `failed`.
      const retryable = status === 429 || status === 502 || status === 503;
      if (!retryable || attempt >= retries) throw e;
      let wait = delayMs;
      if (status === 429 && e.retryAfter) {
        const ra = parseInt(String(e.retryAfter), 10);
        if (!Number.isNaN(ra) && ra >= 0 && ra <= 60) wait = ra * 1000;
      }
      await new Promise(r => setTimeout(r, wait));
      attempt++;
      delayMs = Math.min(delayMs * 2, 30000);
    }
  }
}

// The bot may accept a broadcast asynchronously (202 + job_id). Poll the job
// until it settles, then return a normalised { results, success, failed }.
// BROADCAST_POLL_TIMEOUT_MS and BROADCAST_POLL_INTERVAL_MS are configurable.
async function resolveBroadcastResult(result) {
  if (!result || !result.job_id) return result;
  const timeoutMs = parseInt(process.env.BROADCAST_POLL_TIMEOUT_MS || '600000', 10); // 10 min
  const intervalMs = parseInt(process.env.BROADCAST_POLL_INTERVAL_MS || '1000', 10);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, intervalMs));
    const job = await botApiWithRetry('/admin/broadcast/jobs/' + encodeURIComponent(result.job_id), {}, 2);
    if (job.status === 'done' || job.status === 'failed') {
      return { results: job.results || [], success: job.success || 0, failed: job.failed || 0, error: job.error };
    }
  }
  return { results: [], success: 0, failed: result.total || 0, error: 'broadcast job timed out' };
}

// ═══════════════════════════════════════════
// CUSTOMERS
// ═══════════════════════════════════════════
function clampInt(v, def, min, max) {
  const n = parseInt(String(v ?? ''), 10);
  if (Number.isNaN(n)) return def;
  return Math.min(max, Math.max(min, n));
}
// ── Customer list filters (shared by GET /, /all, /export) ──
// Query: search, tag (repeat/comma) + tagMode=any|all, source=all|bot|local,
// dateBy=added|active, from/to (YYYY-MM-DD), year, yearTo, month,
// sort=name|phone|createdAt, order=asc|desc. Dates are UTC day boundaries.
function addedDateMs(c) {
  if (!c || !c.createdAt) return null;
  const t = Date.parse(c.createdAt);
  return Number.isNaN(t) ? null : t;
}
function activeDateMs(c) {
  if (!c) return null;
  const t = Date.parse(c.last_seen_at || c.createdAt);
  return Number.isNaN(t) ? null : t;
}
function parseCustomerFilters(q) {
  const tags = [];
  const rawTags = q.tag === undefined ? [] : (Array.isArray(q.tag) ? q.tag : [q.tag]);
  for (const t of rawTags) {
    for (const s of String(t).split(',')) {
      const v = s.trim().slice(0, 50);
      if (v && v !== 'all' && !tags.includes(v)) tags.push(v);
    }
  }
  if (tags.length > 20) tags.length = 20;
  const tagMode = q.tagMode === 'all' ? 'all' : 'any';
  const source = (q.source === 'bot' || q.source === 'local') ? q.source : 'all';
  const dateBy = q.dateBy === 'active' ? 'active' : 'added';
  const sort = (q.sort === 'name' || q.sort === 'phone' || q.sort === 'createdAt') ? q.sort : 'createdAt';
  const order = q.order === 'asc' ? 'asc' : 'desc';
  let fromMs = null, toMs = null;
  const day = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? String(s) : null);
  const fromD = day(q.from), toD = day(q.to);
  if (fromD) { const t = Date.parse(`${fromD}T00:00:00Z`); if (!Number.isNaN(t)) fromMs = t; }
  if (toD) { const t = Date.parse(`${toD}T23:59:59.999Z`); if (!Number.isNaN(t)) toMs = t; }
  const yr = (v) => { const n = parseInt(String(v ?? ''), 10); return (n >= 2000 && n <= 2100) ? n : null; };
  if (fromMs === null && toMs === null) {
    const year = yr(q.year);
    const yearTo = yr(q.yearTo);
    const month = q.month === undefined || q.month === '' || q.month === 'all' ? 0 : clampInt(q.month, 0, 1, 12);
    if (year && month >= 1) {
      fromMs = Date.UTC(year, month - 1, 1);
      toMs = Date.UTC(year, month, 1) - 1;
    } else if (year) {
      const y2 = (yearTo && yearTo >= year) ? yearTo : year;
      fromMs = Date.UTC(year, 0, 1);
      toMs = Date.UTC(y2 + 1, 0, 1) - 1;
    }
  }
  return { tags, tagMode, source, dateBy, sort, order, fromMs, toMs };
}
function applyCustomerFilters(list, f) {
  let out = Array.isArray(list) ? list : [];
  if (f.source !== 'all') out = out.filter(c => c.source === f.source);
  if (f.tags.length > 0) {
    out = out.filter(c => {
      const ct = Array.isArray(c.tags) ? c.tags : [];
      return f.tagMode === 'all' ? f.tags.every(t => ct.includes(t)) : f.tags.some(t => ct.includes(t));
    });
  }
  if (f.fromMs !== null || f.toMs !== null) {
    out = out.filter(c => {
      const t = f.dateBy === 'active' ? activeDateMs(c) : addedDateMs(c);
      if (t === null) return false;
      return (f.fromMs === null || t >= f.fromMs) && (f.toMs === null || t <= f.toMs);
    });
  }
  const dir = f.order === 'asc' ? 1 : -1;
  out = [...out].sort((a, b) => {
    let ka, kb, na = false, nb = false;
    if (f.sort === 'createdAt') {
      ka = addedDateMs(a); kb = addedDateMs(b);
      na = ka === null; nb = kb === null;
      ka = ka ?? 0; kb = kb ?? 0;
    } else if (f.sort === 'name') {
      ka = String(a.name || '').toLowerCase(); kb = String(b.name || '').toLowerCase();
    } else {
      ka = String(a.phone || ''); kb = String(b.phone || '');
    }
    if (na && nb) return 0;
    if (na) return 1;
    if (nb) return -1;
    return (ka < kb ? -1 : ka > kb ? 1 : 0) * dir;
  });
  return out;
}
app.get('/api/customers', async (req, res) => {
  const search = String(req.query.search || '').slice(0, 200);
  const page = clampInt(req.query.page, 1, 1, 10000);
  const limit = clampInt(req.query.limit, 50, 1, 100);
  const f = parseCustomerFilters(req.query);
  // Merged set: bot (search-filtered server-side, limit 2000) + local file.
  // Search/tag/source/dates/sort all operate on the merged, deduped set.
  const { customers: merged, botOk } = await getMergedCustomers({ search });
  const customers = applyCustomerFilters(merged, f);
  const total = customers.length;
  const start = (page - 1) * limit;
  res.json({ customers: customers.slice(start, start + limit), total, page, pages: Math.ceil(total / limit), source: botOk ? 'merged' : 'local' });
});

app.get('/api/customers/all', async (req, res) => {
  const search = String(req.query.search || '').slice(0, 200);
  const f = parseCustomerFilters(req.query);
  const { customers: merged } = await getMergedCustomers({ search });
  res.json(applyCustomerFilters(merged, f));
});

function sanitizeTags(tags) {
  if (!Array.isArray(tags)) tags = tags ? [tags] : [];
  return tags.map(t => String(t).trim().slice(0, 50)).filter(Boolean).slice(0, 20);
}
app.post('/api/customers', (req, res) => {
  const customers = load('customers');
  if (!Array.isArray(customers)) return res.status(500).json({ error: 'store corrupted' });
  const { phone, name, tags = [], email, notes } = req.body || {};
  if (!phone) return res.status(400).json({ error: 'phone required' });
  const normalized = normPhone(phone);
  if (!isSendablePhone(normalized)) return res.status(400).json({ error: 'invalid phone' });
  if (customers.some(c => c.phone === normalized)) return res.status(409).json({ error: 'duplicate' });
  if (typeof name === 'string' && name.length > 100) return res.status(400).json({ error: 'name too long' });
  if (typeof email === 'string' && email.length > 0 && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'invalid email' });
  const c = { id: uid(), phone: normalized, name: typeof name === 'string' ? name.slice(0, 100) : '', tags: sanitizeTags(tags), email: typeof email === 'string' ? email.slice(0, 200) : '', notes: typeof notes === 'string' ? notes.slice(0, 500) : '', createdAt: new Date().toISOString() };
  customers.push(c);
  if (customers.length > 10000) return res.status(400).json({ error: 'customer store full' });
  save('customers', customers);
  clog(null, 'customer-create', { id: c.id });
  res.json(c);
});

app.put('/api/customers/:id', async (req, res) => {
  const customers = load('customers');
  const idx = customers.findIndex(c => c.id === req.params.id);
  if (idx === -1) {
    const byId = await mergedById();
    const hit = byId.get(String(req.params.id));
    if (hit && hit.source === 'bot') return res.status(409).json({ error: 'bot-owned contact (tag only)' });
    return res.status(404).json({ error: 'not found' });
  }
  const b = req.body || {};
  const patch = {};
  if (b.name !== undefined) {
    if (typeof b.name !== 'string' || b.name.length > 100) return res.status(400).json({ error: 'invalid name' });
    patch.name = b.name;
  }
  if (b.tags !== undefined) patch.tags = sanitizeTags(b.tags);
  if (b.email !== undefined) {
    if (typeof b.email !== 'string' || (b.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email))) return res.status(400).json({ error: 'invalid email' });
    patch.email = b.email.slice(0, 200);
  }
  if (b.notes !== undefined) {
    if (typeof b.notes !== 'string' || b.notes.length > 500) return res.status(400).json({ error: 'invalid notes' });
    patch.notes = b.notes;
  }
  customers[idx] = { ...customers[idx], ...patch };
  save('customers', customers);
  res.json(customers[idx]);
});

app.delete('/api/customers/:id', async (req, res) => {
  const current = load('customers');
  const list = Array.isArray(current) ? current : [];
  const next = list.filter(c => c.id !== req.params.id);
  if (next.length !== list.length) {
    save('customers', next);
    return res.json({ ok: true });
  }
  const byId = await mergedById();
  const hit = byId.get(String(req.params.id));
  if (hit && hit.source === 'bot') return res.status(409).json({ error: 'bot-owned contact cannot be deleted here' });
  res.json({ ok: true });
});

app.delete('/api/customers', (_req, res) => { save('customers', []); save('customer_tags', {}); res.json({ ok: true }); });

app.post('/api/customers/:phone/tags', (req, res) => {
  const phone = normPhone(req.params.phone);
  if (!isSendablePhone(phone)) return res.status(400).json({ error: 'invalid phone' });
  const { tags } = req.body || {};
  const clean = sanitizeTags(tags);
  const allTags = load('customer_tags', {});
  allTags[phone] = clean;
  save('customer_tags', allTags);
  res.json({ ok: true });
});

// ── Bulk customer ops (single load+save; bot-owned rows route to the tags overlay) ──
async function mergedById() {
  const { customers } = await getMergedCustomers();
  const map = new Map();
  for (const c of customers) {
    if (!map.has(String(c.id))) map.set(String(c.id), c);
    if (c.localId && !map.has(String(c.localId))) map.set(String(c.localId), c);
  }
  return map;
}
function parseIdList(v, max = 2000) {
  if (!Array.isArray(v)) return null;
  const ids = [...new Set(v.map(x => String(x ?? '').slice(0, 100)).filter(Boolean))].slice(0, max);
  return ids.length > 0 ? ids : null;
}
function resolveBulkPhones(byId, ids) {
  const phones = [];
  const notFound = [];
  for (const id of ids) {
    const c = byId.get(String(id)) || byId.get(String(normPhone(id)));
    if (!c) { notFound.push(id); continue; }
    const p = normPhone(c.phone);
    if (isSendablePhone(p) && !phones.includes(p)) phones.push(p);
  }
  return { phones, notFound };
}
app.post('/api/customers/bulk-delete', rateLimit({ windowMs: 60 * 1000, max: 30 }), async (req, res) => {
  const ids = parseIdList(req.body?.ids);
  if (!ids) return res.status(400).json({ error: 'ids (1-2000) required' });
  const byId = await mergedById();
  let customers = load('customers');
  if (!Array.isArray(customers)) return res.status(500).json({ error: 'store corrupted' });
  const allTags = load('customer_tags', {});
  let deleted = 0, skippedBot = 0;
  const notFound = [];
  const seenLocal = new Set();
  for (const id of ids) {
    const c = byId.get(String(id));
    if (!c) { notFound.push(id); continue; }
    if (c.source === 'bot') { skippedBot++; continue; } // bot is source of truth — refuse loudly
    const lid = String(c.localId || c.id);
    if (seenLocal.has(lid)) continue;
    seenLocal.add(lid);
    customers = customers.filter(x => String(x.id) !== lid);
    if (allTags[c.phone]) delete allTags[c.phone];
    deleted++;
  }
  save('customers', customers);
  save('customer_tags', allTags);
  clog(null, 'customers-bulk-delete', { deleted, skippedBot });
  res.json({ deleted, skippedBot, notFound });
});
app.post('/api/customers/bulk-tag', rateLimit({ windowMs: 60 * 1000, max: 30 }), async (req, res) => {
  const ids = parseIdList(req.body?.ids);
  const body = req.body || {};
  const mode = body.mode === 'remove' ? 'remove' : 'add';
  const incoming = body.tags !== undefined ? body.tags : body.tag;
  const clean = sanitizeTags(incoming);
  if (!ids) return res.status(400).json({ error: 'ids (1-2000) required' });
  if (clean.length === 0) return res.status(400).json({ error: 'tag required' });
  const byId = await mergedById();
  let customers = load('customers');
  if (!Array.isArray(customers)) return res.status(500).json({ error: 'store corrupted' });
  const allTags = load('customer_tags', {});
  const byLocalId = new Map(customers.map(c => [String(c.id), c]));
  let updated = 0;
  const notFound = [];
  for (const id of ids) {
    const c = byId.get(String(id));
    if (!c) { notFound.push(id); continue; }
    const phone = normPhone(c.phone);
    if (mode === 'add') {
      allTags[phone] = unionTags(allTags[phone], clean);
    } else {
      allTags[phone] = unionTags(allTags[phone]).filter(t => !clean.includes(t));
      if (allTags[phone].length === 0) delete allTags[phone];
    }
    const lid = c.localId || (c.source === 'local' ? c.id : null);
    const rec = lid ? byLocalId.get(String(lid)) : null;
    if (rec) {
      rec.tags = mode === 'add' ? unionTags(rec.tags, clean) : unionTags(rec.tags).filter(t => !clean.includes(t));
    }
    updated++;
  }
  save('customers', customers);
  save('customer_tags', allTags);
  clog(null, 'customers-bulk-tag', { updated, mode });
  res.json({ updated, notFound });
});
app.post('/api/customers/bulk-message', rateLimit({ windowMs: 60 * 1000, max: 10 }), async (req, res) => {
  const ids = parseIdList(req.body?.ids);
  const { message, imageUrl } = req.body || {};
  if (!ids) return res.status(400).json({ error: 'ids (1-2000) required' });
  if (typeof message !== 'string' || !message.trim() || message.length > 4096) {
    return res.status(400).json({ error: 'message (1-4096 chars) required' });
  }
  if (imageUrl !== undefined && imageUrl !== '' && (typeof imageUrl !== 'string' || imageUrl.length > 2048)) {
    return res.status(400).json({ error: 'invalid imageUrl' });
  }
  const byId = await mergedById();
  const { phones } = resolveBulkPhones(byId, ids);
  const v = validatePhoneList(phones);
  if (v.phones.length === 0) return res.status(400).json({ error: 'no sendable contacts in selection' });
  // Reject-only pre-gate: keep the FULL spec so deferred recipients stay
  // resumable. startSend clamps to what fits and reports the deferred count.
  const preRoom = capRoom();
  if (Number.isFinite(preRoom.room) && preRoom.room <= 0) {
    const err = preRoom.binding === 'unique'
      ? `unique-recipient guard reached (${preRoom.unique}/${preRoom.cap} in trailing 24h) — no room left today`
      : `daily send cap reached (${preRoom.sent}/${preRoom.cap} sent today)`;
    return res.status(429).json({ error: err });
  }
  const campaigns = load('campaigns');
  if (!Array.isArray(campaigns) || campaigns.length > 1000) return res.status(400).json({ error: 'campaign store full' });
  const c = {
    id: uid(),
    name: `Bulk message ${new Date().toLocaleDateString()} (${v.phones.length})`.slice(0, 100),
    message: message.slice(0, 4096), imageUrl: imageUrl || '',
    recipientMode: 'custom', recipientTag: 'all', recipientPhones: v.phones,
    variables: sanitizeVariables(req.body.variables),
    scheduledAt: null, status: 'draft',
    sent: 0, failed: 0, skipped: 0, total: 0, createdAt: new Date().toISOString(), results: [],
  };
  campaigns.push(c);
  save('campaigns', campaigns);
  clog(c.id, 'bulk-message-create', { total: v.phones.length });
  const r = await startSend(c.id);
  if (r.error) return res.status(r.status || 400).json({ error: r.error, campaignId: c.id });
  res.json({ ok: true, campaignId: c.id, total: r.total, skipped: r.skipped, deferred: r.deferred || 0, deferredNote: r.deferredNote || null });
});

app.get('/api/customers/tags', async (_req, res) => {
  // Tags from the merged set (bot + local deduped) so filters match the list.
  const { customers } = await getMergedCustomers();
  const tagSet = new Set();
  for (const c of customers) {
    if (Array.isArray(c.tags)) for (const t of c.tags) {
      const s = String(t || '').slice(0, 50);
      if (s) tagSet.add(s);
    }
  }
  res.json([...tagSet].sort().slice(0, 200));
});

// Import column detection: header names (any order) map to phone/name/tags/email/notes.
// Whole-cell match on letters-only lowercase; longest alias wins ("Phone 1 - Value"
// beats "Phone 1 -"); for phone, the column whose data looks like phone numbers wins.
const IMPORT_HEADERS = {
  phone: ['phonenumber', 'mobilenumber', 'phonevalue', 'mobilevalue', 'contactnumber', 'phone', 'mobile', 'contact', 'number', 'tel', 'telephone', 'phoneno'],
  name: ['firstname', 'customername', 'contactname', 'fullname', 'name', 'customer'],
  tags: ['tags', 'tag', 'labels', 'label', 'groups', 'group', 'category'],
  email: ['email', 'e-mail', 'mail', 'emailid', 'e mail'],
  notes: ['address', 'notes', 'note', 'remarks', 'remark', 'comments', 'comment'],
};
const IMPORT_ALIAS_SET = new Set(Object.values(IMPORT_HEADERS).flat().map(a => a.replace(/[^a-z]/g, '')));
function normImportHeader(s) { return String(s ?? '').trim().toLowerCase().replace(/[^a-z]/g, ''); }
function matchImportAlias(cell, aliases) {
  let best = 0;
  for (const a of aliases) {
    const na = a.replace(/[^a-z]/g, '');
    if (cell === na && na.length > best) best = na.length;
  }
  return best;
}
function resolveImportColumns(headerRow, sampleRows, width) {
  const cells = (headerRow || []).map(normImportHeader);
  const pick = (aliases) => {
    let idx = -1, bestLen = 0;
    for (let i = 0; i < cells.length; i++) {
      const len = matchImportAlias(cells[i], aliases);
      if (len > bestLen) { idx = i; bestLen = len; }
    }
    return idx;
  };
  // Phone: the column with the most valid phone numbers wins (header match only breaks ties),
  // so truncated/odd headers like "Phone 1 - ..." can never misroute it.
  let phone = -1, bestValid = 0, bestLen = 0;
  for (let i = 0; i < width; i++) {
    let valid = 0;
    for (const r of sampleRows) {
      const v = String(r[i] ?? '').trim();
      if (!v) continue;
      if (isSendablePhone(normPhone(v))) valid++;
    }
    const len = matchImportAlias(cells[i] || '', IMPORT_HEADERS.phone);
    if (valid > bestValid || (valid === bestValid && valid > 0 && len > bestLen)) { phone = i; bestValid = valid; bestLen = len; }
  }
  return {
    phone,
    name: pick(IMPORT_HEADERS.name),
    tags: pick(IMPORT_HEADERS.tags),
    email: pick(IMPORT_HEADERS.email),
    notes: pick(IMPORT_HEADERS.notes),
  };
}

// Cell values from exceljs (numbers, strings, Dates, rich-text, formula results)
// normalized to plain strings for the import mapper.
function excelCellStr(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString();
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map(p => p.text || '').join('');
    if (v.text !== undefined) return String(v.text);
    if (v.result !== undefined) return excelCellStr(v.result);
    return '';
  }
  return String(v);
}

app.post('/api/customers/import', uploadImport.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'file required' });
  const ext = extname(req.file.originalname).toLowerCase();
  // Header row (any column order) → name/tags/email/notes map; phone column is
  // resolved from data (most phone-like column). Otherwise positional fallback.
  // Caps: 10,000 rows — beyond that the file is truncated (flagged in response).
  const ROW_CAP = 10000;
  let truncated = false;
  let rows = [];
  try {
    if (ext === '.xlsx') {
      if (req.file.size > 5 * 1024 * 1024) return res.status(400).json({ error: 'file too large' });
      let buf = null;
      try {
        buf = readFileSync(req.file.path);
      } catch {
        return res.status(400).json({ error: 'unreadable file' });
      }
      const wb = new ExcelJS.Workbook();
      try {
        await wb.xlsx.load(buf);
      } catch {
        return res.status(400).json({ error: 'invalid spreadsheet' });
      }
      const ws = wb.worksheets[0];
      if (!ws) return res.status(400).json({ error: 'empty spreadsheet' });
      const totalRows = ws.rowCount || 0;
      if (totalRows === 0) return res.status(400).json({ error: 'empty spreadsheet' });
      truncated = totalRows > ROW_CAP;
      for (let r = 1; r <= Math.min(totalRows, ROW_CAP); r++) {
        const vals = ws.getRow(r).values || [];
        rows.push(vals.slice(1, 21).map(c => excelCellStr(c).trim().slice(0, 200)));
      }
    } else if (ext === '.xls') {
      // Legacy binary format isn't supported — Excel/Sheets re-save as .xlsx in seconds.
      return res.status(400).json({ error: 'convert .xls to .xlsx and retry' });
    } else {
      let content = '';
      try {
        content = readFileSync(req.file.path, 'utf-8');
      } catch {
        return res.status(400).json({ error: 'unreadable file' });
      }
      if (content.length > 5 * 1024 * 1024) return res.status(400).json({ error: 'file too large' });
      const lines = content.split(/\r?\n/).filter(Boolean);
      truncated = lines.length > ROW_CAP;
      rows = lines.slice(0, ROW_CAP)
        .map(line => line.split(',').map(s => s.trim().replace(/^"|"$/g, '').slice(0, 200)));
    }
  } finally {
    try { unlinkSync(req.file.path); } catch {}
  }
  const headerCells = (rows[0] || []).map(normImportHeader);
  const headerMode = headerCells.some(c => IMPORT_ALIAS_SET.has(c));
  const dataStart = headerMode ? 1 : 0;
  const width = Math.max(1, ...rows.slice(0, dataStart + 200).map(r => r.length));
  const resolved = resolveImportColumns(headerMode ? rows[0] : [], rows.slice(dataStart, dataStart + 200), width);
  let cols;
  if (headerMode) {
    if (resolved.phone === -1) return res.status(400).json({ error: 'no phone column found (need phone/mobile/number)' });
    cols = resolved;
  } else if (resolved.phone !== -1) {
    // No header, but a clearly phone-like column exists (maybe not first) — use it
    cols = { phone: resolved.phone, name: 1, tags: 2, email: 3, notes: -1 };
  } else {
    cols = { phone: 0, name: 1, tags: 2, email: 3, notes: -1 };
  }
  let dataRows = rows.slice(dataStart);
  const customers = load('customers');
  const localTags = load('customer_tags', {});
  let imported = 0, skipped = 0;
  const seen = new Set(customers.map(c => c.phone));
  const cell = (r, i) => (i === -1 ? '' : String(r[i] ?? '').trim().slice(0, 200));
  for (const r of dataRows) {
    const parts = [cell(r, cols.phone), cell(r, cols.name), cell(r, cols.tags), cell(r, cols.email)];
    if (parts.every(p => !p)) continue; // blank row: ignore, don't count
    const phone = normPhone(parts[0] || '');
    if (!isSendablePhone(phone)) { skipped++; continue; }
    if (seen.has(phone)) { skipped++; continue; }
    const tags = parts[2] ? parts[2].split(';').map(t => t.trim().slice(0, 50)).filter(Boolean).slice(0, 20) : [];
    const email = parts[3] || '';
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { skipped++; continue; }
    customers.push({ id: uid(), phone, name: (parts[1] || '').slice(0, 100), tags, email, notes: (cols.notes === -1 ? '' : String(r[cols.notes] ?? '').trim().slice(0, 500)), createdAt: new Date().toISOString() });
    seen.add(phone);
    if (tags.length > 0) localTags[phone] = tags;
    imported++;
  }
  save('customers', customers);
  save('customer_tags', localTags);
  clog(null, 'customers-import', { imported, skipped, truncated });
  res.json({ imported, skipped, total: customers.length, truncated });
});

app.get('/api/customers/export', async (req, res) => {
  // Export the merged set (bot + local deduped), honoring list filters so the
  // CSV matches the table. `ids` (comma list, max 5000) exports a selection.
  const search = String(req.query.search || '').slice(0, 200);
  const f = parseCustomerFilters(req.query);
  const { customers: merged } = await getMergedCustomers({ search });
  let customers = applyCustomerFilters(merged, f);
  const idsRaw = String(req.query.ids || '');
  if (idsRaw) {
    const want = idsRaw.split(',').map(s => s.trim()).filter(Boolean).slice(0, 5000);
    const set = new Set(want);
    const rank = new Map(want.map((id, i) => [id, i]));
    customers = customers
      .filter(c => set.has(String(c.id)) || (c.localId && set.has(String(c.localId))) || set.has(String(c.phone)))
      .sort((a, b) => (rank.get(String(a.id)) ?? rank.get(String(a.phone)) ?? 0) - (rank.get(String(b.id)) ?? rank.get(String(b.phone)) ?? 0));
  }
  const esc = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
  const csv = 'phone,name,tags,email\n' + customers.map(c => `${c.phone},${esc(c.name)},${esc((c.tags || []).join(';'))},${esc(c.email || '')}`).join('\n');
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename=customers.csv');
  res.send(csv);
});

// ═══════════════════════════════════════════
// MEDIA LIBRARY
// ═══════════════════════════════════════════
app.get('/api/media', (_req, res) => { res.json(load('media')); });

app.post('/api/media/upload', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'file required' });
  // sniff content
  let buf = null;
  try { buf = readFileSync(req.file.path); } catch { try { unlinkSync(req.file.path); } catch {} return res.status(400).json({ error: 'unreadable file' }); }
  const sniffed = sniffImageType(buf);
  if (!sniffed || !allowedUploadMime.has(sniffed)) {
    try { unlinkSync(req.file.path); } catch {}
    return res.status(400).json({ error: 'invalid image content' });
  }
  const extMap = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
  const ext = extMap[sniffed] || '.jpg';
  const filename = `${crypto.randomUUID()}${ext}`;
  const dest = resolve(UPLOADS_DIR, filename);
  if (dest !== join(resolve(UPLOADS_DIR), filename)) {
    try { unlinkSync(req.file.path); } catch {}
    return res.status(400).json({ error: 'invalid filename' });
  }
  try {
    renameSync(req.file.path, dest);
  } catch {
    try { unlinkSync(req.file.path); } catch {}
    return res.status(500).json({ error: 'save failed' });
  }
  const media = load('media');
  if (!Array.isArray(media)) return res.status(500).json({ error: 'store corrupted' });
  if (media.length > 500) return res.status(400).json({ error: 'media library full' });
  const item = { id: uid(), filename, originalName: basename(req.file.originalname).slice(0, 200), url: `/uploads/${filename}`, size: req.file.size, uploadedAt: new Date().toISOString() };
  media.push(item);
  save('media', media);
  clog(null, 'media-upload', { id: item.id });
  res.json(item);
});

app.delete('/api/media/:id', (req, res) => {
  let media = load('media');
  const item = media.find(m => m.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'not found' });
  if (typeof item.filename !== 'string' || item.filename.includes('/') || item.filename.includes('..') || item.filename.includes('\\')) {
    return res.status(400).json({ error: 'invalid filename' });
  }
  const fp = resolve(UPLOADS_DIR, item.filename);
  if (fp !== join(resolve(UPLOADS_DIR), item.filename)) return res.status(400).json({ error: 'invalid path' });
  if (existsSync(fp)) {
    try { unlinkSync(fp); } catch {}
  }
  media = media.filter(m => m.id !== req.params.id);
  save('media', media);
  res.json({ ok: true });
});

// ═══════════════════════════════════════════
// TEMPLATES
// ═══════════════════════════════════════════
app.get('/api/templates', (_req, res) => { res.json(load('templates')); });

app.post('/api/templates', (req, res) => {
  const templates = load('templates');
  if (!Array.isArray(templates) || templates.length > 1000) return res.status(400).json({ error: 'template store full' });
  const b = req.body || {};
  if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 100) return res.status(400).json({ error: 'invalid name' });
  if (typeof b.message !== 'string' || !b.message.trim() || b.message.length > 4096) return res.status(400).json({ error: 'invalid message' });
  const t = { id: uid(), name: b.name.slice(0, 100), message: b.message.slice(0, 4096), createdAt: new Date().toISOString() };
  templates.push(t);
  save('templates', templates);
  res.json(t);
});

app.put('/api/templates/:id', (req, res) => {
  const templates = load('templates');
  const idx = templates.findIndex(t => t.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  const patch = {};
  if (b.name !== undefined) {
    if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 100) return res.status(400).json({ error: 'invalid name' });
    patch.name = b.name.slice(0, 100);
  }
  if (b.message !== undefined) {
    if (typeof b.message !== 'string' || !b.message.trim() || b.message.length > 4096) return res.status(400).json({ error: 'invalid message' });
    patch.message = b.message.slice(0, 4096);
  }
  templates[idx] = { ...templates[idx], ...patch };
  save('templates', templates);
  res.json(templates[idx]);
});

app.delete('/api/templates/:id', (req, res) => {
  let templates = load('templates');
  templates = templates.filter(t => t.id !== req.params.id);
  save('templates', templates);
  res.json({ ok: true });
});

// ═══════════════════════════════════════════
// CAMPAIGNS — sent via bot's /admin/broadcast/send
// ═══════════════════════════════════════════
const CAMPAIGN_STATUSES = ['draft', 'scheduled', 'sending', 'done', 'cancelled', 'failed'];
const TRANSITIONS = {
  draft: ['scheduled', 'sending', 'cancelled'],
  scheduled: ['sending', 'cancelled', 'draft'],
  sending: ['done', 'failed', 'cancelled'],
  done: [],
  // cancelled -> sending is legal ONLY via POST /:id/resume (never via /send)
  cancelled: ['sending'],
  failed: ['sending', 'scheduled', 'draft'],
};
function canTransition(from, to) {
  if (!CAMPAIGN_STATUSES.includes(from) || !CAMPAIGN_STATUSES.includes(to)) return false;
  // tolerate legacy 'completed' alias for done
  const f = from === 'completed' ? 'done' : from;
  const t = to === 'completed' ? 'done' : to;
  return (TRANSITIONS[f] || []).includes(t);
}
const activeSenders = new Set();
let schedulerRunning = false;
// One campaign sending at a time: parallel sends share the bot's 60/min
// per-IP bucket and one WhatsApp socket, producing 429s, timeouts and
// interleaved duplicates. A second send gets a clear 409 instead.
function sendSlotBusy(exceptId) {
  for (const id of activeSenders) if (id !== exceptId) return true;
  return false;
}

app.get('/api/campaigns', (_req, res) => { res.json(load('campaigns')); });

app.post('/api/campaigns', (req, res) => {
  const campaigns = load('campaigns');
  if (!Array.isArray(campaigns) || campaigns.length > 1000) return res.status(400).json({ error: 'campaign store full' });
  const { name, message, imageUrl, recipientTag, recipientMode, recipientPhones, scheduledAt } = req.body || {};
  if (typeof name !== 'string' || !name.trim() || name.length > 100) return res.status(400).json({ error: 'invalid name' });
  if (typeof message !== 'string' || !message.trim() || message.length > 4096) return res.status(400).json({ error: 'invalid message' });
  const mode = recipientMode || (recipientTag && recipientTag !== 'all' ? 'tag' : 'all');
  if (!['all', 'tag', 'custom'].includes(mode)) return res.status(400).json({ error: 'invalid recipient mode' });
  let phones = [];
  if (mode === 'custom') {
    const v = validatePhoneList(recipientPhones);
    if (v.phones.length === 0) return res.status(400).json({ error: 'select at least one valid contact' });
    phones = v.phones;
  }
  if (mode === 'tag' && recipientTag && recipientTag !== 'all' && (typeof recipientTag !== 'string' || recipientTag.length > 50)) {
    return res.status(400).json({ error: 'invalid tag' });
  }
  let sched = null;
  if (scheduledAt) {
    const d = new Date(scheduledAt);
    if (Number.isNaN(d.getTime())) return res.status(400).json({ error: 'invalid scheduledAt' });
    sched = d.toISOString();
  }
  if (imageUrl && typeof imageUrl !== 'string') return res.status(400).json({ error: 'invalid imageUrl' });
  if (typeof imageUrl === 'string' && imageUrl.length > 2048) return res.status(400).json({ error: 'imageUrl too long' });
  const c = {
    id: uid(), name: name.slice(0, 100), message: message.slice(0, 4096), imageUrl: imageUrl || '',
    recipientMode: mode, recipientTag: mode === 'tag' ? (recipientTag || 'all') : 'all',
    recipientPhones: mode === 'custom' ? phones : [],
    variables: sanitizeVariables(req.body.variables),
    scheduledAt: sched,
    status: sched ? 'scheduled' : 'draft',
    sent: 0, failed: 0, skipped: 0, total: 0, createdAt: new Date().toISOString(), results: [],
  };
  campaigns.push(c);
  save('campaigns', campaigns);
  clog(c.id, 'campaign-create', { mode });
  res.json(c);
});

app.put('/api/campaigns/:id', (req, res) => {
  const campaigns = load('campaigns');
  const idx = campaigns.findIndex(c => c.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });
  const cur = campaigns[idx];
  if (cur.status === 'sending') return res.status(409).json({ error: 'cannot edit while sending' });
  const b = req.body || {};
  const forbidden = ['status', 'sent', 'failed', 'skipped', 'total', 'results', 'startedAt', 'completedAt', 'createdAt', 'id'];
  for (const k of forbidden) if (k in b) return res.status(400).json({ error: `field ${k} not editable` });
  const patch = {};
  if (b.name !== undefined) {
    if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 100) return res.status(400).json({ error: 'invalid name' });
    patch.name = b.name.slice(0, 100);
  }
  if (b.message !== undefined) {
    if (typeof b.message !== 'string' || !b.message.trim() || b.message.length > 4096) return res.status(400).json({ error: 'invalid message' });
    patch.message = b.message.slice(0, 4096);
  }
  if (b.imageUrl !== undefined) {
    if (b.imageUrl !== '' && (typeof b.imageUrl !== 'string' || b.imageUrl.length > 2048)) return res.status(400).json({ error: 'invalid imageUrl' });
    patch.imageUrl = b.imageUrl || '';
  }
  if (b.recipientMode !== undefined || b.recipientTag !== undefined || b.recipientPhones !== undefined) {
    const mode = b.recipientMode ?? cur.recipientMode ?? 'all';
    if (!['all', 'tag', 'custom'].includes(mode)) return res.status(400).json({ error: 'invalid recipient mode' });
    patch.recipientMode = mode;
    if (mode === 'tag') {
      const tag = b.recipientTag ?? cur.recipientTag ?? 'all';
      if (typeof tag !== 'string' || tag.length > 50) return res.status(400).json({ error: 'invalid tag' });
      patch.recipientTag = tag;
      patch.recipientPhones = [];
    } else if (mode === 'custom') {
      const v = validatePhoneList(b.recipientPhones ?? cur.recipientPhones ?? []);
      if (v.phones.length === 0) return res.status(400).json({ error: 'select at least one valid contact' });
      patch.recipientPhones = v.phones;
      patch.recipientTag = 'all';
    } else {
      patch.recipientTag = 'all';
      patch.recipientPhones = [];
    }
  }
  if (b.variables !== undefined) patch.variables = sanitizeVariables(b.variables);
  if (b.scheduledAt !== undefined) {
    if (b.scheduledAt === null || b.scheduledAt === '') {
      // unschedule: scheduled -> draft
      if (cur.status === 'scheduled') {
        if (!canTransition(cur.status, 'draft')) return res.status(400).json({ error: 'invalid transition' });
        patch.scheduledAt = null;
        patch.status = 'draft';
      } else patch.scheduledAt = null;
    } else {
      const d = new Date(b.scheduledAt);
      if (Number.isNaN(d.getTime())) return res.status(400).json({ error: 'invalid scheduledAt' });
      if (cur.status === 'draft' || cur.status === 'failed' || cur.status === 'scheduled') {
        const target = 'scheduled';
        if (cur.status !== target && !canTransition(cur.status, target)) return res.status(400).json({ error: 'invalid transition' });
        patch.scheduledAt = d.toISOString();
        patch.status = 'scheduled';
      } else return res.status(400).json({ error: 'cannot reschedule in status ' + cur.status });
    }
  }
  campaigns[idx] = { ...cur, ...patch };
  save('campaigns', campaigns);
  res.json(campaigns[idx]);
});

app.delete('/api/campaigns/:id', (req, res) => {
  if (activeSenders.has(req.params.id)) return res.status(409).json({ error: 'campaign sending' });
  let campaigns = load('campaigns');
  campaigns = campaigns.filter(c => c.id !== req.params.id);
  save('campaigns', campaigns);
  res.json({ ok: true });
});

app.post('/api/campaigns/:id/duplicate', (req, res) => {
  const campaigns = load('campaigns');
  const src = campaigns.find(c => c.id === req.params.id);
  if (!src) return res.status(404).json({ error: 'not found' });
  const c = {
    id: uid(), name: `${String(src.name || 'campaign').slice(0, 90)} (copy)`, message: src.message, imageUrl: src.imageUrl || '',
    recipientMode: src.recipientMode || 'all',
    recipientTag: src.recipientTag || 'all',
    recipientPhones: [...(src.recipientPhones || [])],
    variables: { ...(src.variables || {}) },
    scheduledAt: null, status: 'draft',
    sent: 0, failed: 0, skipped: 0, total: 0,
    createdAt: new Date().toISOString(), results: [],
  };
  campaigns.push(c);
  save('campaigns', campaigns);
  res.json(c);
});

app.get('/api/campaigns/:id', (req, res) => {
  const c = load('campaigns').find(c => c.id === req.params.id);
  if (!c) return res.status(404).json({ error: 'not found' });
  const total = c.total || 0;
  const sent = c.sent || 0, failed = c.failed || 0, skipped = c.skipped || 0;
  const pending = Math.max(0, total - sent - failed);
  res.json({ ...c, pending });
});

app.get('/api/campaigns/:id/export', (req, res) => {
  const c = load('campaigns').find(c => c.id === req.params.id);
  if (!c) return res.status(404).json({ error: 'not found' });
  const esc = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
  const rows = Array.isArray(c.results) ? c.results : [];
  const csv = 'phone,name,ok,error,sentAt\n' + rows.map(r =>
    `${r.phone || ''},${esc(r.name)},${r.ok ? 'yes' : 'no'},${esc(r.error || '')},${r.sentAt || ''}`).join('\n');
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename=campaign-${c.id}-results.csv`);
  res.send(csv);
});

// Retry only the failed recipients of a done/failed campaign: clones them
// into a fresh custom draft and starts sending. Original is untouched.
app.post('/api/campaigns/:id/retry-failed', rateLimit({ windowMs: 60 * 1000, max: 5 }), async (req, res) => {
  const campaigns = load('campaigns');
  if (!Array.isArray(campaigns)) return res.status(500).json({ error: 'store corrupted' });
  const src = campaigns.find(c => c.id === req.params.id);
  if (!src) return res.status(404).json({ error: 'not found' });
  if (src.status !== 'done' && src.status !== 'failed' && src.status !== 'completed') {
    return res.status(400).json({ error: 'only done or failed campaigns can be retried' });
  }
  const failedPhones = [...new Set((Array.isArray(src.results) ? src.results : [])
    .filter(r => !r.ok)
    .map(r => normPhone(r.phone))
    .filter(p => isSendablePhone(p)))];
  if (failedPhones.length === 0) return res.status(400).json({ error: 'no failed recipients to retry' });
  // Reject-only pre-gate (full list kept; startSend clamps to what fits).
  const retryRoom = capRoom();
  if (Number.isFinite(retryRoom.room) && retryRoom.room <= 0) {
    const err = retryRoom.binding === 'unique'
      ? `unique-recipient guard reached (${retryRoom.unique}/${retryRoom.cap} in trailing 24h) — no room left today`
      : `daily send cap reached (${retryRoom.sent}/${retryRoom.cap} sent today)`;
    return res.status(429).json({ error: err });
  }
  if (campaigns.length > 1000) return res.status(400).json({ error: 'campaign store full' });
  const c = {
    id: uid(), name: `Retry: ${String(src.name || 'campaign').slice(0, 90)} (${failedPhones.length})`,
    message: src.message, imageUrl: src.imageUrl || '',
    recipientMode: 'custom', recipientTag: 'all', recipientPhones: failedPhones,
    variables: { ...(src.variables || {}) },
    // Keep the ORIGINAL campaign id as the bot idempotency base: phones the
    // bot already delivered under it replay as delivered instead of
    // re-sending (critical for timeout-marked rows that actually went out).
    idempotencyBase: src.id,
    scheduledAt: null, status: 'draft',
    sent: 0, failed: 0, skipped: 0, total: 0, createdAt: new Date().toISOString(), results: [],
  };
  campaigns.push(c);
  save('campaigns', campaigns);
  clog(c.id, 'retry-failed-create', { from: src.id, total: failedPhones.length });
  const r = await startSend(c.id);
  if (r.error) return res.status(r.status || 400).json({ error: r.error, campaignId: c.id });
  res.json({ ok: true, campaignId: c.id, total: r.total, skipped: r.skipped, deferred: r.deferred || 0, deferredNote: r.deferredNote || null });
});

app.post('/api/campaigns/preview-recipients', async (req, res) => {
  const { phones, skipped, blocked } = await resolvePhonesAsync({
    recipientMode: req.body.recipientMode || 'all',
    recipientTag: req.body.recipientTag || 'all',
    recipientPhones: req.body.recipientPhones || [],
  });
  res.json({ sendable: phones.length, skipped, blocked: blocked || 0 });
});

async function startSend(id) {
  if (activeSenders.has(id)) return { error: 'already sending', status: 409 };
  let campaigns = load('campaigns');
  if (!Array.isArray(campaigns)) return { error: 'store corrupted', status: 500 };
  let campaign = campaigns.find(c => c.id === id);
  if (!campaign) return { error: 'not found', status: 404 };
  if (campaign.status === 'sending') return { error: 'already sending', status: 409 };
  if (campaign.status === 'done' || campaign.status === 'completed') return { error: 'already sent', status: 409 };
  if (campaign.status === 'cancelled') return { error: 'cancelled campaigns cannot be resent, duplicate instead', status: 400 };
  if (!['draft', 'scheduled', 'failed'].includes(campaign.status)) return { error: `cannot send from status ${campaign.status}`, status: 400 };
  if (sendSlotBusy(id)) return { error: 'another campaign is already sending — wait for it to finish', status: 409 };
  activeSenders.add(id);
  try {
    const { phones, skipped } = await resolvePhonesAsync(campaign);
    if (phones.length === 0) {
      activeSenders.delete(id);
      return { error: skipped > 0 ? `no sendable recipients (${skipped} invalid skipped)` : 'no recipients', status: 400 };
    }
    // Anti-ban guard: send what fits under the cap now, defer the rest.
    // Deferred recipients stay in the campaign spec (no result rows), so
    // resume-pending picks them up tomorrow. Rejects only when nothing fits.
    const clamped = clampToCap(phones);
    if (clamped.rejected) {
      activeSenders.delete(id);
      return { error: clamped.error, status: 429 };
    }
    // re-load fresh to avoid lost update during resolve
    campaigns = load('campaigns');
    campaign = campaigns.find(c => c.id === id);
    if (!campaign) { activeSenders.delete(id); return { error: 'not found', status: 404 }; }
    if (campaign.status === 'sending') { activeSenders.delete(id); return { error: 'already sending', status: 409 }; }
    if (campaign.status === 'done' || campaign.status === 'completed') { activeSenders.delete(id); return { error: 'already sent', status: 409 }; }
    if (campaign.status === 'cancelled') { activeSenders.delete(id); return { error: 'cancelled', status: 400 }; }
    // Auto-resume: never re-send already-delivered contacts (live + archive).
    // Fresh drafts have no deliveries and take the reset path below.
    const alreadyDelivered = deliveredPhones(campaign);
    let sendPhones = clamped.keep.filter(p => !alreadyDelivered.has(normPhone(p)));
    const resumedCount = clamped.keep.length - sendPhones.length;
    if (sendPhones.length === 0) {
      activeSenders.delete(id);
      return { error: `nothing pending — all ${alreadyDelivered.size} already delivered (nothing to send)`, status: 400 };
    }
    // Re-clamp after excluding delivered (room may now fit everything).
    const resendClamped = clampToCap(sendPhones);
    if (resendClamped.rejected) {
      activeSenders.delete(id);
      return { error: resendClamped.error, status: 429 };
    }
    sendPhones = resendClamped.keep;
    const deferred = clamped.deferred + resendClamped.deferred;
    const deferredNote = resendClamped.note || clamped.note;
    const isFresh = alreadyDelivered.size === 0;
    if (isFresh) {
      campaign.total = sendPhones.length;
      campaign.sent = 0;
      campaign.failed = 0;
      campaign.skipped = skipped;
      campaign.results = [];
    } else {
      // Preserve delivered history; top up totals for the new attempt.
      campaign.total = Math.max(campaign.total || 0,
        (campaign.sent || 0) + (campaign.failed || 0) + sendPhones.length);
    }
    campaign.status = 'sending';
    campaign.skipped = skipped;
    campaign.startedAt = new Date().toISOString();
    delete campaign.completedAt;
    delete campaign.error;
    if (deferred > 0) campaign.deferredNote = deferredNote; else delete campaign.deferredNote;
    save('campaigns', campaigns);
    clog(id, 'send-start', { total: sendPhones.length, skipped, deferred, resumed: resumedCount });
    sendCampaignViaBot(campaign.id, sendPhones).catch(e => clog(id, 'send-error', {})).finally(() => activeSenders.delete(id));
    return { ok: true, total: sendPhones.length, skipped, deferred, deferredNote, alreadyDelivered: alreadyDelivered.size };
  } catch (e) {
    activeSenders.delete(id);
    throw e;
  }
}

app.post('/api/campaigns/:id/send', rateLimit({ windowMs: 60 * 1000, max: 5 }), async (req, res) => {
  const r = await startSend(req.params.id);
  if (r.error) return res.status(r.status || 400).json({ error: r.error });
  res.json({ ok: true, total: r.total, skipped: r.skipped, deferred: r.deferred || 0, deferredNote: r.deferredNote || null, alreadyDelivered: r.alreadyDelivered || 0 });
});

// Send a single SMS via the configured SMS provider (Twilio-compatible)
app.post('/api/campaigns/:id/send-sms', rateLimit({ windowMs: 60 * 1000, max: 10 }), async (req, res) => {
  const { phone, message } = req.body || {};
  if (!phone || !message) return res.status(400).json({ error: 'phone and message required' });
  if (!SMS_API_URL || !SMS_ACCOUNT_SID || !SMS_AUTH_TOKEN || !SMS_FROM_NUMBER) {
    return res.status(500).json({ error: 'SMS not configured on server' });
  }
  try {
    const result = await sendSMS({ to: phone, message: message.slice(0, 1600) });
    res.json({ ok: true, messageId: result.sid || result.message_sid || null });
  } catch (e) {
    const status = e.status || 500;
    res.status(status).json({ error: e.message || 'SMS send failed' });
  }
});

// Send a single WhatsApp message via the bot/Evolution GO (completely free)
// Requires: BOT_API_URL and BOT_ADMIN_KEY configured
app.post('/api/campaigns/:id/send-whatsapp', rateLimit({ windowMs: 60 * 1000, max: 10 }), async (req, res) => {
  const { phone, message } = req.body || {};
  if (!phone || !message) return res.status(400).json({ error: 'phone and message required' });
  if (!BOT_API_URL || !BOT_ADMIN_KEY) {
    return res.status(500).json({ error: 'WhatsApp/SMS not configured - set BOT_API_URL and BOT_ADMIN_KEY' });
  }
  try {
    const result = await sendWhatsApp({ to: phone, message: message.slice(0, 1600) });
    res.json({ ok: true, messageId: result.sid || result.message_sid || null, via: 'whatsapp' });
  } catch (e) {
    const status = e.status || 500;
    res.status(status).json({ error: e.message || 'WhatsApp send failed' });
  }
});

app.post('/api/campaigns/:id/cancel', (req, res) => {
  const campaigns = load('campaigns');
  const c = campaigns.find(c => c.id === req.params.id);
  if (!c) return res.status(404).json({ error: 'not found' });
  if (c.status !== 'sending' && c.status !== 'scheduled') return res.status(400).json({ error: `cannot cancel from status ${c.status}` });
  c.status = 'cancelled';
  c.cancelledAt = new Date().toISOString();
  save('campaigns', campaigns);
  clog(c.id, 'cancel', { status: c.status });
  res.json({ ok: true });
});

// Resume a cancelled/failed campaign WITHOUT resending delivered contacts.
// mode 'pending' (default): send only unsent+failed (delivered skipped, history kept).
// mode 'all': restart on the same ID (prior results archived, counters reset).
app.post('/api/campaigns/:id/resume', rateLimit({ windowMs: 60 * 1000, max: 5 }), async (req, res) => {
  const mode = req.body?.mode === 'all' ? 'all' : 'pending';
  if (activeSenders.has(req.params.id)) return res.status(409).json({ error: 'already sending' });
  let campaigns = load('campaigns');
  if (!Array.isArray(campaigns)) return res.status(500).json({ error: 'store corrupted' });
  const c = campaigns.find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ error: 'not found' });
  if (c.status !== 'cancelled' && c.status !== 'failed') {
    return res.status(400).json({ error: `cannot resume from status ${c.status}` });
  }
  if (sendSlotBusy(c.id)) return res.status(409).json({ error: 'another campaign is already sending — wait for it to finish' });
  activeSenders.add(c.id);
  try {
    const { phones: resolved, skipped: freshSkipped } = await resolvePhonesAsync(c);
    if (mode === 'all') {
      // Delivered contacts WILL get the message again — require explicit ack.
      if (req.body?.acknowledgeResend !== true) {
        activeSenders.delete(c.id);
        return res.status(400).json({ error: 'resending delivered contacts requires acknowledgeResend' });
      }
      const allClamped = clampToCap(resolved);
      if (allClamped.rejected) {
        activeSenders.delete(c.id);
        return res.status(429).json({ error: allClamped.error });
      }
      if (resolved.length === 0) {
        activeSenders.delete(c.id);
        return res.status(400).json({ error: freshSkipped > 0 ? `no sendable recipients (${freshSkipped} invalid skipped)` : 'no recipients' });
      }
      // archive forensics, then restart counts on the same ID
      const archive = [...(c.resultsArchive || []), ...(Array.isArray(c.results) ? c.results : [])].slice(-10000);
      const fresh = load('campaigns');
      const cur = fresh.find(x => x.id === c.id);
      if (!cur) { activeSenders.delete(c.id); return res.status(404).json({ error: 'not found' }); }
      Object.assign(cur, {
        status: 'sending', total: allClamped.keep.length, sent: 0, failed: 0, skipped: freshSkipped,
        results: [], resultsArchive: archive, startedAt: new Date().toISOString(),
      });
      delete cur.completedAt; delete cur.error; delete cur.cancelledAt;
      if (allClamped.deferred > 0) cur.deferredNote = allClamped.note; else delete cur.deferredNote;
      save('campaigns', fresh);
      clog(c.id, 'resume-all', { total: allClamped.keep.length, deferred: allClamped.deferred });
      sendCampaignViaBot(c.id, allClamped.keep).catch(() => clog(c.id, 'send-error', {})).finally(() => activeSenders.delete(c.id));
      return res.json({ ok: true, mode, total: allClamped.keep.length, alreadySent: 0, pending: allClamped.keep.length, skipped: freshSkipped, deferred: allClamped.deferred, deferredNote: allClamped.note });
    }
    // pending: delivered (ok) are skipped — across live results AND the
    // archive (resume-all parks history there); failed + never-attempted
    // are sent. History kept.
    const okPhones = deliveredPhones(c);
    const pending = resolved.filter(p => !okPhones.has(normPhone(p)));
    if (pending.length === 0) {
      activeSenders.delete(c.id);
      return res.status(400).json({ error: `nothing pending — all ${okPhones.size} delivered` });
    }
    const pendClamped = clampToCap(pending);
    if (pendClamped.rejected) {
      activeSenders.delete(c.id);
      return res.status(429).json({ error: pendClamped.error });
    }
    const fresh = load('campaigns');
    const cur = fresh.find(x => x.id === c.id);
    if (!cur) { activeSenders.delete(c.id); return res.status(404).json({ error: 'not found' }); }
    if (cur.status === 'sending') { activeSenders.delete(c.id); return res.status(409).json({ error: 'already sending' }); }
    const sentOk = (Array.isArray(cur.results) ? cur.results : []).filter(r => r.ok).length;
    const alreadyDelivered = deliveredPhones(cur).size;
    cur.status = 'sending';
    cur.total = Math.max(cur.total || 0, sentOk + (cur.failed || 0) + pendClamped.keep.length);
    cur.skipped = freshSkipped;
    cur.startedAt = cur.startedAt || new Date().toISOString();
    delete cur.completedAt; delete cur.error; delete cur.cancelledAt;
    if (pendClamped.deferred > 0) cur.deferredNote = pendClamped.note; else delete cur.deferredNote;
    save('campaigns', fresh);
    clog(c.id, 'resume-pending', { pending: pendClamped.keep.length, alreadySent: alreadyDelivered, deferred: pendClamped.deferred });
    sendCampaignViaBot(c.id, pendClamped.keep).catch(() => clog(c.id, 'send-error', {})).finally(() => activeSenders.delete(c.id));
    return res.json({ ok: true, mode, total: cur.total, alreadySent: alreadyDelivered, pending: pendClamped.keep.length, skipped: freshSkipped, deferred: pendClamped.deferred, deferredNote: pendClamped.note });
  } catch (e) {
    activeSenders.delete(c.id);
    throw e;
  }
});

async function sendCampaignViaBot(campaignId, phones) {
  let stored = load('campaigns').find(c => c.id === campaignId);
  if (!stored) return;
  const settings = (() => { try { return load('settings', {}); } catch { return {}; } })();
  const delay = Math.min(10000, Math.max(500, Number(settings.delayMs) || 3000));
  let image = '';
  try {
    image = resolveImagePayload(stored.imageUrl);
  } catch (err) {
    const all = load('campaigns');
    const idx = all.findIndex(c => c.id === campaignId);
    if (idx !== -1) {
      for (const phone of phones) {
        all[idx].results.push({ phone, ok: false, error: 'invalid image', sentAt: new Date().toISOString() });
        all[idx].failed++;
      }
      all[idx].status = 'failed';
      all[idx].error = 'invalid image';
      all[idx].completedAt = new Date().toISOString();
      save('campaigns', all);
    }
    clog(campaignId, 'send-image-fail', {});
    return;
  }
  const batchSize = Math.min(20, Math.max(1, getSettings().batchSize || DEFAULT_SETTINGS.batchSize));
  const customers = await allCustomers();
  const byPhone = new Map(customers.map(c => [normPhone(c.phone), c]));
  const groups = new Map();
  for (const phone of phones) {
    const contact = byPhone.get(phone) || { phone, name: '' };
    const s = (() => { try { return load('settings', {}); } catch { return {}; } })();
    const text = renderMessage(stored.message, contact, s, stored.variables);
    if (!groups.has(text)) groups.set(text, []);
    groups.get(text).push(phone);
  }
  const batches = [];
  for (const [text, list] of groups) {
    for (let i = 0; i < list.length; i += batchSize) batches.push({ text, phones: list.slice(i, i + batchSize) });
  }
  for (let bi = 0; bi < batches.length; bi++) {
    const { text, phones: batch } = batches[bi];
    const fresh = load('campaigns').find(c => c.id === campaignId);
    if (!fresh) return;
    if (fresh.status === 'cancelled') {
      clog(campaignId, 'send-cancelled', { batch: bi });
      return;
    }
    if (fresh.status !== 'sending') {
      clog(campaignId, 'send-aborted', { status: fresh.status });
      return;
    }
    // Cap backstop: re-checked per batch so a long send (or a parallel
    // sender) cannot overrun the cap that the start gate measured.
    // Deferred recipients have no result rows, so resume-pending picks them
    // up tomorrow. Status failed (not done) keeps resume available.
    const { room: batchRoom, cap: batchCap } = capRoom();
    if (batchRoom <= 0) {
      const stop = load('campaigns');
      const stopIdx = stop.findIndex(c => c.id === campaignId);
      if (stopIdx !== -1) {
        stop[stopIdx].status = 'failed';
        stop[stopIdx].error = 'daily send cap reached mid-send — resume tomorrow to continue';
        stop[stopIdx].capStopped = true;
        stop[stopIdx].completedAt = new Date().toISOString();
        save('campaigns', stop);
      }
      clog(campaignId, 'send-cap-stop', { batch: bi, cap: batchCap });
      return;
    }
    try {
      // 90s: the bot sends phones sequentially (~1.5-3s each with checks/uploads),
      // so a 20-batch legitimately takes 30-60s. No 504 retries (see botApiWithRetry).
      // idempotency_base lets the bot replay stored results instead of re-sending
      // on duplicate delivery (retries, double-clicks, scheduler races).
      // Retry clones carry the ORIGINAL campaign id as base so already-delivered
      // phones replay instead of re-sending.
      const idemBase = stored.idempotencyBase || campaignId;
      const result = await resolveBroadcastResult(await botApiWithRetry('/admin/broadcast/send', {
        method: 'POST',
        body: JSON.stringify({ phones: batch, message: text, image_url: image, idempotency_base: idemBase }),
        timeoutMs: 90000,
      }, 3));
      const cur = load('campaigns');
      const idx = cur.findIndex(c => c.id === campaignId);
      if (idx === -1) return;
      if (result.results) {
        const newlyDead = [];
        for (const r of result.results) {
          cur[idx].results.push({ phone: r.phone, name: byPhone.get(r.phone)?.name || '', ok: !!r.ok, error: r.error || null, sentAt: new Date().toISOString() });
          // Dead numbers are expected list churn — count as skipped, not failed,
          // so the delivery rate reflects real send health.
          if (!r.ok && /not registered on WhatsApp/i.test(r.error || '')) {
            cur[idx].skipped++;
            newlyDead.push(r.phone);
          }
          else if (r.ok) cur[idx].sent++;
          else cur[idx].failed++;
        }
        // Learn: never attempt these numbers again (auto-skipped in resolve).
        addToBlocklist(newlyDead);
      } else {
        for (const phone of batch) {
          cur[idx].results.push({ phone, name: byPhone.get(phone)?.name || '', ok: false, error: 'API error', sentAt: new Date().toISOString() });
          cur[idx].failed++;
        }
      }
      save('campaigns', cur);
    } catch (err) {
      const cur = load('campaigns');
      const idx = cur.findIndex(c => c.id === campaignId);
      if (idx === -1) return;
      const msg = err.status === 429 ? 'rate limited' : err.status === 504 ? 'timeout (delivery unknown — verify before retry)' : 'send failed';
      for (const phone of batch) {
        cur[idx].results.push({ phone, name: byPhone.get(phone)?.name || '', ok: false, error: msg, sentAt: new Date().toISOString() });
        cur[idx].failed++;
      }
      save('campaigns', cur);
      clog(campaignId, 'batch-fail', { batch: bi, status: err.status || 0 });
    }
    if (bi + 1 < batches.length && delay > 0) {
      await new Promise(r => setTimeout(r, delay));
    }
  }
  const all = load('campaigns');
  const idx = all.findIndex(c => c.id === campaignId);
  if (idx !== -1) {
    if (all[idx].status === 'cancelled') {
      clog(campaignId, 'send-end-cancelled', {});
    } else {
      all[idx].status = 'done';
      all[idx].completedAt = new Date().toISOString();
      clog(campaignId, 'send-done', { sent: all[idx].sent, failed: all[idx].failed });
    }
    save('campaigns', all);
  }
}

// ═══════════════════════════════════════════
// DASHBOARD
// ═══════════════════════════════════════════
app.get('/api/dashboard', async (_req, res) => {
  const campaigns = load('campaigns');
  // Merged total: bot total (uncapped) + local-only contacts, deduped by phone.
  // Uses the same merged set as /api/customers so the count matches the list.
  const { customers: merged, botOk, botTotal } = await getMergedCustomers();
  let totalCustomers = merged.length;
  if (botOk && typeof botTotal === 'number' && botTotal > 0) {
    const localOnly = merged.filter(c => c.source === 'local').length;
    const botFetchedUnique = merged.length - localOnly;
    if (botTotal > botFetchedUnique) {
      // Bot has more than the 2000-row fetch window: uncapped total + locals.
      // Upper bound if locals overlap unfetched bot rows (documented).
      totalCustomers = botTotal + localOnly;
    } else {
      totalCustomers = merged.length;
    }
  }
  // Totals include archived results so resume-all restarts don't erase history.
  // Live counters already cover live rows; archive rows are counted from data.
  let totalSent = 0, totalFailed = 0;
  const sentByDay = new Map();
  const countRow = (r) => {
    if (r.ok) {
      const day = istDay(r.sentAt);
      if (day) sentByDay.set(day, (sentByDay.get(day) || 0) + 1);
    }
  };
  for (const c of campaigns) {
    totalSent += (c.sent || 0);
    totalFailed += (c.failed || 0);
    if (Array.isArray(c.results)) for (const r of c.results) countRow(r);
    if (Array.isArray(c.resultsArchive)) for (const r of c.resultsArchive) {
      if (r.ok) totalSent++;
      else totalFailed++;
      countRow(r);
    }
  }
  // Activity by SEND day (IST), not campaign creation day — new sends on old
  // campaigns move the bars. Campaigns without results fall back to startedAt.
  const last7 = [];
  for (let i = 6; i >= 0; i--) {
    const key = istDay(Date.now() - i * 86400000);
    const dayCampaigns = campaigns.filter(c => istDay(c.createdAt) === key);
    let sent = sentByDay.get(key) || 0;
    if (sent === 0) {
      for (const c of campaigns) {
        if (Array.isArray(c.results) && c.results.length > 0) continue;
        const activeAt = c.startedAt || c.completedAt || c.createdAt;
        if (istDay(activeAt) === key) sent += (c.sent || 0);
      }
    }
    last7.push({ date: key, campaigns: dayCampaigns.length, sent });
  }
  // Tag counts from the merged set (single count per contact). Previously
  // localTags + local file were summed separately, double-counting imports
  // (import writes tags to both stores).
  const tagCounts = {};
  for (const c of merged) {
    if (Array.isArray(c.tags)) for (const t of c.tags) {
      const s = String(t || '').slice(0, 50);
      if (s) tagCounts[s] = (tagCounts[s] || 0) + 1;
    }
  }
  // Most recently ACTIVE first (completed/started/created), not file order.
  const activeTs = (c) => Date.parse(c.completedAt || c.startedAt || c.createdAt) || 0;
  const recentCampaigns = [...campaigns].sort((a, b) => activeTs(b) - activeTs(a)).slice(0, 5);
  res.setHeader('Cache-Control', 'no-store, must-revalidate');
  res.json({
    totalCustomers,
    totalCampaigns: campaigns.length,
    totalSent, totalFailed,
    deliveryRate: totalSent + totalFailed > 0 ? Math.round((totalSent / (totalSent + totalFailed)) * 100) : 0,
    recentCampaigns, last7, tagCounts,
  });
});

// ═══════════════════════════════════════════
// TEST SEND
// ═══════════════════════════════════════════
app.post('/api/test-send', rateLimit({ windowMs: 60 * 1000, max: 10 }), async (req, res) => {
  const { phone, message, imageUrl, variables } = req.body || {};
  if (!phone || !message) return res.status(400).json({ error: 'phone and message required' });
  if (typeof message !== 'string' || message.length > 4096) return res.status(400).json({ error: 'invalid message' });
  const normed = normPhone(phone);
  if (!isSendablePhone(normed)) return res.status(400).json({ error: 'invalid phone' });
  const testCap = checkDailyCap(1);
  if (!testCap.ok) return res.status(429).json({ error: testCap.error });
  let image = '';
  try {
    image = resolveImagePayload(imageUrl);
  } catch (err) {
    return res.status(400).json({ error: 'invalid image' });
  }
  try {
    const settings = (() => { try { return load('settings', {}); } catch { return {}; } })();
    const customers = await allCustomers();
    const contact = customers.find(c => normPhone(c.phone) === normed) || { phone: normed, name: '' };
    const text = renderMessage(message.slice(0, 4096), contact, settings, sanitizeVariables(variables));
    const result = await resolveBroadcastResult(await botApiWithRetry('/admin/broadcast/send', {
      method: 'POST',
      body: JSON.stringify({ phones: [normed], message: text, image_url: image }),
    }, 2));
    const r = result.results?.[0];
    res.json({ ok: r?.ok || false, result: r || { ok: false }, rendered: text });
  } catch (err) {
    const status = err.status || 500;
    if (status === 401) return res.status(502).json({ error: 'bot auth failed' });
    if (status === 429) return res.status(429).json({ error: 'rate limited' });
    res.status(502).json({ error: 'send failed' });
  }
});

// Hydrate the shared store before any route, scheduler tick or boot recovery
// runs. Top-level await is available (type: module) and keeps all existing
// synchronous callers of load()/save() unchanged.
await initStore();

// ── Scheduled campaign checker (every 30s, DB-backed leader election) ──
// The advisory lock lives on a dedicated connection: a session-scoped lock
// acquired via a pooled client could be released on a different connection.
// Exactly one replica ticks at a time, so no scheduled campaign is sent twice.
let schedulerTimer = null;
let schedulerLockClient = null;
async function acquireSchedulerLock() {
  // JSON dev mode has a single process: preserve the old local-only behaviour.
  if (!pgClient) return { client: null, acquired: true };
  try {
    if (!schedulerLockClient) {
      schedulerLockClient = new pg.Client({ connectionString: CAMPAIGN_DATABASE_URL, connectionTimeoutMillis: 5000 });
      await schedulerLockClient.connect();
    }
    const r = await schedulerLockClient.query('SELECT pg_try_advisory_lock($1) AS acquired', [SCHEDULER_LOCK_KEY]);
    return { client: schedulerLockClient, acquired: !!r.rows?.[0]?.acquired };
  } catch (e) {
    console.error(JSON.stringify({ ts: new Date().toISOString(), op: 'scheduler-lock-error', error: String(e.message || e) }));
    schedulerLockClient = null; // force a fresh connection on the next tick
    return { client: null, acquired: false };
  }
}
async function releaseSchedulerLock(client) {
  if (!client) return;
  try {
    await client.query('SELECT pg_advisory_unlock($1)', [SCHEDULER_LOCK_KEY]);
  } catch (e) {
    console.error(JSON.stringify({ ts: new Date().toISOString(), op: 'scheduler-unlock-error', error: String(e.message || e) }));
  }
}
async function schedulerTick() {
  if (schedulerRunning) return;      // local guard: never overlap in one process
  schedulerRunning = true;
  let lockClient = null;
  let acquired = false;
  try {
    const lock = await acquireSchedulerLock();
    lockClient = lock.client;
    acquired = lock.acquired;
    if (!acquired) return;            // another replica holds the lock
    const campaigns = load('campaigns');
    if (!Array.isArray(campaigns)) return;
    const now = new Date();
    for (const c of campaigns) {
      if (c.status === 'scheduled' && c.scheduledAt && !Number.isNaN(new Date(c.scheduledAt).getTime()) && new Date(c.scheduledAt) <= now) {
        clog(c.id, 'scheduler-fire', { name: c.name });
        const r = await startSend(c.id);
        if (r.error) {
          clog(c.id, 'scheduler-skip', {});
          // do not demote: keep scheduled for retry, unless invalid
          if (r.status === 400) {
            const all = load('campaigns');
            const idx = all.findIndex(x => x.id === c.id);
            if (idx !== -1 && all[idx].status === 'scheduled') {
              // keep scheduled; operator must fix recipients
            }
          }
        }
      }
    }
  } catch (e) {
    console.error(JSON.stringify({ ts: new Date().toISOString(), op: 'scheduler-error' }));
  } finally {
    if (acquired) await releaseSchedulerLock(lockClient);
    schedulerRunning = false;
  }
}
schedulerTimer = setInterval(() => { schedulerTick().catch(() => {}); }, 30000);
schedulerTimer.unref();
// crash recovery: mark stale sending as failed on boot
try {
  const existing = load('campaigns');
  if (Array.isArray(existing)) {
    let dirty = false;
    for (const c of existing) {
      if (c.status === 'sending' && !activeSenders.has(c.id)) {
        c.status = 'failed';
        c.error = 'interrupted (restart)';
        c.completedAt = new Date().toISOString();
        dirty = true;
        clog(c.id, 'recover-interrupted', {});
      }
    }
    if (dirty) save('campaigns', existing);
  }
} catch {}

// seed learned blocklist from past 'not registered' failures (one-time catch-up)
seedBlocklistFromResults();

// ── Production static hosting ──
const DIST_DIR = join(ROOT, 'dist');
if (existsSync(join(DIST_DIR, 'index.html'))) {
  console.log('Serving production UI from dist/');
  app.use(express.static(DIST_DIR));
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/uploads/')) {
      return res.status(404).json({ error: 'not found' });
    }
    res.sendFile(join(DIST_DIR, 'index.html'));
  });
}

// multer/fileFilter + JSON error handling (must be before listen)
app.use((err, _req, res, _next) => {
  if (err && /import type not allowed/i.test(err.message)) return res.status(400).json({ error: 'only .csv/.xlsx/.xls allowed' });
  if (err && /type not allowed/i.test(err.message)) return res.status(400).json({ error: 'invalid image type (jpeg/png/webp/gif only)' });
  if (err && /Not allowed by CORS/i.test(err.message)) return res.status(403).json({ error: 'origin not allowed' });
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'file too large (max 5MB)' });
  if (err && err.type === 'entity.too.large') return res.status(400).json({ error: 'payload too large' });
  if (err instanceof SyntaxError) return res.status(400).json({ error: 'invalid JSON' });
  if (err) return res.status(400).json({ error: 'upload failed' });
});

const PORT = process.env.PORT || 3001;
const server = app.listen(PORT, () => console.log(`Campaign Runner on http://localhost:${PORT} — connected to bot`));
async function shutdown() {
  console.log('Shutting down campaign runner...');
  try { if (schedulerTimer) clearInterval(schedulerTimer); } catch {}
  try { if (refreshTimer) clearInterval(refreshTimer); } catch {}
  // Drain write-through queue so a graceful restart cannot lose the last save.
  try { await flushStores(); } catch {}
  try { await pgClient?.end(); } catch {}
  try { await pgWriteClient?.end(); } catch {}
  try { await schedulerLockClient?.end(); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => { shutdown().catch(() => process.exit(0)); });
process.on('SIGINT', () => { shutdown().catch(() => process.exit(0)); });
