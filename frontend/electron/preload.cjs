const { contextBridge, ipcRenderer } = require('electron');

// Expose minimal Electron APIs to the renderer process
contextBridge.exposeInMainWorld('electron', {
  isDesktop: true,
  platform: process.platform,
  quit: () => ipcRenderer.send('app-quit'),
  minimize: () => ipcRenderer.send('app-minimize'),
  maximize: () => ipcRenderer.send('app-maximize'),
  openExternal: (url) => ipcRenderer.send('open-external', url),
});
