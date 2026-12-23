// IPC contract parity check: every channel the preload bridge invokes/sends
// must have a handler in the main process, and every main->renderer event the
// preload subscribes to must be sent by main. Run: node scripts/check-electron-ipc.mjs
import { readFileSync } from 'node:fs';

const preload = readFileSync(new URL('../frontend/electron/preload.cjs', import.meta.url), 'utf8');
const main = readFileSync(new URL('../frontend/electron/main.cjs', import.meta.url), 'utf8');

const channels = (src, re) => [...src.matchAll(re)].map((m) => m[1]);
const uniq = (arr) => [...new Set(arr)];

const invoked = uniq(channels(preload, /ipcRenderer\.(?:invoke|send)\(\s*'([^']+)'/g));
const subscribed = uniq(channels(preload, /ipcRenderer\.on\(\s*'([^']+)'/g));
const handled = uniq(channels(main, /(?:ipcMain\.(?:handle|on)|handleTrusted)\(\s*'([^']+)'/g));
const sent = uniq(channels(main, /(?:\.send|webContents\.send)\(\s*'([^']+)'/g));

const missingHandlers = invoked.filter((c) => !handled.includes(c));
const missingSenders = subscribed.filter((c) => !sent.includes(c));

let failed = false;
if (missingHandlers.length) {
  console.error('FAIL preload invokes with no main handler:', missingHandlers.join(', '));
  failed = true;
}
if (missingSenders.length) {
  console.error('FAIL preload subscribes with no main sender:', missingSenders.join(', '));
  failed = true;
}
if (!failed) {
  console.log(
    `IPC parity OK: ${invoked.length} invoked, ${handled.length} handled, ${subscribed.length} subscribed, ${sent.length} sent`,
  );
}
process.exit(failed ? 1 : 0);
