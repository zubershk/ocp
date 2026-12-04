import { useEffect, useState } from 'react';
import { KeyRound } from 'lucide-react';
import Button from '../ui/Button';
import Input from '../ui/Input';
import { setAdminKey } from '../../services/api';

/** Mirrors the Admin page gate: POS needs an admin key for X-Admin-Key auth. */
export default function PosAuthGate({ onAuthed }: { onAuthed: () => void }) {
  const [keyInput, setKeyInput] = useState('');

  // On desktop, restore the per-install key automatically (e.g. after
  // `onLock`/`logout` cleared localStorage) so users aren't locked out.
  useEffect(() => {
    const el = (window as unknown as { electron?: { isDesktop?: boolean; getAdminKey?: () => Promise<string> } }).electron;
    if (!el?.isDesktop || !el.getAdminKey) return;
    let cancelled = false;
    el.getAdminKey().then((key) => {
      if (cancelled || !key) return;
      try { setAdminKey(key); } catch {}
      onAuthed();
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [onAuthed]);

  return (
    <div className="min-h-screen bg-stone-100 flex items-center justify-center p-4">
      <div className="bg-white rounded-3xl shadow-xl w-full max-w-sm p-6 text-center">
        <div className="w-12 h-12 mx-auto rounded-2xl bg-zinc-900 grid place-items-center">
          <KeyRound size={20} className="text-white" />
        </div>
        <h1 className="font-bold text-lg mt-4">POS terminal</h1>
        <p className="text-sm text-zinc-500 mt-1">On desktop this unlocks automatically; otherwise enter a staff admin key.</p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (keyInput.trim()) {
              try { setAdminKey(keyInput.trim()); } catch {}
              onAuthed();
            }
          }}
          className="mt-6 text-left space-y-3"
        >
          <Input
            label="Admin key"
            type="password"
            value={keyInput}
            onChange={(e) => setKeyInput(e.target.value)}
            placeholder="paste staff key"
            autoComplete="off"
          />
          <Button type="submit" className="w-full" disabled={!keyInput.trim()}>
            Open register
          </Button>
        </form>
      </div>
    </div>
  );
}
