import { useEffect, useState } from 'react';
import { DESKTOP_ADMIN_KEY, setAdminKey } from '../services/api';

/**
 * Desktop-only: mark the session as authenticated for admin pages.
 *
 * The real admin key stays in the Electron main process, which injects it
 * into outgoing requests; the renderer only stores a placeholder.
 *
 * On web builds this is a no-op, so `ready` is true immediately.
 */
export function useDesktopAutoAuth(): { ready: boolean; isDesktop: boolean } {
  const isDesktop =
    import.meta.env.VITE_DESKTOP === '1' ||
    Boolean((window as unknown as { electron?: { isDesktop?: boolean } }).electron?.isDesktop);
  const [ready, setReady] = useState(!isDesktop);

  useEffect(() => {
    if (!isDesktop) return;
    setAdminKey(DESKTOP_ADMIN_KEY);
    setReady(true);
  }, [isDesktop]);

  return { ready, isDesktop };
}
