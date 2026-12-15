import { Suspense, lazy, useEffect, useState } from 'react';
import { useDesktopAutoAuth } from '../../hooks/useDesktopAutoAuth';
import { adminFetch } from '../../services/api';

// Lazy: web builds never fetch or execute the wizard module.
const DesktopOnboarding = lazy(() => import('./DesktopOnboarding'));

const FLAG = 'ocp_desktop_onboarding_complete';

type GateState = 'checking' | 'onboarding' | 'done';

/**
 * Desktop-only first-run gate. Returns null on web builds and while the app
 * is already set up. Renders the full-screen wizard otherwise.
 */
export default function DesktopOnboardingGate() {
  const { ready } = useDesktopAutoAuth();
  const [state, setState] = useState<GateState>('checking');

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;

    // Fast path: local flag means setup already finished on this install.
    if (localStorage.getItem(FLAG) === 'true') {
      setState('done');
      return;
    }

    // Authoritative: server-side onboarding state.
    adminFetch<{ is_complete: boolean }>('/admin/onboarding')
      .then((d) => {
        if (cancelled) return;
        if (d.is_complete) {
          localStorage.setItem(FLAG, 'true');
          setState('done');
        } else {
          setState('onboarding');
        }
      })
      .catch(() => {
        if (cancelled) return;
        // Fallback: seeded config has empty phone on a fresh install.
        adminFetch<{ phone?: string }>('/admin/config')
          .then((c) => {
            if (!cancelled) setState(!c.phone?.trim() ? 'onboarding' : 'done');
          })
          .catch(() => {
            // Never block the app because the gate itself failed.
            if (!cancelled) setState('done');
          });
      });

    return () => {
      cancelled = true;
    };
  }, [ready]);

  if (state !== 'onboarding') return null;

  return (
    <Suspense fallback={<div className="fixed inset-0 z-[100] bg-white" />}>
      <DesktopOnboarding
        onComplete={() => {
          localStorage.setItem(FLAG, 'true');
          setState('done');
        }}
      />
    </Suspense>
  );
}
