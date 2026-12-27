import { useQuery } from '@tanstack/react-query';
import { posApi, type PosTable } from '../../services/posService';
import Skeleton from '../ui/Skeleton';
import { useTranslation } from '../../context/i18n/useTranslation';

const statusStyle: Record<PosTable['status'], string> = {
  free: 'bg-emerald-50 border-emerald-600 text-emerald-900 hover:border-emerald-700',
  occupied: 'bg-zinc-100 border-zinc-500 text-zinc-600 cursor-not-allowed',
  reserved: 'bg-amber-50 border-amber-600 text-amber-900 cursor-not-allowed',
  dirty: 'bg-red-50 border-red-600 text-red-900 cursor-not-allowed',
};

// Values are i18n keys, resolved with t() at render.
const statusLabel: Record<PosTable['status'], string> = {
  free: 'posPanels.tablePicker.free',
  occupied: 'posPanels.tablePicker.busy',
  reserved: 'posPanels.tablePicker.reserved',
  dirty: 'posPanels.tablePicker.dirty',
};

export default function TablePicker({
  selected,
  onSelect,
  outletId,
}: {
  selected: number;
  onSelect: (id: number) => void;
  outletId: number | null;
}) {
  const { t: tr } = useTranslation();
  const q = useQuery({
    queryKey: ['pos-tables', outletId ?? 0],
    queryFn: posApi.getTables,
    staleTime: 10_000,
    retry: 1,
  });
  const tables = (q.data ?? []).filter((t) => t.active);

  if (q.isLoading) {
    return <div className="grid grid-cols-4 gap-2" role="status" aria-live="polite" aria-busy="true">{Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-12 rounded-2xl" />)}</div>;
  }
  if (q.isError) {
    return (
      <div className="rounded-2xl border-2 border-red-200 bg-red-50 p-3 text-sm text-red-700 font-medium" role="alert">
        {tr('posPanels.tablePicker.unavailable')}{' '}
        <button type="button" className="font-bold underline" onClick={() => q.refetch()}>{tr('posPanels.tablePicker.retry')}</button>
      </div>
    );
  }
  if (tables.length === 0) {
    return <div className="py-3 text-center text-sm text-zinc-400 font-medium">{tr('posPanels.tablePicker.noTables')}</div>;
  }

  return (
    <div className="grid grid-cols-4 gap-2" role="radiogroup" aria-label={tr('posPanels.tablePicker.tableAria')}>
      {tables.map((t) => {
        const active = selected === t.id;
        const usable = t.status === 'free' || active;
        return (
          <button
            key={t.id}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={!usable}
            onClick={() => onSelect(active ? 0 : t.id)}
            className={`h-12 rounded-2xl border-2 font-bold transition-all active:scale-95 ${
              active
                ? 'bg-zinc-950 text-white border-zinc-950'
                : statusStyle[t.status]
            }`}
            title={tr('posPanels.tablePicker.title', { name: t.name, status: tr(statusLabel[t.status]), capacity: t.capacity })}
          >
            <div className="text-sm leading-none">{t.name}</div>
            <div className="text-2xs opacity-70 font-semibold mt-0.5">{active ? tr('posPanels.tablePicker.selected') : tr(statusLabel[t.status])}</div>
          </button>
        );
      })}
    </div>
  );
}
