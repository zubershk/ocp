const { app, BrowserWindow, shell, dialog, Tray, Menu } = require('electron');
const path = require('path');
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

function getResourcePath(name) {
  if (isDev) {
    return path.join(__dirname, 'resources', name);
  }
  return path.join(process.resourcesPath, name);
}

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
      BOT_DATABASE_URL: `sqlite://${dbFile}`,
      CORS_ALLOWED_ORIGINS: `http://localhost:${BOT_PORT}`,
      DESKTOP_MODE: 'true',
      DATA_DIR: dataDir,
      BOT_ADMIN_KEY: 'desktop-admin-key-change-me',
      OTP_PEPPER: 'desktop-pepper-change-me',
      EVOLUTION_WEBHOOK_SECRET: 'desktop-webhook-secret',
      RESTAURANT_WHATSAPP_NUMBER: '',
      EVOLUTION_API_URL: `http://localhost:${EVOLUTION_PORT}`,
      EVOLUTION_API_KEY: 'desktop-key',
      EVOLUTION_INSTANCE: 'OCP',
      EVOLUTION_INSTANCE_TOKEN: 'desktop-token',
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
    });

    const maxAttempts = 60;
    let attempts = 0;
    const check = setInterval(() => {
      attempts++;
      http.get(`http://localhost:${BOT_PORT}/health`, (res) => {
        if (res.statusCode === 200) {
          clearInterval(check);
          resolve();
        }
      }).on('error', () => {
        if (attempts >= maxAttempts) {
          clearInterval(check);
          reject(new Error('Bot failed to start within 30 seconds'));
        }
      });
    }, 500);
  });
}

function stopBackend() {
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
    minWidth: 900,
    minHeight: 600,
    title: 'Orange Cheese Pizza',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    show: false,
  });

  mainWindow.loadURL(`http://localhost:${BOT_PORT}`);

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => { mainWindow = null; });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http')) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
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
  tray.setToolTip('Orange Cheese Pizza');
  tray.setContextMenu(contextMenu);
  tray.on('click', () => { mainWindow?.show(); mainWindow?.focus(); });
}

// ── Auto-updates (with user permission) ──

// Never download or install without explicit user consent.
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = false;

let updateDownloaded = false;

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
    mainWindow.setTitle(`Downloading update ${Math.round(progress.percent)}% — Orange Cheese Pizza`);
  }
});

autoUpdater.on('update-downloaded', (info) => {
  updateDownloaded = true;
  if (mainWindow) mainWindow.setTitle('Orange Cheese Pizza — Hot. Cheesy. Made for You.');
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
  if (mainWindow) mainWindow.setTitle('Orange Cheese Pizza — Hot. Cheesy. Made for You.');
});

// ── App lifecycle ──

app.whenReady().then(async () => {
  try {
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
