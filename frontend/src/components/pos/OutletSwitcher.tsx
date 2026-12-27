import { useQuery } from '@tanstack/react-query';
import { Store } from 'lucide-react';
import { posApi, getPosOutletId } from '../../services/posService';
import { useTranslation } from '../../context/i18n/useTranslation';

export default function OutletSwitcher({
  outletId,
  onChange,
  variant = 'light',
}: {
  outletId: number | null;
  onChange: (id: number | null) => void;
  variant?: 'light' | 'dark';
}) {
  const { t } = useTranslation();
  const outletsQuery = useQuery({
    queryKey: ['pos-outlets'],
    queryFn: posApi.getOutlets,
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });
  const outlets = (outletsQuery.data ?? []).filter((o) => o.active);
  const current = outletId ?? getPosOutletId();

  const selectClass = variant === 'dark'
    ? 'h-11 min-h-[44px] rounded-xl border border-zinc-600 bg-zinc-800 px-2.5 text-sm font-medium text-white focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[var(--pos-accent,#b91c1c)] max-w-32 sm:max-w-44 truncate'
    : 'h-11 min-h-[44px] rounded-xl border border-zinc-500 bg-white px-2.5 text-sm font-medium focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[var(--pos-accent,#b91c1c)] max-w-32 sm:max-w-44 truncate';

  return (
    <label className="inline-flex items-center gap-2 text-sm min-w-0">
      <Store size={15} aria-hidden className={variant === 'dark' ? 'text-zinc-400 shrink-0' : 'text-zinc-600 shrink-0'} />
      <span className="sr-only">{t('posPanels.outletSwitcher.outlet')}</span>
      <select
        aria-label={t('posPanels.outletSwitcher.outlet')}
        className={selectClass}
        value={current ?? ''}
        disabled={outletsQuery.isLoading || outlets.length === 0}
        onChange={(e) => {
          const v = e.target.value === '' ? null : Number.parseInt(e.target.value, 10);
          const id = v != null && Number.isFinite(v) ? v : null;
          // Do NOT persist `ocp_pos_outlet` here; `onChange` (POS) decides
          // whether to switch (may ask for confirmation) and persists on
          // confirm. Persisting first leaks tenant/outlet context if cancelled.
          onChange(id);
        }}
      >
        {outlets.length === 0 && <option value="">{t('posPanels.outletSwitcher.outletPlaceholder')}</option>}
        {outlets.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </select>
    </label>
  );
}
