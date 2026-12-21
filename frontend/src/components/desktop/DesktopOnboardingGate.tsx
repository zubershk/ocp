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
 *
 * The server's onboarding state is authoritative; the local flag is only an
 * offline fallback (it can be stale after a restore or a partial save).
 */
export default function DesktopOnboardingGate() {
  const { ready } = useDesktopAutoAuth();
  const [state, setState] = useState<GateState>('checking');
  const [resumeStep, setResumeStep] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;

    adminFetch<{ is_complete: boolean; current_step?: string }>('/admin/onboarding')
      .then((d) => {
        if (cancelled) return;
        if (d.is_complete) {
          try { localStorage.setItem(FLAG, 'true'); } catch {}
          setState('done');
        } else {
          try { localStorage.removeItem(FLAG); } catch {}
          setResumeStep(d.current_step);
          setState('onboarding');
        }
      })
      .catch(() => {
        if (cancelled) return;
        // Backend unreachable: fall back to the last known local state
        // instead of blocking the app.
        setState(localStorage.getItem(FLAG) === 'true' ? 'done' : 'onboarding');
      });

    return () => {
      cancelled = true;
    };
  }, [ready]);

  if (state !== 'onboarding') return null;

  return (
    <Suspense fallback={<div className="fixed inset-0 z-[100] bg-white" />}>
      <DesktopOnboarding
        initialStepId={resumeStep}
        onComplete={() => {
          try { localStorage.setItem(FLAG, 'true'); } catch {}
          setState('done');
        }}
      />
    </Suspense>
  );
}
