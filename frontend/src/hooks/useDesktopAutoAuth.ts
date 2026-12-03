import { useEffect, useState } from 'react';
import { getAdminKey, setAdminKey } from '../services/api';

/**
 * Desktop-only: resolve the per-install admin key from Electron IPC and store
 * it so every admin page works on a fresh install (not just /admin).
 *
 * On web builds this is a no-op — no Electron bridge, so `ready` is true
 * immediately and nothing else happens.
 */
export function useDesktopAutoAuth(): { ready: boolean; isDesktop: boolean } {
  const isDesktop =
    import.meta.env.VITE_DESKTOP === '1' ||
    Boolean((window as unknown as { electron?: { isDesktop?: boolean } }).electron?.isDesktop);
  const [ready, setReady] = useState(!isDesktop);

  useEffect(() => {
    if (!isDesktop) return;
    const el = (window as unknown as {
      electron?: { isDesktop?: boolean; getAdminKey?: () => Promise<string> };
    }).electron;
    if (!el?.getAdminKey) {
      setReady(true);
      return;
    }
    let cancelled = false;
    el.getAdminKey()
      .then((key: string) => {
        if (cancelled) return;
        if (key && key !== getAdminKey()) setAdminKey(key);
        setReady(true);
      })
      .catch(() => {
        if (!cancelled) setReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, [isDesktop]);

  return { ready, isDesktop };
}
