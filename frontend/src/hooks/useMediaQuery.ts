import { useSyncExternalStore } from 'react';

// Subscribes directly to the media query instead of mirroring it into state
// from an effect (which caused the set-state-in-effect warning and a flash of
// the wrong value on first render).
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const media = window.matchMedia(query);
      media.addEventListener('change', onChange);
      return () => media.removeEventListener('change', onChange);
    },
    () => window.matchMedia(query).matches,
    () => false, // no window (SSR/tests)
  );
}
