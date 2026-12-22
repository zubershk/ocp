import { Suspense, lazy, useEffect, useState } from 'react';
import { useDesktopAutoAuth } from '../../hooks/useDesktopAutoAuth';
import { adminFetch } from '../../services/api';

// Lazy: web builds never fetch or execute the wizard module.
const DesktopOnboarding = lazy(() => import('./DesktopOnboarding'));

const FLAG = 'ocp_desktop_onboarding_complete';

type GateState = 'checking' | 'onboarding' | 'done' | 'error';

function readFlag(): boolean {
  try { return localStorage.getItem(FLAG) === 'true'; } catch { return false; }
}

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
  const [attempt, setAttempt] = useState(0);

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
        // Backend unreachable: trust the last known state only for an install
        // already recorded as complete. Otherwise ask for a retry instead of
        // opening an unprefilled wizard that could overwrite settings.
        setState(readFlag() ? 'done' : 'error');
      });

    return () => {
      cancelled = true;
    };
  }, [ready, attempt]);

  if (state === 'error') {
    return (
      <div className="fixed inset-0 z-[100] bg-white flex items-center justify-center p-6">
        <div className="max-w-sm text-center">
          <h2 className="font-bold text-lg text-zinc-900">Can’t reach the OCP backend</h2>
          <p className="text-sm text-zinc-600 mt-2">
            The setup state could not be checked. Retry once the backend is available.
          </p>
          <button
            type="button"
            className="mt-4 px-4 py-2 rounded-xl bg-zinc-900 text-white text-sm"
            onClick={() => { setState('checking'); setAttempt((a) => a + 1); }}
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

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
