/**
 * Shared desktop-app detection.
 *
 * Some places checked only the Electron preload bridge and others also the
 * VITE_DESKTOP build flag, which made a flagged build behave differently per
 * page. Always use this helper.
 */
export function isDesktopApp(): boolean {
  if (import.meta.env.VITE_DESKTOP === '1') return true;
  return typeof window !== 'undefined' &&
    Boolean((window as unknown as { electron?: { isDesktop?: boolean } }).electron?.isDesktop);
}
