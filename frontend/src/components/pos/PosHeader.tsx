import { useEffect, useState } from 'react';
import { Lock, PauseCircle, Plus, Wifi, WifiOff, LayoutDashboard } from 'lucide-react';
import OutletSwitcher from './OutletSwitcher';
import Badge from '../ui/Badge';
import { useTranslation } from '../../context/i18n/useTranslation';

interface PosHeaderProps {
  outletId: number | null;
  onOutlet: (id: number | null) => void;
  operator: string;
  role: string;
  heldCount: number;
  onNewSale: () => void;
  onHeld: () => void;
  onLock: () => void;
  online: boolean;
  billNo?: string | null;
  kotNo?: string | null;
  headerTitle?: string;
  offlineOpCount?: number;
  paired?: boolean;
}

function useClock(): string {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  return now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export default function PosHeader({ outletId, onOutlet, operator, role, heldCount, onNewSale, onHeld, onLock, online, billNo, kotNo, headerTitle, offlineOpCount, paired }: PosHeaderProps) {
  const { t } = useTranslation();
  const time = useClock();
  return (
    <header className="sticky top-0 z-40 bg-[var(--pos-header)] text-[var(--pos-header-fg)] border-b border-[var(--pos-header-border)] shadow-sm">
      <div className="px-3 sm:px-5 h-14 flex items-center gap-2 sm:gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-lg bg-[var(--pos-accent,#b91c1c)] grid place-items-center shrink-0 font-black text-white" aria-hidden>
            CP
          </div>
          <div className="min-w-0 hidden sm:block">
            <h1 className="font-bold leading-tight text-sm">{headerTitle || t('posPanels.posHeader.title')}</h1>
            <div className="text-xs text-zinc-500 truncate">{time} · <span className="capitalize">{role}</span>{operator ? ` · ${operator}` : ''}</div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 mx-auto min-w-0 flex-1 sm:flex-none justify-center">
          <OutletSwitcher outletId={outletId} onChange={onOutlet} variant="light" />
          <span className="hidden sm:inline-flex" role="status" aria-live="polite">
            <Badge variant={online ? 'success' : 'error'} icon={online ? <Wifi size={13} aria-hidden /> : <WifiOff size={13} aria-hidden />}>
              {online ? t('posPanels.posHeader.online') : t('posPanels.posHeader.offline')}
            </Badge>
            {offlineOpCount && offlineOpCount > 0 && paired && (
              <Badge variant="warning" icon={<Plus size={13} aria-hidden />}>
                {t('posPanels.posHeader.pendingSync', { count: offlineOpCount })}
              </Badge>
            )}
          </span>
          <span className="hidden lg:flex items-center gap-1 text-xs text-zinc-600 ml-2">
            <span className="px-2 py-1 rounded bg-white border text-zinc-700 truncate max-w-[140px]">{t('posPanels.posHeader.billNo', { no: billNo ?? '-' })}</span>
            <span className="px-2 py-1 rounded bg-white border text-zinc-700 truncate max-w-[140px]">{t('posPanels.posHeader.kotNo', { no: kotNo ?? '-' })}</span>
          </span>
        </div>

        <div className="ml-auto flex items-center gap-1.5 shrink-0">
          <button type="button" onClick={() => { window.location.href = '/admin'; }} aria-label={t('posPanels.posHeader.backToDashboard')} title={t('posPanels.posHeader.backToDashboard')} className="h-11 w-11 min-h-[44px] min-w-[44px] rounded-lg bg-white border border-zinc-500 hover:bg-zinc-50 grid place-items-center">
            <LayoutDashboard size={14} aria-hidden />
            <span className="absolute -top-1 -right-1 text-[10px] font-bold text-zinc-600">⌘D</span>
          </button>
          <button type="button" onClick={onHeld} aria-label={t('posPanels.posHeader.heldOrdersAria') + (heldCount > 0 ? t('posPanels.posHeader.heldCountSuffix', { count: heldCount }) : '')} className="h-11 min-h-[44px] px-2 sm:px-3 rounded-lg bg-white border border-zinc-500 hover:bg-zinc-50 font-semibold text-xs inline-flex items-center gap-1.5 shrink-0">
            <PauseCircle size={14} aria-hidden />
            <span className="hidden min-[420px]:inline">{t('posPanels.posHeader.held')}</span>
            {heldCount > 0 && <span className="min-w-5 h-5 px-1 rounded-full bg-[var(--pos-accent,#b91c1c)] text-white text-xs font-bold grid place-items-center tabular-nums">{heldCount}</span>}
          </button>
          <button type="button" onClick={onNewSale} className="h-11 min-h-[44px] px-3 sm:px-4 rounded-lg bg-[var(--pos-accent,#b91c1c)] hover:bg-[var(--pos-accent-hover,#991b1b)] text-white font-bold text-xs inline-flex items-center gap-1.5 active:scale-95 shrink-0">
            <Plus size={14} aria-hidden />
            <span className="hidden min-[420px]:inline">{t('posPanels.posHeader.newOrder')}</span>
            <span className="min-[420px]:hidden">{t('posPanels.posHeader.new')}</span>
          </button>
          <button type="button" onClick={onLock} aria-label={t('posPanels.posHeader.lockTerminal')} title={t('posPanels.posHeader.lockTitle')} className="h-11 w-11 min-h-[44px] min-w-[44px] rounded-lg bg-white border border-zinc-500 hover:bg-zinc-50 grid place-items-center">
            <Lock size={14} aria-hidden />
            <span className="absolute -top-1 -right-1 text-[10px] font-bold text-zinc-600">⌘L</span>
          </button>
        </div>
      </div>
    </header>
  );
}
