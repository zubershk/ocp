const { app, BrowserWindow, shell, dialog, Tray, Menu, ipcMain } = require('electron');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const { autoUpdater } = require('electron-updater');

let mainWindow = null;
let botProcess = null;
let evolutionProcess = null;
let tray = null;
const BOT_PORT = 8090;
const EVOLUTION_PORT = 8080;
const isDev = !app.isPackaged;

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
    if (!fs.existsSync(evoPath)) {
      console.warn('Evolution GO binary not found — WhatsApp gateway disabled.');
      resolve();
      return;
    }

    const dataDir = path.join(getDataDir(), 'evolution');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

    evolutionProcess = spawn(evoPath, [], {
      env: {
        ...process.env,
        SERVER_PORT: String(EVOLUTION_PORT),
        DATABASE_URL: `file:${dataDir}/evolution.db`,
        GLOBAL_API_KEY: 'desktop-key',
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

    setTimeout(resolve, 2000);
  });
}

// ── Per-install secrets (never ship a shared key in a released binary) ──
let installSecrets = null;
function getSecrets() {
  if (installSecrets) return installSecrets;
  const file = path.join(getDataDir(), 'secrets.json');
  try {
    if (fs.existsSync(file)) {
      installSecrets = JSON.parse(fs.readFileSync(file, 'utf8'));
      return installSecrets;
    }
  } catch (e) { console.error('Failed to read secrets:', e); }
  installSecrets = {
    adminKey: crypto.randomBytes(32).toString('hex'),
    otpPepper: crypto.randomBytes(32).toString('hex'),
    webhookSecret: crypto.randomBytes(24).toString('hex'),
    evolutionKey: crypto.randomBytes(24).toString('hex'),
  };
  try {
    fs.mkdirSync(getDataDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(installSecrets), { mode: 0o600 });
  } catch (e) { console.error('Failed to persist secrets:', e); }
  return installSecrets;
}

// ── Backend lifecycle (embedded SQLite — no external DB needed) ──

function startBackend() {
  return new Promise((resolve, reject) => {
    const botPath = getBotPath();
    const dataDir = getDataDir();
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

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
      EVOLUTION_INSTANCE_TOKEN: crypto.randomBytes(16).toString('hex'),
      RATE_LIMIT_BACKEND: 'local',
      BROADCAST_ASYNC: '0',
      OCP_DESKTOP_FRONTEND_DIR: app.isPackaged
        ? path.join(process.resourcesPath, 'frontend-dist')
        : path.join(__dirname, '..', 'dist'),
    };

    const botDir = path.join(__dirname, '..', '..', 'bot');
    botProcess = spawn(botPath, [], { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: botDir });

    botProcess.stdout.on('data', (data) => console.log(`[bot] ${data.toString().trim()}`));
    botProcess.stderr.on('data', (data) => console.error(`[bot:err] ${data.toString().trim()}`));
    botProcess.on('error', (err) => {
      console.error('Failed to start bot:', err);
      reject(err);
    });
    botProcess.on('exit', (code) => {
      console.log(`Bot exited with code ${code}`);
      botProcess = null;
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
        });
      }
    });

    const maxAttempts = 60;
    let attempts = 0;
    let finished = false;
    const finish = (fn, arg) => { if (!finished) { finished = true; clearInterval(check); fn(arg); } };
    const check = setInterval(() => {
      attempts++;
      http.get(`http://127.0.0.1:${BOT_PORT}/health`, (res) => {
        res.resume(); // consume response so sockets don't leak
        if (res.statusCode === 200 && botProcess) finish(resolve);
      }).on('error', () => {
        if (attempts >= maxAttempts) finish(reject, new Error('Bot failed to start within 30 seconds'));
      });
    }, 500);
  });
}

let stopping = false;
function stopBackend() {
  stopping = true;
  if (botProcess) {
    botProcess.kill('SIGTERM');
    botProcess = null;
  }
  if (evolutionProcess) {
    evolutionProcess.kill('SIGTERM');
    evolutionProcess = null;
  }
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

  mainWindow.loadURL(`http://localhost:${BOT_PORT}`);

  mainWindow.webContents.openDevTools();

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
    console.error('Failed to load:', validatedURL, errorCode, errorDescription);
    dialog.showErrorBox('Load failed', `Failed to load ${validatedURL}: ${errorDescription}`);
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.webContents.on('crashed', () => {
    dialog.showErrorBox('Renderer crashed', 'The OCP renderer process crashed. Please restart the app.');
    app.quit();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // Only http(s) is forwarded externally; everything else (file:, data:)
    // is denied so renderer content cannot open arbitrary OS URLs.
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'deny' };
  });
  // Prevent in-window navigation to external sites (keep the app shell local).
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const appOrigin = `http://localhost:${BOT_PORT}`;
    if (!url.startsWith(appOrigin)) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });
}

// ── System tray ──

function createTray() {
  const iconPath = path.join(__dirname, 'icon.png');
  if (!fs.existsSync(iconPath)) return;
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
  });
});

autoUpdater.on('update-not-available', (info) => {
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
  }).then((result) => {
    if (result.response === 0) {
      stopBackend();
      autoUpdater.quitAndInstall(false, true);
    }
  });
});

autoUpdater.on('error', (err) => {
  console.error('Auto-update error:', err);
  if (mainWindow) mainWindow.setTitle('OCP');
});

// ── IPC bridge (renderer -> main) ──

function registerIPC() {
  ipcMain.on('app-quit', () => app.quit());
  ipcMain.on('app-minimize', () => BrowserWindow.getFocusedWindow()?.minimize());
  ipcMain.on('app-maximize', () => {
    const w = BrowserWindow.getFocusedWindow();
    if (w) w.isMaximized() ? w.unmaximize() : w.maximize();
  });
  ipcMain.on('toggle-fullscreen', () => {
    const w = BrowserWindow.getFocusedWindow();
    if (w) w.setFullScreen(!w.isFullScreen());
  });
  ipcMain.on('navigate', (_e, route) => {
    if (typeof route === 'string' && route.startsWith('/')) {
      mainWindow?.webContents.send('navigate-to', route);
    }
  });
  ipcMain.on('set-window-title', (_e, title) => {
    if (mainWindow) mainWindow.setTitle(title || 'OCP');
  });
  ipcMain.on('open-external', (_e, url) => {
    // Allowlist schemes to prevent arbitrary OS URL launching.
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url);
    else if (typeof url === 'string' && /^tel:/i.test(url)) shell.openExternal(url);
  });
  ipcMain.handle('get-admin-key', () => getSecrets().adminKey);
  ipcMain.handle('print-receipt', async (_e, html, options = {}) => {
    if (!mainWindow) return { ok: false, error: 'no window' };
    const win = new BrowserWindow({
      show: false,
      parent: mainWindow,
      webPreferences: { offscreen: true, nodeIntegration: false },
    });
    try {
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html || ''));
      await new Promise((r) => win.webContents.once('did-finish-load', r));
      await win.webContents.print({ silent: options.silent !== false, printBackground: true, deviceName: options.deviceName });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    } finally {
      win.destroy();
    }
  });
  ipcMain.handle('backup-data', async () => {
    const { filePath } = await dialog.showSaveDialog(mainWindow, {
      title: 'Backup OCP data',
      defaultPath: 'ocp-backup.db',
      filters: [{ name: 'SQLite database', extensions: ['db'] }],
    });
    if (!filePath) return { ok: false, cancelled: true };
    try {
      // Copy the DB plus WAL/SHM sidecars so no committed data is lost.
      const dbFile = path.join(getDataDir(), 'ocp.db');
      for (const suffix of ['', '-wal', '-shm']) {
        const src = dbFile + suffix;
        if (fs.existsSync(src)) fs.copyFileSync(src, filePath + suffix);
      }
      return { ok: true, path: filePath };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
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
        { role: 'toggleDevTools' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        { label: 'Check for Updates', click: () => checkForUpdates(true) },
        { label: 'About OCP', click: () => dialog.showMessageBox(mainWindow, {
          type: 'info', title: 'About OCP',
          message: `OCP — Your Restaurant. Your Platform. No Commission. (v${app.getVersion()})`,
          detail: 'Self-hosted ordering platform. All data stays on this machine.',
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
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); }
  });
}

app.whenReady().then(async () => {
  try {
    registerIPC();
    registerNativeMenu();
    // Evolution GO (WhatsApp) is optional — only start when explicitly enabled.
    if (process.env.OCP_ENABLE_WHATSAPP === '1') {
      await startEvolution();
    }
    await startBackend();
    createWindow();
    createTray();
    // Check for updates on startup (asks user permission before downloading).
    checkForUpdates();
  } catch (err) {
    dialog.showErrorBox('Startup Error', `Failed to start: ${err.message}`);
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    stopBackend();
    app.quit();
  }
});
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
app.on('before-quit', () => stopBackend());

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  dialog.showErrorBox('Error', err.message);
});
