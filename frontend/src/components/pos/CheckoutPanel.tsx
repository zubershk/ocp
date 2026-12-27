import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Banknote, CreditCard, Pause, QrCode, ReceiptText, Tag, Undo2, XCircle } from 'lucide-react';
import { Modal } from '../ui/Modal';
import Badge from '../ui/Badge';
import Input from '../ui/Input';
import Skeleton from '../ui/Skeleton';
import DiscountList from './DiscountList';
import { useTranslation } from '../../context/i18n/useTranslation';
import {
  posApi,
  posErrorMessage,
  formatCurrency,
  toPaise,
  toRupees,
  newIdempotencyKey,
  type LedgerSummary,
  type PosOrder,
  type PosPayMethod,
} from '../../services/posService';
import { adminFetch } from '../../services/api';
import type { RecordedPayment } from './types';

const FALLBACK_METHODS: { value: PosPayMethod; label: string; icon: React.ReactNode }[] = [
  { value: 'cash', label: 'checkoutPanel.methodCash', icon: <Banknote size={22} /> },
  { value: 'upi', label: 'checkoutPanel.methodUpi', icon: <QrCode size={22} /> },
  { value: 'card', label: 'checkoutPanel.methodCard', icon: <CreditCard size={22} /> },
];

function iconFor(key: string) {
  if (key === 'cash') return <Banknote size={22} />;
  if (key === 'upi') return <QrCode size={22} />;
  if (key === 'card' || key === 'online') return <CreditCard size={22} />;
  return <Banknote size={22} />;
}

function statusLabel(s: string): string {
  switch (s) {
    case 'draft': return 'Draft';
    case 'held': return 'Held';
    case 'confirmed': return 'Confirmed';
    case 'completed': return 'Completed';
    case 'cancelled': return 'Cancelled';
    default: return s;
  }
}

const statusVariant: Record<string, 'neutral' | 'warning' | 'brand' | 'success' | 'error'> = {
  draft: 'neutral',
  held: 'warning',
  confirmed: 'brand',
  completed: 'success',
  cancelled: 'error',
};

export default function CheckoutPanel({
  orderId,
  payments,
  duePaise,
  overpaidPaise,
  ledgerReady,
  onResyncLedger,
  payRequest,
  onPayRequestConsumed,
  compact,
  onPaid,
  onCompleted,
  onHold,
  onCancel,
  onModify,
  onReceipt,
  canPay,
  canDiscount,
  canCancel,
  currencySymbol = '₹',
}: {
  orderId: number;
  payments: RecordedPayment[];
  duePaise: number | null;
  overpaidPaise: number;
  ledgerReady: boolean;
  onResyncLedger: (id: number) => Promise<LedgerSummary | null>;
  payRequest: { key: number; method?: PosPayMethod; orderId?: number } | null;
  onPayRequestConsumed?: () => void;
  compact?: boolean;
  onPaid: (p: RecordedPayment, duePaise: number, overpaidPaise: number) => void;
  onCompleted: () => void;
  onHold: () => void;
  onCancel: () => void;
  onModify: () => void;
  onReceipt: () => void;
  canPay: boolean;
  canDiscount: boolean;
  canCancel: boolean;
  currencySymbol?: string;
}) {
  const orderQuery = useQuery({
    queryKey: ['pos-order', orderId],
    queryFn: () => posApi.getOrder(orderId),
    staleTime: 5_000,
    retry: 1,
  });
  const { t } = useTranslation();
  const order: PosOrder | undefined = orderQuery.data;
  const orderOpen = order != null && ['draft', 'held', 'confirmed'].includes(order.status);
  const due = duePaise ?? (order ? toPaise(order.total) : 0);
  const paidPaise = order ? toPaise(order.total) - due : 0;
  const pmQuery = useQuery({
    queryKey: ['pos-payment-methods'],
    queryFn: () => adminFetch<{ payment_methods: { key: string; label: string; icon: string; active: boolean; sort_order: number }[] }>('/admin/payment-methods').then(r => (r.payment_methods ?? []).filter(m => m.active).sort((a,b)=>a.sort_order-b.sort_order)),
    staleTime: 60_000,
    retry: 1,
  });
  const METHODS = (pmQuery.data?.length ? pmQuery.data.map(pm => ({ value: pm.key as PosPayMethod, label: pm.label, icon: iconFor(pm.key) })) : FALLBACK_METHODS) as { value: PosPayMethod; label: string; icon: React.ReactNode }[];

  const [payOpen, setPayOpen] = useState(false);
  const [method, setMethod] = useState<PosPayMethod>('cash');
  const [tendered, setTendered] = useState('');
  const [paying, setPaying] = useState(false);
  const [payErr, setPayErr] = useState<string | null>(null);
  const [payKey, setPayKey] = useState(() => newIdempotencyKey());
  const [payDue, setPayDue] = useState<number | null>(null);
  const [discOpen, setDiscOpen] = useState(false);

  // Reset payment-dialog state when the order changes (no key remount):
  // adjust during render, which React applies before committing.
  const [seenOrderId, setSeenOrderId] = useState(orderId);
  if (seenOrderId !== orderId) {
    setSeenOrderId(orderId);
    setPayDue(null);
    setPayOpen(false);
    setPayKey(newIdempotencyKey());
    setTendered('');
    setPayErr(null);
  }
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Latest callback/due values without re-triggering the pay-request effect
  // (re-running it could reopen the dialog for an already-consumed request).
  const latestPayRef = useRef({ onResyncLedger, onPayRequestConsumed, due });
  useEffect(() => { latestPayRef.current = { onResyncLedger, onPayRequestConsumed, due }; });

  useEffect(() => {
    if (payRequest == null) return;
    // Only consume a request addressed to THIS order.
    if (payRequest.orderId != null && payRequest.orderId !== orderId) return;
    if (!orderOpen) return;
    if (!canPay) {
      // Reaction to an incoming request, not render state: notify after the
      // commit phase instead of synchronously inside the effect.
      queueMicrotask(() => setNotice(t('checkoutPanel.payNeedsManagerKey')));
      latestPayRef.current.onPayRequestConsumed?.();
      return;
    }
    const reqKey = payRequest.key;
    void (async () => {
      try {
        const ledger = await latestPayRef.current.onResyncLedger(orderId);
        setPayDue(ledger?.due_paise ?? latestPayRef.current.due);
        if (payRequest.method) setMethod(payRequest.method);
        setPayKey(newIdempotencyKey());
        setTendered('');
        setPayErr(null);
        setPayOpen(true);
        // Consume so it can't re-fire for the next order.
        if (reqKey === payRequest.key) latestPayRef.current.onPayRequestConsumed?.();
      } catch (e) {
        setPayErr(posErrorMessage(e).message);
      }
    })();
  }, [payRequest, orderOpen, canPay, orderId, t]);

  const collectPaise = payDue ?? due;
  const dueRupees = toRupees(collectPaise);
  const tenderedPaise = tendered.trim() === '' ? collectPaise : Math.round(Number(tendered) * 100);
  const changePaise = method === 'cash' ? tenderedPaise - collectPaise : 0;
  const validTender = Number.isFinite(tenderedPaise) && (method !== 'cash' || tenderedPaise >= collectPaise || tendered.trim() === '');

  const openPay = async () => {
    try {
      const ledger = await onResyncLedger(orderId);
      setPayDue(ledger?.due_paise ?? due);
      setPayKey(newIdempotencyKey());
      setTendered('');
      setPayErr(null);
      setMethod('cash');
      setPayOpen(true);
    } catch (e) {
      setPayErr(posErrorMessage(e).message);
    }
  };

  const submitPayment = async () => {
    if (!validTender || paying) return;
    setPaying(true);
    setPayErr(null);
    try {
      const r = await posApi.takePayment(
        orderId,
        { method, amountPaise: collectPaise, tenderedPaise },
        payKey,
      );
      onPaid(
        { paymentId: r.payment_id, method, amountPaise: collectPaise, reference: '', replayed: r.replayed, at: new Date().toISOString() },
        r.due_paise,
        r.overpaid_paise ?? 0,
      );
      setPayOpen(false);
    } catch (e) {
      const { status, message } = posErrorMessage(e);
      setPayErr(
        status === 403
          ? t('checkoutPanel.payForbidden')
          : status === 409
            ? t('checkoutPanel.payConflict')
            : t('checkoutPanel.payFailed', { message }),
      );
    } finally {
      setPaying(false);
    }
  };

  const complete = async () => {
    setBusy('complete');
    setNotice(null);
    try {
      if (!orderOpen) { setNotice(t('checkoutPanel.orderNotOpen')); return; }
      // Completable only when confirmed. If it slipped back to draft/held, retry confirm/resume.
      if (order?.status !== 'confirmed') {
        try {
          if (order?.status === 'held') await posApi.resumeOrder(orderId);
          await posApi.confirmOrder(orderId);
          await orderQuery.refetch();
        } catch (e) {
          setNotice(t('checkoutPanel.orderNotConfirmed') + ': ' + posErrorMessage(e).message);
          return;
        }
      }
      const ledger = await onResyncLedger(orderId);
      // Don't complete blindly when the ledger couldn't be refreshed.
      if (!ledger) {
        setNotice(t('checkoutPanel.ledgerRefreshFailed'));
        return;
      }
      const overpaid = ledger.overpaid_paise ?? overpaidPaise;
      if (overpaid > 0) {
        setNotice(t('checkoutPanel.overpaidRefund', { amount: formatCurrency(toRupees(overpaid), currencySymbol) }));
        return;
      }
      // Ensure nothing is still due before completing.
      if ((ledger.due_paise ?? 0) > 0) {
        setNotice(t('checkoutPanel.balanceDue'));
        return;
      }
      await posApi.completeOrder(orderId);
      onCompleted();
    } catch (e) {
      setNotice(posErrorMessage(e).message);
    } finally {
      setBusy(null);
    }
  };

  const applyDiscount = async (discountId: number) => {
    setBusy('discount');
    setNotice(null);
    try {
      await posApi.applyDiscount(orderId, discountId);
      setDiscOpen(false);
      await orderQuery.refetch();
      await onResyncLedger(orderId); // re-sync due/overpaid/payments
    } catch (e) {
      setNotice(posErrorMessage(e).message);
    } finally {
      setBusy(null);
    }
  };

  const removeDiscount = async () => {
    setBusy('discount');
    setNotice(null);
    try {
      await posApi.removeDiscount(orderId);
      await orderQuery.refetch();
      await onResyncLedger(orderId);
    } catch (e) {
      setNotice(posErrorMessage(e).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={compact ? 'flex flex-col gap-2 p-2' : 'flex flex-col min-h-0 h-full gap-3'}>
      {/* Header */}
      <div className="flex items-center gap-2 flex-wrap">
        <h2 className="font-black text-lg">{t('checkoutPanel.orderHeading')} {order ? `#${order.order_number}` : `#${orderId}`}</h2>
        {order && <Badge variant={statusVariant[order.status] ?? 'neutral'}><span className="uppercase tracking-wide">{statusLabel(order.status)}</span></Badge>}
        {order?.is_complimentary === true && <Badge variant="neutral"><span className="uppercase tracking-wide">{t('checkoutPanel.complimentary')}</span></Badge>}
        <button type="button" onClick={() => orderQuery.refetch()} className="ml-auto text-xs font-bold text-zinc-400 hover:text-zinc-700">{t('checkoutPanel.refresh')}</button>
      </div>

      {order == null ? (
        orderQuery.isLoading ? (
          <div className="space-y-2" role="status" aria-live="polite" aria-busy="true">{Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-14 rounded-2xl" />)}</div>
        ) : (
          <div className="rounded-2xl border-2 border-red-200 bg-red-50 p-4 text-red-700 font-medium">
            {t('checkoutPanel.orderNotLoaded')}
            <button className="font-bold underline" onClick={() => orderQuery.refetch()}>{t('checkoutPanel.retry')}</button>
          </div>
        )
      ) : (
        <>
          {/* Items (server-verified) — skipped in compact bill-flow mode; the bill already lists items */}
          {!compact && (
          <ul className="space-y-1.5 overflow-y-auto max-h-44 pr-0.5">
            {(order.items ?? []).map((it, i) => (
              <li key={i} className="flex justify-between gap-2 text-sm bg-zinc-50 rounded-xl px-3 py-2">
                <span className="font-semibold min-w-0 truncate">
                  {it.quantity}× {it.name}
                  {(it.size || it.crust) && <span className="text-zinc-400 font-medium"> ({[it.size, it.crust].filter(Boolean).join(' · ')})</span>}
                </span>
                <span className="font-bold tabular-nums shrink-0">{formatCurrency(it.line_total, currencySymbol)}</span>
              </li>
            ))}
          </ul>
          )}

          {/* Totals: server-authoritative */}
          <dl className="rounded-2xl border border-zinc-100 p-3 space-y-1 text-sm tabular-nums">
            <div className="flex justify-between"><dt className="text-zinc-500 font-medium">{t('checkoutPanel.subtotal')}</dt><dd className="font-bold">{formatCurrency(order.subtotal, currencySymbol)}</dd></div>
            {order.discount > 0 && <div className="flex justify-between text-emerald-700"><dt className="font-medium">{t('checkoutPanel.discount')}</dt><dd className="font-bold">−{formatCurrency(order.discount, currencySymbol)}</dd></div>}
            {(order.tax_amount ?? 0) > 0 && <div className="flex justify-between"><dt className="text-zinc-500 font-medium">{t('checkoutPanel.tax')}</dt><dd className="font-bold">{formatCurrency(order.tax_amount ?? 0, currencySymbol)}</dd></div>}
            <div className="flex justify-between items-baseline border-t border-zinc-100 pt-1.5 mt-1"><dt className="font-black text-base">{t('checkoutPanel.total')}</dt><dd className="font-black text-2xl">{formatCurrency(order.total, currencySymbol)}</dd></div>
          </dl>

          {/* Payments ledger + remaining */}
          {payments.length > 0 && (
            <ul className="space-y-1 text-xs">
              {payments.map((p) => (
                <li key={p.paymentId} className="flex justify-between rounded-lg bg-emerald-50 text-emerald-800 px-2.5 py-1.5 font-bold">
                  <span className="uppercase">{p.method}</span>
                  <span className="tabular-nums">{formatCurrency(toRupees(p.amountPaise), currencySymbol)}</span>
                </li>
              ))}
            </ul>
          )}
          {notice && <div className="rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs font-semibold px-3 py-2">{notice}</div>}

          {/* Actions — compact bill-flow mode keeps Discount/Modify + Cancel; Hold/Receipt live in the bill action row */}
          <div className="grid grid-cols-2 gap-2">
            {canDiscount ? (
              <button type="button" onClick={() => setDiscOpen(true)} disabled={!orderOpen} className="h-11 rounded-xl border-2 border-zinc-500 bg-white font-bold text-sm inline-flex items-center justify-center gap-1.5 hover:border-zinc-600 disabled:opacity-40 active:scale-[0.98]">
                <Tag size={15} /> {t('checkoutPanel.discount')}
              </button>
            ) : (
              <button type="button" onClick={onModify} disabled={!orderOpen} className="h-11 rounded-xl border-2 border-zinc-500 bg-white font-bold text-sm inline-flex items-center justify-center gap-1.5 hover:border-zinc-600 disabled:opacity-40 active:scale-[0.98]">
                <Undo2 size={15} /> {t('checkoutPanel.modifyItems')}
              </button>
            )}
            <button type="button" onClick={onCancel} disabled={!orderOpen || !canCancel} title={!canCancel ? t('checkoutPanel.cancelNeedsManagerTitle') : t('checkoutPanel.cancelOrderTitle')} className="h-11 rounded-xl border-2 border-zinc-500 bg-white font-bold text-sm inline-flex items-center justify-center gap-1.5 text-red-600 hover:border-red-300 hover:bg-red-50 disabled:opacity-40 active:scale-[0.98]">
              <XCircle size={15} /> {t('checkoutPanel.cancel')}
            </button>
            {!compact && (
              <>
                <button type="button" onClick={onHold} disabled={!orderOpen} className="h-11 rounded-xl border-2 border-zinc-500 bg-white font-bold text-sm inline-flex items-center justify-center gap-1.5 hover:border-zinc-600 disabled:opacity-40 active:scale-[0.98]">
                  <Pause size={15} /> {t('checkoutPanel.hold')}
                </button>
                <button type="button" onClick={onReceipt} className="h-11 rounded-xl border-2 border-zinc-500 bg-white font-bold text-sm inline-flex items-center justify-center gap-1.5 hover:border-zinc-600 active:scale-[0.98]">
                  <ReceiptText size={15} /> {t('checkoutPanel.receipt')}
                </button>
              </>
            )}
          </div>

          {/* Payment / complete */}
          <div className={compact ? `rounded-2xl p-3 text-white ${due === 0 ? 'bg-emerald-600' : 'bg-zinc-950'}` : `mt-auto rounded-3xl p-4 text-white ${due === 0 ? 'bg-emerald-600' : 'bg-zinc-950'}`}>
            <div className="flex items-center justify-between text-sm font-semibold opacity-80">
              <span>{due === 0 ? t('checkoutPanel.fullyPaid') : t('checkoutPanel.amountDue')}</span>
              {paidPaise > 0 && <span className="tabular-nums text-xs">{t('checkoutPanel.paid', { amount: formatCurrency(toRupees(paidPaise), currencySymbol) })}</span>}
            </div>
            <div className={compact ? 'font-black text-3xl tabular-nums mt-0.5' : 'font-black text-4xl tabular-nums mt-0.5'}>{formatCurrency(dueRupees, currencySymbol)}</div>
            {!ledgerReady && (
              <p role="status" className="mt-2 text-sm font-semibold opacity-80">{t('checkoutPanel.syncingPayment')}</p>
            )}
            {orderOpen && ledgerReady && (
              overpaidPaise > 0 ? (
                <div role="alert" className={compact ? 'mt-2 rounded-2xl bg-white text-amber-700 font-bold text-sm px-3 py-2.5' : 'mt-3 rounded-2xl bg-white text-amber-700 font-bold px-3 py-2.5'}>
                  {t('checkoutPanel.overpaidNotice', { amount: formatCurrency(toRupees(overpaidPaise), currencySymbol) })}
                </div>
              ) : due === 0 ? (
                <button
                  type="button"
                  onClick={complete}
                  disabled={busy === 'complete'}
                  className={compact ? 'mt-2 w-full h-12 rounded-2xl bg-white text-emerald-700 font-black text-base transition-all active:scale-[0.98] disabled:opacity-60' : 'mt-3 w-full h-14 rounded-2xl bg-white text-emerald-700 font-black text-lg transition-all active:scale-[0.98] disabled:opacity-60'}
                >
                  {busy === 'complete' ? t('checkoutPanel.completing') : t('checkoutPanel.completeOrder')}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={openPay}
                  disabled={!canPay}
                  className={compact ? 'mt-2 w-full h-12 rounded-2xl bg-[var(--pos-accent,#b91c1c)] hover:bg-[var(--pos-accent-hover,#991b1b)] font-black text-base transition-all active:scale-[0.98] disabled:opacity-40' : 'mt-3 w-full h-14 rounded-2xl bg-[var(--pos-accent,#b91c1c)] hover:bg-[var(--pos-accent-hover,#991b1b)] font-black text-lg transition-all active:scale-[0.98] disabled:opacity-40'}
                >
                  {canPay ? t('checkoutPanel.pay') : t('checkoutPanel.payNeedsKey')}
                </button>
              )
            )}
          </div>
        </>
      )}

      {/* Pay dialog */}
      <Modal open={payOpen} onClose={() => !paying && setPayOpen(false)} title={t('checkoutPanel.collectTitle', { amount: formatCurrency(dueRupees, currencySymbol) })} size="sm">
        <div className="space-y-4">
          <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label={t('checkoutPanel.paymentMethod')}>
            {METHODS.map((m) => (
              <button
                key={m.value}
                type="button"
                role="radio"
                aria-checked={method === m.value}
                onClick={() => setMethod(m.value)}
                className={`h-14 rounded-2xl font-bold inline-flex flex-col items-center justify-center gap-1 border-2 transition-all active:scale-[0.97] ${
                  method === m.value ? 'bg-zinc-950 text-white border-zinc-950' : 'bg-white text-zinc-600 border-zinc-500 hover:border-zinc-600'
                }`}
              >
                {m.icon}
                <span className="text-xs">{t(m.label)}</span>
              </button>
            ))}
          </div>

          {method === 'cash' && (
            <div className="space-y-2">
              <Input
                id="cash-received"
                label={t('checkoutPanel.cashReceived')}
                inputMode="decimal"
                value={tendered}
                onChange={(e) => setTendered(e.target.value)}
                placeholder={dueRupees.toFixed(2)}
                className="h-12 rounded-2xl border-2 px-4 text-lg font-bold"
              />
              <div className="flex gap-2">
                {[...new Set([Math.ceil(dueRupees), Math.ceil(dueRupees / 100) * 100, Math.ceil(dueRupees / 500) * 500])].map((v) => (
                  <button key={v} type="button" aria-label={t('checkoutPanel.setTendered', { value: `${currencySymbol}${v}` })} onClick={() => setTendered(String(v))} className="flex-1 h-11 min-h-[44px] rounded-xl bg-zinc-100 hover:bg-zinc-200 font-bold text-sm">{currencySymbol}{v}</button>
                ))}
              </div>
              <div className="flex justify-between rounded-2xl bg-zinc-50 px-3 py-2 text-sm font-bold tabular-nums">
                <span>{t('checkoutPanel.change')}</span>
                <span className={changePaise < 0 ? 'text-red-600' : ''}>{formatCurrency(Math.max(0, toRupees(changePaise)), currencySymbol)}</span>
              </div>
            </div>
          )}
          {method === 'upi' && (
            <p className="rounded-2xl bg-zinc-50 p-3 text-sm text-zinc-600">
              {t('checkoutPanel.upiInstruction', { amount: formatCurrency(dueRupees, currencySymbol) })}
            </p>
          )}
          {method === 'card' && (
            <p className="rounded-2xl bg-zinc-50 p-3 text-sm text-zinc-600">
              {t('checkoutPanel.cardInstruction', { amount: formatCurrency(dueRupees, currencySymbol) })}
            </p>
          )}

          {payErr && <p role="alert" aria-live="assertive" className="rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs font-semibold px-3 py-2">{payErr}</p>}

          <button
            type="button"
            onClick={submitPayment}
            disabled={paying || !validTender}
            className="w-full h-14 rounded-2xl bg-[var(--pos-accent,#b91c1c)] hover:bg-[var(--pos-accent-hover,#991b1b)] disabled:bg-zinc-200 disabled:text-zinc-400 text-white font-black text-lg transition-all active:scale-[0.98]"
          >
            {paying ? t('checkoutPanel.processingPayment') : t('checkoutPanel.recordPayment', { method: method.toUpperCase(), amount: formatCurrency(dueRupees, currencySymbol) })}
          </button>
          <p className="text-xs text-zinc-400 text-center">{t('checkoutPanel.idempotentNote')}</p>
        </div>
      </Modal>

      {/* Discount dialog */}
      <Modal open={discOpen} onClose={() => setDiscOpen(false)} title={t('checkoutPanel.discountTitle')} size="sm">
        <DiscountList
          busy={busy === 'discount'}
          onPick={applyDiscount}
          onRemove={order && order.discount > 0 ? removeDiscount : null}
          currencySymbol={currencySymbol}
        />
      </Modal>
    </div>
  );
}


