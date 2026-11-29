const { app, BrowserWindow, shell, dialog, Tray, Menu, ipcMain } = require('electron');
const path = require('path');
const { spawn } = require('child_process');
const http = require('http');
const { autoUpdater } = require('electron-updater');

let mainWindow = null;
let botProcess = null;
let evolutionProcess = null;
let tray = null;
const BOT_PORT = 8090;
const EVOLUTION_PORT = 8080;
const isDev = !app.isPackaged;

// ── Backend lifecycle ──

function getBotPath() {
  // Check resources directory first (works for both dev and packaged)
  const resourcePath = path.join(__dirname, 'resources', 'bot', 'bot-ocp' + (process.platform === 'win32' ? '.exe' : ''));
  const fs = require('fs');
  if (fs.existsSync(resourcePath)) {
    return resourcePath;
  }
  // Fall back to bot directory (dev mode)
  return path.join(__dirname, '..', '..', 'bot', 'bot-ocp' + (process.platform === 'win32' ? '.exe' : ''));
}

function startBackend() {
  return new Promise((resolve, reject) => {
    const botPath = getBotPath();
    const dataDir = path.join(app.getPath('userData'), 'data');
    const fs = require('fs');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

    const env = {
      ...process.env,
      BOT_PORT: String(BOT_PORT),
      GIN_MODE: 'release',
      SINGLE_TENANT_MODE: 'true',
      BOT_DATABASE_URL: `postgresql://ocp:ocp@localhost:5432/ocp?sslmode=disable`,
      CORS_ALLOWED_ORIGINS: `http://localhost:${BOT_PORT}`,
      DESKTOP_MODE: 'true',
      DATA_DIR: dataDir,
      BOT_ADMIN_KEY: 'a7b3c9d1e5f7a2b4c6d8e0f1a3b5c7d9',
      OTP_PEPPER: 'desktop-pepper-change-me-in-production',
      EVOLUTION_WEBHOOK_SECRET: 'desktop-webhook-secret',
      RESTAURANT_WHATSAPP_NUMBER: '',
      EVOLUTION_API_URL: 'http://localhost:8080',
      EVOLUTION_API_KEY: 'desktop-key',
      EVOLUTION_INSTANCE: 'OCP',
      EVOLUTION_INSTANCE_TOKEN: 'desktop-token',
    };

    const botDir = path.join(__dirname, '..', '..', 'bot');
    botProcess = spawn(botPath, [], { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: botDir });

    botProcess.stdout.on('data', (data) => {
      console.log(`[bot] ${data.toString().trim()}`);
    });
    botProcess.stderr.on('data', (data) => {
      console.error(`[bot:err] ${data.toString().trim()}`);
    });
    botProcess.on('error', (err) => {
      console.error('Failed to start bot:', err);
      reject(err);
    });
    botProcess.on('exit', (code) => {
      console.log(`Bot exited with code ${code}`);
      botProcess = null;
    });

    // Wait for health endpoint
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

function getEvolutionPath() {
  // Check resources directory first
  const resourcePath = path.join(__dirname, 'resources', 'evolution-go', 'evolution-go' + (process.platform === 'win32' ? '.exe' : ''));
  const fs = require('fs');
  if (fs.existsSync(resourcePath)) {
    return resourcePath;
  }
  // Fall back to evolution-go directory (dev mode)
  return path.join(__dirname, '..', '..', 'evolution-go', 'evolution-go' + (process.platform === 'win32' ? '.exe' : ''));
}

function startEvolution() {
  return new Promise((resolve) => {
    const evoPath = getEvolutionPath();
    const fs = require('fs');

    // Skip if binary doesn't exist
    if (!fs.existsSync(evoPath)) {
      console.warn('Evolution GO binary not found at:', evoPath);
      console.warn('WhatsApp gateway will not be available. Build it with: cd evolution-go && go build -o evolution-go ./cmd/evolution-go/');
      resolve();
      return;
    }

    const dataDir = path.join(app.getPath('userData'), 'data', 'evolution');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

    evolutionProcess = spawn(evoPath, [], {
      env: {
        ...process.env,
        SERVER_PORT: String(EVOLUTION_PORT),
        DATABASE_URL: `file:${dataDir}/evolution.db`,
        GLOBAL_API_KEY: process.env.EVOLUTION_API_KEY || 'desktop-key',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    evolutionProcess.stdout.on('data', (data) => {
      console.log(`[evolution] ${data.toString().trim()}`);
    });
    evolutionProcess.stderr.on('data', (data) => {
      console.error(`[evolution:err] ${data.toString().trim()}`);
    });
    evolutionProcess.on('error', (err) => {
      console.warn('Evolution GO failed to start:', err.message);
      evolutionProcess = null;
    });
    evolutionProcess.on('exit', (code) => {
      console.log(`Evolution exited with code ${code}`);
      evolutionProcess = null;
    });

    // Wait a bit for evolution to start
    setTimeout(resolve, 3000);
  });
}

// ── Window management ──

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'Orange Cheese Pizza',
    icon: require('fs').existsSync(path.join(__dirname, 'icon.png')) ? path.join(__dirname, 'icon.png') : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    show: false,
  });

  mainWindow.loadURL(`http://localhost:${BOT_PORT}`);

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Open external links in browser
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
  const fs = require('fs');
  if (!fs.existsSync(iconPath)) {
    console.warn('Tray icon not found, skipping tray');
    return;
  }
  tray = new Tray(iconPath);
  const contextMenu = Menu.buildFromTemplate([
    { label: 'Show', click: () => { mainWindow?.show(); mainWindow?.focus(); } },
    { type: 'separator' },
    { label: 'Quit', click: () => { app.quit(); } },
  ]);
  tray.setToolTip('Orange Cheese Pizza');
  tray.setContextMenu(contextMenu);
  tray.on('click', () => { mainWindow?.show(); mainWindow?.focus(); });
}

// ── App lifecycle ──

// ── Auto-updates ──

autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;

autoUpdater.on('update-available', (info) => {
  console.log('Update available:', info.version);
});

autoUpdater.on('update-downloaded', (info) => {
  console.log('Update downloaded:', info.version);
  dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: 'Update Ready',
    message: `Version ${info.version} has been downloaded. Restart to apply?`,
    buttons: ['Restart Now', 'Later'],
  }).then((result) => {
    if (result.response === 0) {
      autoUpdater.quitAndInstall();
    }
  });
});

autoUpdater.on('error', (err) => {
  console.error('Auto-update error:', err);
});

// Check if PostgreSQL is available
function checkPostgres() {
  return new Promise((resolve) => {
    const net = require('net');
    const socket = net.createConnection({ port: 5432, host: 'localhost' }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
    socket.setTimeout(2000, () => { socket.destroy(); resolve(false); });
  });
}

app.whenReady().then(async () => {
  try {
    // Check PostgreSQL
    const pgAvailable = await checkPostgres();
    if (!pgAvailable) {
      const result = dialog.showMessageBoxSync({
        type: 'warning',
        title: 'PostgreSQL Required',
        message: 'PostgreSQL is not running on localhost:5432.',
        detail: 'OCP Desktop requires PostgreSQL 16+ to be installed and running.\n\nDownload from: https://www.postgresql.org/download/\n\nAfter installing, create a database named "ocp" with user "ocp" and password "ocp".',
        buttons: ['Open Download Page', 'Quit'],
      });
      if (result === 0) {
        shell.openExternal('https://www.postgresql.org/download/');
      }
      app.quit();
      return;
    }

    // Start Evolution GO (WhatsApp gateway) - optional, may not be bundled
    try {
      await startEvolution();
    } catch (err) {
      console.warn('Evolution GO not available:', err.message);
    }

    await startBackend();
    createWindow();
    createTray();

    // Check for updates (only in packaged app)
    if (!isDev) {
      autoUpdater.checkForUpdatesAndNotify();
    }
  } catch (err) {
    dialog.showErrorBox('Startup Error', `Failed to start backend: ${err.message}`);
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
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

app.on('before-quit', () => {
  stopBackend();
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  dialog.showErrorBox('Error', err.message);
});
