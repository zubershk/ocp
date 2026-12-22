import { DESKTOP_ADMIN_KEY, setAdminKey } from '../services/api';

import { isDesktopApp } from '../lib/desktop';

// Desktop-only: mark the session as authenticated for admin pages.
//
// The real admin key stays in the Electron main process, which injects it
// into outgoing requests; the renderer only stores a placeholder.
//
// Set at module load (idempotent) so the key is in place before the first
// render and the hook needs no state or effect of its own. On web builds this
// is a no-op.
const isDesktop = isDesktopApp();
if (isDesktop) setAdminKey(DESKTOP_ADMIN_KEY);

export function useDesktopAutoAuth(): { ready: boolean; isDesktop: boolean } {
  return { ready: true, isDesktop };
}
