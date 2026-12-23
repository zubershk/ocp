const { app, BrowserWindow, shell, dialog, Tray, Menu, ipcMain, session } = require('electron');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const fs = require('fs');
const { autoUpdater } = require('electron-updater');

let mainWindow = null;
let botProcess = null;
let evolutionProcess = null;
let tray = null;
// True only once the app is really quitting: window close hides to the tray.
let isQuitting = false;
const BOT_PORT = 8090;
const EVOLUTION_PORT = 8080;
const isDev = !app.isPackaged;

// ── Persistent logs ──
// The packaged app has no console, so tee main-process output to a rotating
// file under userData/logs (opened from Help → Open Logs Folder).
function setupLogging() {
  try {
    const logDir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const logFile = path.join(logDir, 'app.log');
    try {
      if (fs.statSync(logFile).size > 5 * 1024 * 1024) fs.renameSync(logFile, logFile + '.1');
    } catch {}
    const stream = fs.createWriteStream(logFile, { flags: 'a' });
    // Disk-full/EPIPE must not crash the app through an unhandled 'error'.
    stream.on('error', () => {});
    for (const level of ['log', 'warn', 'error']) {
      const orig = console[level].bind(console);
      console[level] = (...args) => {
        orig(...args);
        try {
          const text = args.map((a) => {
            if (typeof a === 'string') return a;
            try { return JSON.stringify(a); } catch { return String(a); }
          }).join(' ');
          stream.write(`${new Date().toISOString()} [${level}] ${text}\n`);
        } catch {}
      };
    }
  } catch {
    // Logging must never prevent startup.
  }
}

// Must match the electron-builder appId so Windows notifications and the
// taskbar identify the app correctly.
if (process.platform === 'win32') app.setAppUserModelId('com.ocp.desktop');

// ── Paths ──

function getBotPath() {
  const exe = 'bot-ocp' + (process.platform === 'win32' ? '.exe' : '');
  // Packaged: binaries live in process.resourcesPath/<name>/
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'bot', exe);
  }
  // Dev: binaries live in electron/resources/<name>/
  const resourcePath = path.join(__dirname, 'resources', 'bot', exe);
  if (fs.existsSync(resourcePath)) return resourcePath;
  return path.join(__dirname, '..', '..', 'bot', exe);
}

function getEvolutionPath() {
  const exe = 'evolution-go' + (process.platform === 'win32' ? '.exe' : '');
  if (app.isPackaged) {
    const packaged = path.join(process.resourcesPath, 'evolution-go', exe);
    if (fs.existsSync(packaged)) return packaged;
    return null; // Evolution GO is optional
  }
  const resourcePath = path.join(__dirname, 'resources', 'evolution-go', exe);
  if (fs.existsSync(resourcePath)) return resourcePath;
  const fallback = path.join(__dirname, '..', '..', 'evolution-go', exe);
  return fs.existsSync(fallback) ? fallback : null;
}

function getDataDir() {
  return path.join(app.getPath('userData'), 'data');
}

// ── Evolution GO lifecycle (optional) ──

function startEvolution() {
  return new Promise((resolve) => {
    const evoPath = getEvolutionPath();
    if (!evoPath || !fs.existsSync(evoPath)) {
      console.warn('Evolution GO binary not found — WhatsApp gateway disabled.');
      resolve();
      return;
    }

    // Don't spawn a second instance if one is already listening.
    probePortFree(EVOLUTION_PORT).then((free) => {
      if (!free) {
        // Could be a leftover instance or an unrelated service - don't assume
        // it is ours, just skip spawning.
        console.warn(`Port ${EVOLUTION_PORT} already in use; not starting another Evolution GO.`);
        resolve();
        return;
      }

      const dataDir = path.join(getDataDir(), 'evolution');
      if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

      evolutionProcess = spawn(evoPath, [], {
        env: {
          ...process.env,
          SERVER_PORT: String(EVOLUTION_PORT),
          // SQLite file URLs need forward slashes, even on Windows.
          DATABASE_URL: `file:${dataDir.replace(/\\/g, '/')}/evolution.db`,
          // evolution-go expects GLOBAL_API_KEY; the bot sends EVOLUTION_API_KEY
          // (getSecrets().evolutionKey). They MUST match or API calls 401.
          GLOBAL_API_KEY: getSecrets().evolutionKey,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      evolutionProcess.stdout.on('data', (data) => console.log(`[evolution] ${data.toString().trim()}`));
      evolutionProcess.stderr.on('data', (data) => console.error(`[evolution:err] ${data.toString().trim()}`));
      evolutionProcess.on('error', (err) => {
        console.warn('Evolution GO failed to start:', err.message);
        evolutionProcess = null;
      });
      evolutionProcess.on('exit', (code) => {
        console.log(`Evolution exited with code ${code}`);
        evolutionProcess = null;
      });

      // Wait until the gateway actually accepts connections instead of a
      // fixed sleep, so the bot's webhook setup doesn't race it.
      waitForPort(EVOLUTION_PORT, 10000).then((ok) => {
        if (!ok) console.warn('Evolution GO is not listening yet after 10s; continuing anyway.');
        resolve();
      });
    }).catch((err) => {
      console.warn('Evolution GO port probe failed:', err.message);
      resolve();
    });
  });
}

// Resolve true once something accepts TCP connections on 127.0.0.1:port.
function waitForPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      const socket = net.connect({ host: '127.0.0.1', port });
      let settled = false;
      const retry = () => {
        if (settled) return;
        settled = true;
        socket.destroy();
        if (Date.now() >= deadline) resolve(false);
        else setTimeout(attempt, 250);
      };
      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(true);
      });
      socket.once('error', retry);
      // A stalled connect must not hang startup past the deadline.
      socket.setTimeout(2000, retry);
    };
    attempt();
  });
}

// ── Per-install secrets (never ship a shared key in a released binary) ──
let installSecrets = null;
const SECRET_FIELDS = ['adminKey', 'otpPepper', 'webhookSecret', 'evolutionKey'];

function getSecrets() {
  if (installSecrets) return installSecrets;
  const dir = getDataDir();
  const file = path.join(dir, 'secrets.json');

  if (fs.existsSync(file)) {
    // Hard-fail on a corrupt/invalid file instead of silently regenerating
    // (which would orphan existing encrypted data / sessions).
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new Error(`secrets.json is corrupt (${e.message}); refusing to start. ` +
        `Restore it from backup or remove it to generate a fresh install (existing data may not decrypt).`);
    }
    for (const f of SECRET_FIELDS) {
      if (typeof parsed?.[f] !== 'string' || parsed[f].length === 0) {
        throw new Error(`secrets.json is missing/invalid field "${f}"; refusing to start.`);
      }
    }
    installSecrets = parsed;
    // Backfill for installs created before this field existed (#17):
    // persist the generated token so the WhatsApp instance identity is stable.
    if (typeof installSecrets.evolutionInstanceToken !== 'string' || !installSecrets.evolutionInstanceToken) {
      installSecrets.evolutionInstanceToken = crypto.randomBytes(16).toString('hex');
      try {
        atomicWriteFileSync(file, JSON.stringify(installSecrets), 0o600);
      } catch (e) {
        console.error('Failed to persist backfilled evolutionInstanceToken:', e);
      }
    }
    return installSecrets;
  }

  // First run: generate and persist ATOMICALLY (temp file + rename) with 0600.
  installSecrets = {
    adminKey: crypto.randomBytes(32).toString('hex'),
    otpPepper: crypto.randomBytes(32).toString('hex'),
    webhookSecret: crypto.randomBytes(24).toString('hex'),
    evolutionKey: crypto.randomBytes(24).toString('hex'),
    evolutionInstanceToken: crypto.randomBytes(16).toString('hex'), // persist across restarts (#17)
  };
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(file, JSON.stringify(installSecrets), 0o600);
  } catch (e) {
    throw new Error(`Failed to persist secrets: ${e.message}`);
  }
  return installSecrets;
}

// ── Desktop config (mode + hosted account) ──
// Stored separately from secrets.json. secrets.json is the local bot's machine
// identity; config.json holds the user's choice of local vs cloud backend.
let desktopConfigCache = null;
const DEFAULT_DESKTOP_CONFIG = Object.freeze({ mode: 'local', hostedApiUrl: '', hostedAdminKey: '' });

function getDesktopConfig() {
  if (desktopConfigCache) return desktopConfigCache;
  const file = path.join(getDataDir(), 'config.json');
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      let mode = parsed.mode === 'cloud' ? 'cloud' : 'local';
      const hostedApiUrl = typeof parsed.hostedApiUrl === 'string' ? parsed.hostedApiUrl.trim().replace(/\/+$/, '') : '';
      const hostedAdminKey = typeof parsed.hostedAdminKey === 'string' ? parsed.hostedAdminKey.trim() : '';
      // Cloud mode with missing creds is invalid — fall back to local (#2).
      if (mode === 'cloud' && (!hostedApiUrl || !hostedAdminKey)) {
        console.warn('[cloud] invalid stored config (missing creds) — falling back to local');
        mode = 'local';
      }
      desktopConfigCache = { mode, hostedApiUrl, hostedAdminKey };
      return desktopConfigCache;
    }
  } catch (e) { console.error('Failed to read desktop config:', e); }
  desktopConfigCache = { ...DEFAULT_DESKTOP_CONFIG };
  return desktopConfigCache;
}

function setDesktopConfig(patch) {
  const current = getDesktopConfig();
  const next = {
    mode: patch && patch.mode === 'cloud' ? 'cloud' : 'local',
    hostedApiUrl: typeof patch?.hostedApiUrl === 'string' ? patch.hostedApiUrl.trim().replace(/\/+$/, '') : current.hostedApiUrl,
    hostedAdminKey: typeof patch?.hostedAdminKey === 'string' ? patch.hostedAdminKey.trim() : current.hostedAdminKey,
  };
  if (next.mode === 'cloud') {
    if (!next.hostedApiUrl || !next.hostedAdminKey) {
      throw new Error('Hosted URL and admin key are required for cloud mode');
    }
    let parsed;
    try { parsed = new URL(next.hostedApiUrl); } catch { throw new Error('Invalid hosted URL'); }
    // https only (http is allowed just for a local backend): the admin key
    // is sent to this origin.
    const isLocalHost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol !== 'https:' && !(isLocalHost && parsed.protocol === 'http:')) {
      throw new Error('Hosted URL must use https (http is only allowed for localhost)');
    }
    // Reject URLs with a path prefix — the proxy targets origin only (#15).
    if (parsed.pathname !== '/' && parsed.pathname !== '') {
      throw new Error('Hosted URL must not include a path');
    }
  }
  try {
    fs.mkdirSync(getDataDir(), { recursive: true, mode: 0o700 });
    // Atomic write: temp file + rename so a crash can't leave truncated config (#2).
    const file = path.join(getDataDir(), 'config.json');
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    console.error('Failed to persist desktop config:', e);
    throw new Error('Could not save backend mode: ' + e.message);
  }
  desktopConfigCache = next;
  return next;
}

// Write a file atomically: write temp in same dir, fsync, rename.
function atomicWriteFileSync(file, data, mode = 0o600) {
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  try {
    const fd = fs.openSync(tmp, 'w', mode);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
  try { fs.chmodSync(file, mode); } catch {}
}

// ── Admin key injection ──
// The real admin key must never reach renderer JS (any XSS would leak it).
// The renderer sends a placeholder; this layer swaps in the real key for
// every request to our origins. Re-run whenever the backend mode changes.
function adminKeyForRequest() {
  const cfg = getDesktopConfig();
  // Cloud mode: the renderer used to receive the hosted key and send it to
  // the local bot, which proxies to the hosted backend - preserve that.
  if (cfg.mode === 'cloud' && cfg.hostedAdminKey) return cfg.hostedAdminKey;
  return process.env.BOT_ADMIN_KEY || getSecrets().adminKey;
}

function installAdminKeyInjection() {
  const cfg = getDesktopConfig();
  const urls = [`http://localhost:${BOT_PORT}/*`, `http://127.0.0.1:${BOT_PORT}/*`];
  // Only the configured hosted origin, and only when it is actually in use:
  // otherwise a stale hostedApiUrl would receive the local key.
  if (cfg.mode === 'cloud' && cfg.hostedApiUrl) urls.push(cfg.hostedApiUrl.replace(/\/+$/, '') + '/*');
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls }, (details, callback) => {
    const headers = { ...details.requestHeaders };
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === 'x-admin-key') delete headers[k];
    }
    headers['X-Admin-Key'] = adminKeyForRequest();
    callback({ requestHeaders: headers });
  });
}

// ── Backend lifecycle (embedded SQLite — no external DB needed) ──

function startBackend() {
  return new Promise((resolve, reject) => {
    const botPath = getBotPath();
    const dataDir = getDataDir();
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

    const cfg = getDesktopConfig();
    const dbFile = path.join(dataDir, 'ocp.db');
    const env = {
      ...process.env,
      BOT_PORT: String(BOT_PORT),
      GIN_MODE: 'release',
      SINGLE_TENANT_MODE: 'true',
      INITIAL_ORG_SLUG: 'ocp',
      INITIAL_ORG_NAME: 'OCP',
      INITIAL_RESTAURANT_SLUG: 'ocp',
      BOT_DATABASE_URL: `sqlite://${dbFile}`,
      CORS_ALLOWED_ORIGINS: `http://localhost:${BOT_PORT}`,
      DESKTOP_MODE: 'true',
      DATA_DIR: dataDir,
      STORAGE_BACKEND: 'local',
      STORAGE_LOCAL_DIR: path.join(dataDir, 'uploads'),
      BOT_ADMIN_KEY: process.env.BOT_ADMIN_KEY || getSecrets().adminKey,
      OTP_PEPPER: process.env.OTP_PEPPER || getSecrets().otpPepper,
      EVOLUTION_WEBHOOK_SECRET: process.env.EVOLUTION_WEBHOOK_SECRET || getSecrets().webhookSecret,
      RESTAURANT_WHATSAPP_NUMBER: '',
      EVOLUTION_API_URL: `http://127.0.0.1:${EVOLUTION_PORT}`,
      EVOLUTION_API_KEY: getSecrets().evolutionKey,
      EVOLUTION_INSTANCE: 'OCP',
      EVOLUTION_INSTANCE_TOKEN: process.env.EVOLUTION_INSTANCE_TOKEN || getSecrets().evolutionInstanceToken,
      RATE_LIMIT_BACKEND: 'local',
      BROADCAST_ASYNC: '0',
      OCP_DESKTOP_FRONTEND_DIR: app.isPackaged
        ? path.join(process.resourcesPath, 'frontend-dist')
        : path.join(__dirname, '..', 'dist'),
      // Cloud mode: local bot still hosts the SPA, but proxies API/admin
      // calls to the hosted backend with the hosted account key.
      OCP_CLOUD_API_URL: cfg.mode === 'cloud' ? cfg.hostedApiUrl : '',
      OCP_CLOUD_ADMIN_KEY: cfg.mode === 'cloud' ? cfg.hostedAdminKey : '',
    };

    const botDir = path.join(__dirname, '..', '..', 'bot');
    let startAttempts = 0;
    const maxStartAttempts = 5;
    let retryTimer = null;

    function startBot() {
      botProcess = spawn(botPath, [], { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: botDir });

      botProcess.stdout.on('data', (data) => console.log(`[bot] ${data.toString().trim()}`));
      botProcess.stderr.on('data', (data) => console.error(`[bot:err] ${data.toString().trim()}`));
      botProcess.on('error', (err) => {
        console.error('Failed to start bot:', err);
        // Node does not emit 'exit' after a spawn error: clear the poller and
        // detach the handle so stopBot() cannot hang forever.
        if (!finished) { finished = true; clearInterval(check); }
        botProcess = null;
        reject(err);
      });
      botProcess.on('exit', (code) => {
        console.log(`Bot exited with code ${code}`);
        botProcess = null;
        // Stop this attempt's health poller so it can't reject the startup
        // promise after a later retry has succeeded.
        if (!finished) { finished = true; clearInterval(check); }
        // If the bot exited quickly (likely port conflict) and we haven't
        // exhausted retries, try again after a short delay.
        if (!stopping && startAttempts < maxStartAttempts) {
          startAttempts++;
          console.log(`Bot exited quickly (code ${code}), retrying in 2s...`);
          // Track the timer so a quit/stop can cancel the retry.
          retryTimer = setTimeout(() => { retryTimer = null; if (!stopping) startBot(); }, 2000);
          return;
        }
        // Unexpected crash: tell the user and offer a restart so the window
        // isn't left permanently blank.
        if (!stopping && mainWindow && !mainWindow.isDestroyed()) {
          dialog.showMessageBox(mainWindow, {
            type: 'error',
            title: 'Backend stopped',
            message: `The OCP backend stopped unexpectedly (exit code ${code}).`,
            buttons: ['Restart', 'Quit'],
          }).then((r) => {
            if (r.response === 0) {
              stopping = false;
              startBackend().catch((e) => dialog.showErrorBox('Restart failed', e.message));
            } else {
              app.quit();
            }
          }).catch(() => {});
        }
      });

      const maxAttempts = 120;
      let attempts = 0;
      let finished = false;
      const finish = (fn, arg) => { if (!finished) { finished = true; clearInterval(check); fn(arg); } };
      const check = setInterval(() => {
        attempts++;
        const req = http.get(`http://127.0.0.1:${BOT_PORT}/health`, { timeout: 1000 }, (res) => {
          res.resume(); // consume response so sockets don't leak
          if (res.statusCode === 200 && botProcess) { backendRunning = true; finish(resolve); }
        });
        // Don't let a half-open connection leak a socket per tick.
        req.on('timeout', () => req.destroy());
        req.on('error', () => {
          if (attempts >= maxAttempts) {
            // The comment above claimed the child is killed on timeout -
            // actually do it so a wedged bot doesn't linger.
            try { botProcess?.kill(); } catch {}
            finish(reject, new Error('Bot failed to start within 60 seconds'));
          }
        });
      }, 500);
    }


    // Probe port 8090 BEFORE spawning: refuse to bind onto a foreign backend
    // (leftover bot, dev server) that would silently serve another DB.
    probePortFree(BOT_PORT).then((free) => {
      if (!free) { reject(new Error(`Port ${BOT_PORT} is already in use by another process; refusing to start`)); return; }
      startBot();
    }).catch((err) => reject(err));
  });
}

// Resolve true if nothing is already listening on 127.0.0.1:port.
function probePortFree(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1000 }, (res) => {
      res.resume();
      resolve(false); // something answered -> port busy
    });
    req.on('error', () => resolve(true)); // connection refused -> free
    req.on('timeout', () => {
      // The TCP connection succeeded but nothing answered HTTP in time:
      // something is listening, so treat the port as busy.
      req.destroy();
      resolve(false);
    });
  });
}

// (child killed on timeout inside the health-poll above)

let stopping = false;
// True while the embedded backend is known to be serving (survives the retry
// window where botProcess is momentarily null).
let backendRunning = false;
// Stop ONLY the bot (e.g. for a consistent backup snapshot). Never kills
// Evolution GO, so WhatsApp stays connected across a backup. Resolves after
// the process exits (and a short port-release grace) to avoid stop races.
function stopBot() {
  stopping = true;
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  return new Promise((resolve) => {
    if (!botProcess) { backendRunning = false; resolve(); return; }
    const child = botProcess;
    if (child.exitCode !== null) { botProcess = null; backendRunning = false; resolve(); return; }
    let settled = false;
    const done = (graceMs) => {
      if (settled) return;
      settled = true;
      botProcess = null;
      backendRunning = false;
      setTimeout(resolve, graceMs);
    };
    // A child that ignores SIGTERM must not hang quit/backup forever.
    const killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 10000);
    child.once('exit', () => { clearTimeout(killTimer); done(5000); });
    try { child.kill('SIGTERM'); } catch { clearTimeout(killTimer); done(0); }
  });
}
async function stopEvolution() {
  if (!evolutionProcess) return;
  const proc = evolutionProcess;
  evolutionProcess = null;
  try { proc.kill('SIGTERM'); } catch {}
  // Wait (bounded) so the process is really gone before restarting.
  await new Promise((resolve) => {
    if (proc.exitCode !== null) return resolve();
    const t = setTimeout(resolve, 5000);
    proc.once('exit', () => { clearTimeout(t); resolve(); });
  });
}
function stopBackend() {
  return stopBot().then(stopEvolution);
}

// ── Window management ──

function createWindow() {
  const iconPath = path.join(__dirname, 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 700,
    title: 'OCP',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    show: true,
  });

  mainWindow.loadURL(`http://localhost:${BOT_PORT}`).catch((e) => console.error('loadURL failed:', e.message));

  // Only expose DevTools in development — first-run users shouldn't see it.
  // Only open DevTools automatically when explicitly requested.
  if (isDev && process.env.OCP_DEVTOOLS === '1') mainWindow.webContents.openDevTools();

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    // -3 = ERR_ABORTED (superseded navigation); handle only real main-frame failures.
    if (isMainFrame === false || errorCode === -3) return;
    console.error('Failed to load:', validatedURL, errorCode, errorDescription);
    dialog.showMessageBox(mainWindow, {
      type: 'error',
      title: 'Load failed',
      message: `Failed to load ${validatedURL}`,
      detail: errorDescription,
      buttons: ['Retry', 'Quit'],
      defaultId: 0,
    }).then((r) => {
      const w = mainWindow;
      if (r.response === 0) {
        if (w) w.loadURL(`http://localhost:${BOT_PORT}`).catch((e) => console.error('loadURL retry failed:', e.message));
      } else app.quit();
    }).catch(() => {});
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  // Closing the window hides it to the tray: the backend keeps serving
  // orders. A real quit (tray/menu Quit, updater) sets isQuitting first.
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    dialog.showErrorBox('Renderer crashed', `The OCP renderer process crashed (${details.reason}). Please restart the app.`);
    app.quit();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // Only http(s) is forwarded externally; everything else (file:, data:)
    // is denied so renderer content cannot open arbitrary OS URLs.
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch((e) => console.error('openExternal failed:', e && e.message));
      return { action: 'deny' };
    }
    return { action: 'deny' };
  });
  // Prevent in-window navigation to external sites (keep the app shell local).
  // Compare parsed ORIGINS, not string prefixes (`http://localhost:8090@evil`
  // has host evil, not localhost).
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const appOrigin = `http://localhost:${BOT_PORT}`;
    let targetOrigin = null;
    try { targetOrigin = new URL(url).origin; } catch { targetOrigin = null; }
    if (targetOrigin !== appOrigin) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });
  // Server redirects (302) do not fire will-navigate; without this a redirect
  // could load a foreign origin in a window that still has the preload bridge.
  mainWindow.webContents.on('will-redirect', (event, url) => {
    const appOrigin = `http://localhost:${BOT_PORT}`;
    let targetOrigin = null;
    try { targetOrigin = new URL(url).origin; } catch { targetOrigin = null; }
    if (targetOrigin !== appOrigin) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });

  // A renderer `beforeunload` (e.g. POS unsaved-cart guard) calls preventDefault
  // which Electron surfaces here. Ask the user; don't silently cancel quit.
  // NOTE: backend is stopped in `will-quit`, only after quit isn't cancelled.
  mainWindow.webContents.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      buttons: ['Leave', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      title: 'Unsaved work',
      message: 'You have unsaved work. Leave anyway?',
    });
    if (choice === 0) {
      event.preventDefault(); // allow the unload/quit to proceed
    } else {
      // Quit was cancelled: the next window close should hide again.
      isQuitting = false;
    }
  });
}

// ── System tray ──

function createTray() {
  const iconPath = path.join(__dirname, 'icon.png');
  if (!fs.existsSync(iconPath)) return;
  try {
    tray = new Tray(iconPath);
    const contextMenu = Menu.buildFromTemplate([
      { label: 'Show', click: () => { mainWindow?.show(); mainWindow?.focus(); } },
      { type: 'separator' },
      { label: 'Check for Updates', click: () => checkForUpdates(true) },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ]);
    tray.setToolTip('OCP');
    tray.setContextMenu(contextMenu);
    tray.on('click', () => { mainWindow?.show(); mainWindow?.focus(); });
  } catch (e) {
    // Some Linux desktops have no tray support; the app still works without it.
    console.warn('Tray unavailable:', e.message);
    tray = null;
  }
}

// ── Auto-updates (with user permission) ──

// Never download or install without explicit user consent.
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = false;

function checkForUpdates(manual = false) {
  if (!app.isPackaged) {
    if (manual) dialog.showMessageBox(mainWindow, { type: 'info', title: 'Updates', message: 'Updates are only available in the installed app.' });
    return;
  }
  autoUpdater.checkForUpdates().catch((err) => {
    if (manual) dialog.showMessageBox(mainWindow, { type: 'error', title: 'Update check failed', message: err.message });
    console.error('Update check failed:', err);
  });
}

autoUpdater.on('update-available', (info) => {
  console.log('Update available:', info.version);
  dialog.showMessageBox(mainWindow, {
    type: 'question',
    title: 'Update Available',
    message: `Version ${info.version} is available. Download it now?`,
    detail: 'The download runs in the background. You will be asked again before installing.',
    buttons: ['Download', 'Not Now'],
    defaultId: 0,
    cancelId: 1,
  }).then((result) => {
    if (result.response === 0) {
      autoUpdater.downloadUpdate().catch((err) => console.error('Download failed:', err));
    }
  }).catch(() => {});
});

autoUpdater.on('update-not-available', () => {
  console.log('No update available (current version up to date).');
});

autoUpdater.on('download-progress', (progress) => {
  if (mainWindow) {
    mainWindow.setTitle(`Downloading update ${Math.round(progress.percent)}% - OCP`);
  }
});

autoUpdater.on('update-downloaded', (info) => {
  if (mainWindow) mainWindow.setTitle('OCP');
  dialog.showMessageBox(mainWindow, {
    type: 'question',
    title: 'Update Ready',
    message: `Version ${info.version} has been downloaded. Install and restart now?`,
    buttons: ['Install & Restart', 'Later'],
    defaultId: 0,
    cancelId: 1,
  }).then(async (result) => {
    if (result.response === 0) {
      // Stop children first so the Windows installer can replace their binaries.
      await stopBackend();
      autoUpdater.quitAndInstall(false, true);
    }
  }).catch(() => {});
});

autoUpdater.on('error', (err) => {
  console.error('Auto-update error:', err);
  if (mainWindow) mainWindow.setTitle('OCP');
});

// ── IPC bridge (renderer -> main) ──

// Persist a backend-mode change, restart the embedded bot against it, and
// refresh the window/menu. Shared by the Settings card IPC and the menu.
async function applyDesktopConfig(patch) {
  return withBackendLock(async () => {
    const prev = { ...getDesktopConfig() };
    const next = setDesktopConfig(patch);
    try {
      await stopBackend();
      stopping = false;
      // Windows needs longer to release port 8090 after process exit.
      await new Promise((r) => setTimeout(r, 5000));
      await startBackend();
    } catch (err) {
      // Revert so the persisted mode matches the running backend, then try
      // to bring the previous mode back up instead of leaving the app dead.
      try { setDesktopConfig(prev); } catch {}
      stopping = false;
      try { await startBackend(); } catch (e2) { console.error('Revert restart failed:', e2 && e2.message); }
      throw err;
    }
    // Rebuild the native menu so the Backend menu reflects the new mode (#5).
    registerNativeMenu();
    // The origin filter and key depend on the new mode.
    installAdminKeyInjection();
    mainWindow?.reload();
    return next;
  });
}

// Serialize backend lifecycle operations (backup, restore, mode switch) so
// two IPC calls can never run startBackend() concurrently.
let backendOpChain = Promise.resolve();
function withBackendLock(fn) {
  const run = backendOpChain.then(fn, fn);
  backendOpChain = run.then(() => {}, () => {});
  return run;
}

// Only the app's own top-level window may drive privileged IPC. Anything
// else (sandboxed print window, injected iframe, popup, devtools) is denied.
function trustedSender(event) {
  return Boolean(
    mainWindow &&
    !mainWindow.isDestroyed() &&
    event.sender === mainWindow.webContents &&
    event.senderFrame === mainWindow.webContents.mainFrame
  );
}

// ipcMain.handle with a sender check; `denied` is returned to untrusted callers.
function handleTrusted(channel, fn, denied = undefined) {
  ipcMain.handle(channel, (event, ...args) => (trustedSender(event) ? fn(event, ...args) : denied));
}

function registerIPC() {
  ipcMain.on('app-quit', (event) => { if (trustedSender(event)) app.quit(); });
  ipcMain.on('app-minimize', () => BrowserWindow.getFocusedWindow()?.minimize());
  ipcMain.on('app-maximize', () => {
    const w = BrowserWindow.getFocusedWindow();
    if (w) { if (w.isMaximized()) w.unmaximize(); else w.maximize(); }
  });
  ipcMain.on('toggle-fullscreen', () => {
    const w = BrowserWindow.getFocusedWindow();
    if (w) w.setFullScreen(!w.isFullScreen());
  });
  ipcMain.on('navigate', (_e, route) => {
    // Reject protocol-relative URLs (//evil.com) - only in-app paths.
    if (typeof route === 'string' && route.startsWith('/') && !route.startsWith('//')) {
      mainWindow?.webContents.send('navigate-to', route);
    }
  });
  ipcMain.on('set-window-title', (_e, title) => {
    if (mainWindow && typeof title === 'string') mainWindow.setTitle(title || 'OCP');
  });
  ipcMain.on('open-external', (event, url) => {
    if (!trustedSender(event)) return;
    // Allowlist schemes to prevent arbitrary OS URL launching.
    const fail = (e) => console.error('openExternal failed:', e && e.message);
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url).catch(fail);
    else if (typeof url === 'string' && /^tel:/i.test(url)) shell.openExternal(url).catch(fail);
    else if (typeof url === 'string' && /^mailto:/i.test(url)) shell.openExternal(url).catch(fail);
  });
  handleTrusted('get-desktop-config', () => {
    // Never hand the hosted admin key to renderer JS: it is injected into
    // outgoing requests by the main process instead.
    const cfg = getDesktopConfig();
    return { mode: cfg.mode, hostedApiUrl: cfg.hostedApiUrl, hostedAdminKeySet: Boolean(cfg.hostedAdminKey) };
  }, null);
  handleTrusted('set-desktop-config', async (_e, patch) => {
    try {
      return await applyDesktopConfig(patch);
    } catch (err) {
      dialog.showErrorBox('Switch failed', err.message);
      return getDesktopConfig();
    }
  }, null);
  handleTrusted('print-receipt', async (_e, html, options = {}) => {
    if (typeof html !== 'string' || html.length > 5_000_000) return { ok: false, error: 'invalid receipt html' };
    if (!mainWindow) return { ok: false, error: 'no window' };
    const win = new BrowserWindow({
      show: false,
      parent: mainWindow,
      webPreferences: {
        offscreen: true,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        // No preload bridge in the print window.
        // Static receipt HTML only - script never needs to run.
        javascript: false,
        // Own session: the admin-key injection only exists on defaultSession,
        // so receipt content can never reach the admin API with credentials.
        partition: 'print-receipt',
        webSecurity: true,
      },
    });
    // Print window must not navigate away, open windows, or load remote content.
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, url) => {
      if (!url.startsWith('data:')) event.preventDefault();
    });
    try {
      // `loadURL` already resolves after the page has loaded; awaiting a
      // second `did-finish-load` would hang forever. Register any listener
      // BEFORE loading. `print()` is callback-based — wrap it in a promise.
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html || ''));
      await new Promise((resolve, reject) => {
        // A hung driver must not leak the hidden window forever.
        const timer = setTimeout(() => reject(new Error('print timed out')), 30000);
        win.webContents.print(
          // Silent printing is opt-in only: a renderer must ask for it.
          { silent: options.silent === true, printBackground: true, deviceName: typeof options.deviceName === 'string' && options.deviceName.length <= 200 ? options.deviceName : undefined },
          (success, failureReason) => { clearTimeout(timer); if (success) resolve(); else reject(new Error(failureReason || 'print failed')); }
        );
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    } finally {
      win.destroy();
    }
  }, { ok: false, error: 'denied' });
  handleTrusted('backup-data', async () => withBackendLock(async () => {
    const { filePath } = await dialog.showSaveDialog(mainWindow, {
      title: 'Backup OCP data',
      defaultPath: 'ocp-backup.db',
      filters: [{ name: 'SQLite database', extensions: ['db'] }],
    });
    if (!filePath) return { ok: false, cancelled: true };
    const dataDir = getDataDir();
    const dbFile = path.join(dataDir, 'ocp.db');
    const outDir = path.dirname(filePath);
    const tmpBase = path.join(outDir, '.ocp-backup-tmp-' + process.pid + '-' + Date.now());
    const tmpDb = tmpBase + '.db';
    // Stop the bot during copy for a consistent, non-torn snapshot.
    const wasRunning = Boolean(botProcess);
    let stopped = false;
    try {
      if (wasRunning) { await stopBot(); stopped = true; await new Promise((r) => setTimeout(r, 400)); }

      // Consistent single-file snapshot if the bot can checkpoint; else copy
      // db + wal + shm together. Copy into a temp file first, then rename
      // atomically into place.
      if (fs.existsSync(dbFile)) fs.copyFileSync(dbFile, tmpDb);
      for (const suffix of ['-wal', '-shm']) {
        const src = dbFile + suffix;
        if (fs.existsSync(src)) fs.copyFileSync(src, tmpDb + suffix);
      }
      // Verify the temp copy is non-empty.
      const stat = fs.statSync(tmpDb);
      if (!stat.size) throw new Error('backup copy is empty');
      fs.renameSync(tmpDb, filePath);
      for (const suffix of ['-wal', '-shm']) {
        const tmpSide = tmpDb + suffix;
        if (fs.existsSync(tmpSide)) fs.renameSync(tmpSide, filePath + suffix);
      }
      // Include per-install secrets so a restored backup can decrypt/reuse them.
      const secretsSrc = path.join(dataDir, 'secrets.json');
      if (fs.existsSync(secretsSrc)) fs.copyFileSync(secretsSrc, filePath + '.secrets.json');
      // Uploaded images live outside the DB; keep them with the backup.
      const uploadsSrc = path.join(dataDir, 'uploads');
      let uploadsPath;
      if (fs.existsSync(uploadsSrc)) {
        uploadsPath = filePath + '.uploads';
        fs.rmSync(uploadsPath, { recursive: true, force: true });
        fs.cpSync(uploadsSrc, uploadsPath, { recursive: true });
      }
      return { ok: true, path: filePath, uploadsPath };
    } catch (err) {
      for (const p of [tmpDb, tmpDb + '-wal', tmpDb + '-shm']) { try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {} }
      return { ok: false, error: err.message };
    } finally {
      if (stopped) {
        stopping = false;
        // Never restart the backend while the app is quitting.
        if (!isQuitting) {
          try { await startBackend(); } catch (e) {
            console.error('Backup restart failed:', e && e.message);
            dialog.showErrorBox('Backend did not restart', `The backup finished, but the OCP backend failed to restart: ${e && e.message}. Restart the app.`);
          }
        }
      }
    }
  }), { ok: false, error: 'denied' });
  handleTrusted('restore-data', async () => withBackendLock(async () => {
    const dataDir = getDataDir();
    const dbFile = path.join(dataDir, 'ocp.db');
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: 'Restore OCP data',
      filters: [{ name: 'SQLite database', extensions: ['db'] }],
      properties: ['openFile'],
    });
    if (picked.canceled || !picked.filePaths[0]) return { ok: false, cancelled: true };
    const src = picked.filePaths[0];
    if (!fs.existsSync(src)) return { ok: false, error: 'Backup file not found' };

    const hasUploads = fs.existsSync(src + '.uploads');
    const hasSecrets = fs.existsSync(src + '.secrets.json');
    const confirm = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      title: 'Restore backup',
      message: 'Replace the current OCP data with this backup?',
      detail: `Backup: ${src}\n\nCurrent data is replaced (a safety copy is kept as ocp.db.pre-restore).` +
        (hasSecrets ? '\nThe backup contains secrets.json and it will be restored.' : '') +
        (hasUploads ? '\nUploaded images will be restored too.' : ''),
      buttons: ['Restore', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    });
    if (confirm !== 0) return { ok: false, cancelled: true };

    const wasRunning = Boolean(botProcess);
    // Evolution keeps the old GLOBAL_API_KEY in memory; after restoring
    // secrets.json it must be restarted or WhatsApp/API calls 401.
    const wasEvolution = Boolean(evolutionProcess);
    let stopped = false;
    try {
      if (wasRunning) { await stopBot(); stopped = true; }
      // Keep the current data as a safety copy before overwriting.
      if (fs.existsSync(dbFile)) fs.copyFileSync(dbFile, dbFile + '.pre-restore');
      // Copy to a temp name and rename into place so a crash mid-copy cannot
      // leave a corrupt DB.
      fs.copyFileSync(src, dbFile + '.restore-tmp');
      for (const suffix of ['-wal', '-shm']) {
        try { if (fs.existsSync(dbFile + suffix)) fs.unlinkSync(dbFile + suffix); } catch {}
      }
      fs.renameSync(dbFile + '.restore-tmp', dbFile);
      for (const suffix of ['-wal', '-shm']) {
        const side = src + suffix;
        if (fs.existsSync(side)) fs.copyFileSync(side, dbFile + suffix);
      }
      if (hasSecrets) {
        fs.copyFileSync(src + '.secrets.json', path.join(dataDir, 'secrets.json'));
        installSecrets = null; // reload from disk on next use
      }
      if (hasUploads) {
        const dest = path.join(dataDir, 'uploads');
        fs.rmSync(dest, { recursive: true, force: true });
        fs.cpSync(src + '.uploads', dest, { recursive: true });
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    } finally {
      if (stopped) {
        stopping = false;
        if (!isQuitting) {
          try {
            await startBackend(); mainWindow?.reload();
            if (wasEvolution) { await stopEvolution(); await startEvolution(); }
          } catch (e) {
            dialog.showErrorBox('Backend did not restart', `The restore finished, but the OCP backend failed to restart: ${e && e.message}. Restart the app.`);
          }
        }
      }
    }
  }), { ok: false, error: 'denied' });
}

function registerNativeMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'Orders',
      submenu: [
        { label: 'Order Board', accelerator: 'CmdOrCtrl+1', click: () => mainWindow?.webContents.send('navigate-to', '/admin') },
        { label: 'POS Terminal', accelerator: 'CmdOrCtrl+2', click: () => mainWindow?.webContents.send('navigate-to', '/pos') },
        { label: 'Chats', accelerator: 'CmdOrCtrl+3', click: () => mainWindow?.webContents.send('navigate-to', '/admin/chats') },
        { label: 'Menu', accelerator: 'CmdOrCtrl+4', click: () => mainWindow?.webContents.send('navigate-to', '/admin/catalog') },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Toggle Fullscreen', accelerator: 'F11', click: () => {
          const w = BrowserWindow.getFocusedWindow(); if (w) w.setFullScreen(!w.isFullScreen());
        } },
        { role: 'reload' },
        ...(isDev ? [{ role: 'toggleDevTools' }] : []),
      ],
    },
    {
      label: 'Backend',
      submenu: [
        {
          label: getDesktopConfig().mode === 'cloud' ? '✓ Connected to hosted account' : '✓ Local (this machine)',
          enabled: false,
        },
        { type: 'separator' },
        { label: 'Switch to Local (self-contained)', click: async () => {
          if (getDesktopConfig().mode === 'local') return;
          const { response } = await dialog.showMessageBox(mainWindow, {
            type: 'question',
            title: 'Switch to local backend',
            message: 'Stop using the hosted account and run fully on this machine?',
            detail: 'The local backend will restart in local mode.',
            buttons: ['Switch', 'Cancel'],
            defaultId: 1,
            cancelId: 1,
          });
          if (response !== 0) return;
          try { await applyDesktopConfig({ mode: 'local' }); }
          catch (err) { dialog.showErrorBox('Switch failed', err.message); }
        } },
        { label: 'Connect to Hosted Account…', click: () => {
          // Electron has no native text-input dialog; collect credentials in
          // the renderer Settings page (desktop-only Backend Mode card).
          mainWindow?.webContents.send('navigate-to', '/admin/settings');
          dialog.showMessageBox(mainWindow, {
            type: 'info', title: 'Connect to hosted account',
            message: 'Open Settings → Backend Mode to enter your hosted URL and admin key.',
            buttons: ['OK'],
          });
        } },
      ],
    },
    {
      label: 'Help',
      submenu: [
        { label: 'Check for Updates', click: () => checkForUpdates(true) },
        { label: 'Open Logs Folder', click: () => { shell.openPath(path.join(app.getPath('userData'), 'logs')).then((msg) => { if (msg) console.error('openPath failed:', msg); }); } },
        { label: 'About OCP', click: () => dialog.showMessageBox(mainWindow, {
          type: 'info', title: 'About OCP',
          message: `OCP — Your Restaurant. Your Platform. No Commission. (v${app.getVersion()})`,
          detail: getDesktopConfig().mode === 'cloud'
            ? `Connected to ${getDesktopConfig().hostedApiUrl}`
            : 'Self-hosted ordering platform. All data stays on this machine.',
        }) },
      ],
    },
    { role: 'quit' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ── App lifecycle ──

// Single instance lock: prevent two embedded bots fighting over port 8090.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Another instance owns the lock: quit immediately and DO NOT start a
  // second backend or window.
  app.quit();
} else {
  app.on('second-instance', () => {
    // After close-to-tray the window is hidden, so focus() alone would do
    // nothing visible.
    if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); }
  });

  // All startup runs ONLY in the lock-holding instance.
  app.whenReady().then(async () => {
    try {
      setupLogging();
      // The app needs no camera/mic/geolocation/etc: deny by default.
      session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      registerIPC();
      registerNativeMenu();
      installAdminKeyInjection();
      // Evolution GO (WhatsApp) is optional — only start when explicitly enabled.
      if (process.env.OCP_ENABLE_WHATSAPP === '1') {
        await startEvolution();
      }
      await startBackend();
      createWindow();
      createTray();
      // Check for updates on startup (asks user permission before downloading).
      checkForUpdates();
      // Re-check periodically so long-running tills still see updates.
      if (app.isPackaged) setInterval(() => checkForUpdates(), 6 * 60 * 60 * 1000);
    } catch (err) {
      dialog.showErrorBox('Startup Error', `Failed to start: ${err.message}`);
      app.quit();
    }
  });
}

app.on('before-quit', () => { isQuitting = true; });
app.on('window-all-closed', () => {
  // `will-quit` stops the backend after any renderer beforeunload guard;
  // quitting here is enough and avoids a double stop.
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  const wins = BrowserWindow.getAllWindows();
  if (wins.length === 0) createWindow();
  // The window is hidden (not destroyed) after close: re-show it.
  else if (mainWindow) { mainWindow.show(); mainWindow.focus(); }
});
// Only stop the backend once quitting is actually happening, NOT in
// before-quit: a renderer `beforeunload` can cancel the quit, which would
// otherwise leave the app running against a dead backend.
// Async quit: stop children, then re-quit. `will-quit` is cancellable, so
// preventDefault once, await stopBackend(), then app.quit() (guard re-entry).
let quitFinal = false;
let quitStopping = false;
app.on('will-quit', (event) => {
  if (quitFinal) return;
  event.preventDefault();
  // A second quit request while stopBackend is still running must not fall
  // through and exit with the bot still alive.
  if (quitStopping) return;
  quitStopping = true;
  (async () => { try { await stopBackend(); } finally { quitFinal = true; app.quit(); } })();
});

process.on('unhandledRejection', (reason) => {
  // Log only: most rejections come from dropped fire-and-forget promises,
  // and under Node's default they would crash (or hit uncaughtException and
  // quit the app). A rejection is not a reason to kill a running till.
  console.error('Unhandled rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  dialog.showErrorBox('Error', err.message);
  // The process state is undefined after an uncaught exception; exit rather
  // than keep running (will-quit still stops the child processes).
  app.quit();
  // If quit is prevented (e.g. renderer beforeunload), force exit shortly after.
  setTimeout(() => app.exit(1), 5000);
});
