import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './design-tokens.css'
import App from './App.tsx'
import { isDesktopApp } from './lib/desktop';

// Register service worker for PWA — only in production web builds, never in dev
// (breaks Vite HMR) and never in the desktop app (the native updater manages
// cache invalidation; a cache-first SW serves stale HTML after an update).
const isDesktop = isDesktopApp();
if ('serviceWorker' in navigator && import.meta.env.PROD && !isDesktop) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

// In Electron, tel: links do nothing by default — forward them through the
// scoped IPC bridge so the OS dialer/handler is invoked.
const electronBridge = (window as unknown as { electron?: { isDesktop?: boolean; openExternal?: (url: string) => void } }).electron;
if (electronBridge?.isDesktop) {
  document.addEventListener('click', (e) => {
    const anchor = (e.target as HTMLElement)?.closest('a');
    const href = anchor?.getAttribute('href');
    if (href && /^(tel:|mailto:)/i.test(href)) {
      // Only intercept when the bridge can actually handle it.
      if (typeof electronBridge.openExternal !== 'function') return;
      e.preventDefault();
      electronBridge.openExternal(href);
    }
  }, true);
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
