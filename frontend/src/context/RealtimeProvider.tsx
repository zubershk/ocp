import { useEffect, useRef, useState, useCallback } from 'react';
import { getAdminKey, apiBaseUrl, tenantHeaders } from '../services/api';
import { RealtimeContext, type RealtimeEvent } from './RealtimeContext';

const STREAM_URL = '/admin/events/stream';

export function RealtimeProvider({ children }: { children: React.ReactNode }) {
  const [live, setLive] = useState(false);
  const [lastEvent, setLastEvent] = useState<RealtimeEvent | null>(null);
  const [lastSeq, setLastSeq] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const retryRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Latest connect through a ref: the retry timer must not capture `connect`
  // while it is still being initialized.
  const connectRef = useRef<() => void>(() => {});
  // Event listeners: consumers get events directly instead of reacting to
  // lastEvent from an effect.
  const listenersRef = useRef<Set<(ev: RealtimeEvent) => void>>(new Set());
  const subscribe = useCallback((cb: (ev: RealtimeEvent) => void) => {
    listenersRef.current.add(cb);
    return () => { listenersRef.current.delete(cb); };
  }, []);

  const connect = useCallback(() => {
    const key = getAdminKey();
    // No key: stay disconnected. `live` is only ever true while a stream is
    // open, and the key-changed/storage handlers below clear it when the key
    // goes away, so there is nothing to set synchronously here.
    if (!key) return;
    abortRef.current?.abort();
    if (timerRef.current) clearTimeout(timerRef.current);
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    (async () => {
      try {
        const res = await fetch(`${apiBaseUrl}${STREAM_URL}`, {
          headers: { Accept: 'text/event-stream', 'X-Admin-Key': key, ...tenantHeaders() },
          signal: ctrl.signal,
        });
        if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
        setLive(true);
        retryRef.current = 0;
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            for (const line of chunk.split('\n')) {
              const t = line.trim();
              if (!t.startsWith('data:')) continue;
              try {
                const ev = JSON.parse(t.slice(5).trim()) as RealtimeEvent;
                if (ev.type === 'ping' || ev.type === 'hello') continue;
                setLastEvent(ev);
                setLastSeq((n) => n + 1);
                for (const listener of Array.from(listenersRef.current)) listener(ev);
              } catch {}
            }
          }
        }
      } catch (e) {
        if ((e as Error).name === 'AbortError') return;
      }
      if (ctrl.signal.aborted) return;
      setLive(false);
      const backoff = Math.min(30000, 2000 * 2 ** retryRef.current);
      retryRef.current += 1;
      timerRef.current = setTimeout(() => connectRef.current(), backoff);
    })();
  }, []);

  useEffect(() => { connectRef.current = connect; }, [connect]);

  useEffect(() => {
    // (re)connect when an admin key appears (login happens in-page)
    connect();
    const onStorage = (e: StorageEvent) => {
      if (e.key !== 'ocp_admin_key') return;
      if (!getAdminKey()) setLive(false);
      connect();
    };
    // `storage` doesn't fire in the window that wrote it; setAdminKey emits
    // this custom event. On key change/clear, abort the old stream + reconnect.
    const onKeyChanged = () => {
      abortRef.current?.abort();
      if (timerRef.current) clearTimeout(timerRef.current);
      if (!getAdminKey()) setLive(false);
      connect();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('ocp-admin-key-changed', onKeyChanged);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('ocp-admin-key-changed', onKeyChanged);
      abortRef.current?.abort();
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [connect]);

  return (
    <RealtimeContext.Provider value={{ live, lastEvent, lastSeq, reconnect: connect, subscribe }}>
      {children}
    </RealtimeContext.Provider>
  );
}
