import { useEffect, useRef, useState } from 'react';
import { KeyRound } from 'lucide-react';
import Button from '../ui/Button';
import Input from '../ui/Input';
import { adminFetch, setAdminKey, DESKTOP_ADMIN_KEY } from '../../services/api';
import { isDesktopApp } from '../../lib/desktop';
import { useTranslation } from '../../context/i18n/useTranslation';

const LOCK_FLAG = 'ocp_pos_locked';

function isExplicitlyLocked(): boolean {
  try { return sessionStorage.getItem(LOCK_FLAG) === '1'; } catch { return false; }
}

/** Mirrors the Admin page gate: POS needs an admin key for X-Admin-Key auth. */
export default function PosAuthGate({ onAuthed }: { onAuthed: () => void }) {
  const { t } = useTranslation();
  const [keyInput, setKeyInput] = useState('');
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  // Latest callback without re-running the auto-auth effect.
  const onAuthedRef = useRef(onAuthed);
  useEffect(() => { onAuthedRef.current = onAuthed; });

  useEffect(() => {
    // On desktop, unlock automatically - except after an explicit Lock,
    // where the user asked for the key gate.
    if (!isDesktopApp() || isExplicitlyLocked()) return;
    try { setAdminKey(DESKTOP_ADMIN_KEY); } catch {}
    onAuthedRef.current();
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const key = keyInput.trim();
    if (!key || checking) return;
    setChecking(true);
    setError('');
    try { setAdminKey(key); } catch {}
    try {
      // Probe before entering the register so a wrong key is caught here
      // instead of 401ing every call inside POS.
      await adminFetch('/admin/config');
      try { sessionStorage.removeItem(LOCK_FLAG); } catch {}
      onAuthedRef.current();
    } catch {
      setError(t('posPanels.posAuthGate.badKey'));
      setKeyInput('');
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="min-h-screen bg-stone-100 flex items-center justify-center p-4">
      <div className="bg-white rounded-3xl shadow-xl w-full max-w-sm p-6 text-center">
        <div className="w-12 h-12 mx-auto rounded-2xl bg-zinc-900 grid place-items-center">
          <KeyRound size={20} className="text-white" />
        </div>
        <h1 className="font-bold text-lg mt-4">{t('posPanels.posAuthGate.title')}</h1>
        <p className="text-sm text-zinc-500 mt-1">{t('posPanels.posAuthGate.subtitle')}</p>
        <form onSubmit={submit} className="mt-6 text-left space-y-3">
          <Input
            label={t('posPanels.posAuthGate.adminKey')}
            type="password"
            value={keyInput}
            onChange={(e) => setKeyInput(e.target.value)}
            placeholder={t('posPanels.posAuthGate.placeholder')}
            autoComplete="off"
          />
          {error && <p className="text-xs text-red-600">{error}</p>}
          <Button type="submit" className="w-full" disabled={!keyInput.trim() || checking}>
            {checking ? t('posPanels.posAuthGate.checking') : t('posPanels.posAuthGate.openRegister')}
          </Button>
        </form>
      </div>
    </div>
  );
}
