import type { POSConfig } from '../../config/posDefaults';
import type { PosOrderType } from '../../services/posService';
import { orderTypeIcon } from './billRules';
import { useTranslation } from '../../context/i18n/useTranslation';

export default function OrderTypeStrip({ tabs, orderType, onOrderType, disabled }: {
  tabs: POSConfig['order_types'];
  orderType: PosOrderType;
  onOrderType: (t: PosOrderType) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div role="group" aria-label={t('posPanels.orderTypeStrip.orderType')} className="flex gap-1 p-1">
      {tabs.map((ot) => {
        const Icon = orderTypeIcon(ot);
        const selected = orderType === ot.key;
        return (
          <button
            key={ot.key}
            type="button"
            aria-pressed={selected}
            aria-disabled={disabled}
            title={disabled ? t('posPanels.orderTypeStrip.frozenTitle') : ot.label}
            disabled={disabled}
            onClick={() => onOrderType(ot.key as PosOrderType)}
            className={`flex-1 min-w-0 min-h-[44px] rounded-lg px-1 py-1 inline-flex flex-col items-center justify-center gap-0.5 text-xs font-bold leading-tight disabled:opacity-50 ${
              selected
                ? 'bg-[var(--pos-accent,#b91c1c)] text-white'
                : 'bg-white text-zinc-600 border border-zinc-500 hover:border-zinc-600'
            }`}
          >
            <Icon size={16} aria-hidden />
            <span className="max-w-full truncate">{ot.short || ot.label}</span>
          </button>
        );
      })}
    </div>
  );
}
