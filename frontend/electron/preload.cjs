const { contextBridge, ipcRenderer } = require('electron');

// Scoped Electron bridge for the desktop app. Only these explicit channels
// are exposed — arbitrary IPC is never forwarded to the renderer.
contextBridge.exposeInMainWorld('electron', {
  isDesktop: true,
  platform: process.platform,
  quit: () => ipcRenderer.send('app-quit'),
  minimize: () => ipcRenderer.send('app-minimize'),
  maximize: () => ipcRenderer.send('app-maximize'),
  toggleFullscreen: () => ipcRenderer.send('toggle-fullscreen'),
  openExternal: (url) => ipcRenderer.send('open-external', url),
  navigate: (route) => ipcRenderer.send('navigate', route),
  setWindowTitle: (title) => ipcRenderer.send('set-window-title', title),
  onNavigate: (callback) => {
    const handler = (_e, route) => callback(route);
    ipcRenderer.on('navigate-to', handler);
    return () => ipcRenderer.removeListener('navigate-to', handler);
  },
  getDesktopConfig: () => ipcRenderer.invoke('get-desktop-config'),
  setDesktopConfig: (patch) => ipcRenderer.invoke('set-desktop-config', patch),
  printReceipt: (html, options) => ipcRenderer.invoke('print-receipt', html, options),
  backupData: () => ipcRenderer.invoke('backup-data'),
  restoreData: () => ipcRenderer.invoke('restore-data'),
  // WhatsApp management (in-app, no external browser)
  whatsapp: {
    getStatus: () => ipcRenderer.invoke('whatsapp:getStatus'),
    getQr: () => ipcRenderer.invoke('whatsapp:getQr'),
    pair: (phoneNumber) => ipcRenderer.invoke('whatsapp:pair', phoneNumber),
    connect: () => ipcRenderer.invoke('whatsapp:connect'),
    disconnect: () => ipcRenderer.invoke('whatsapp:disconnect'),
    reconnect: () => ipcRenderer.invoke('whatsapp:reconnect'),
    logout: () => ipcRenderer.invoke('whatsapp:logout'),
    forceReconnect: () => ipcRenderer.invoke('whatsapp:forceReconnect'),
    deleteInstance: () => ipcRenderer.invoke('whatsapp:deleteInstance'),
    restartGateway: () => ipcRenderer.invoke('whatsapp:restartGateway'),
    onStatusChanged: (callback) => {
      const handler = (_e, status) => callback(status);
      ipcRenderer.on('whatsapp:status-changed', handler);
      return () => ipcRenderer.removeListener('whatsapp:status-changed', handler);
    },
  },
});
