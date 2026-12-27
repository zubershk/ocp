import { useRef, useState } from 'react';
import { CheckCircle2, Printer, Undo2 } from 'lucide-react';
import { extractReceiptHtml, wrapPrintDocument } from './printDocument';
import Button from '../ui/Button';
import Input from '../ui/Input';
import { Modal } from '../ui/Modal';
import Badge from '../ui/Badge';
import {
  formatCurrency,
  toRupees,
  newIdempotencyKey,
  posErrorMessage,
  posApi,
  type PosOrder,
} from '../../services/posService';
import type { RecordedPayment } from './types';
import { useToast } from '../../context/ToastContext';
import { useTranslation } from '../../context/i18n/useTranslation';

export default function ReceiptModal({
  open,
  onClose,
  order,
  payments,
  canRefund,
  outletName,
  onNewSale,
  currencySymbol = '₹',
  onResyncLedger,
}: {
  open: boolean;
  onClose: () => void;
  order: PosOrder | null;
  payments: RecordedPayment[];
  canRefund: boolean;
  outletName: string;
  onNewSale?: () => void;
  currencySymbol?: string;
  onResyncLedger?: (id: number) => Promise<unknown>;
}) {
  const toast = useToast();
  const { t } = useTranslation();
  const [refundId, setRefundId] = useState<number | null>(null);
  const [refundAmount, setRefundAmount] = useState('');
  const [refunding, setRefunding] = useState(false);
  const [refundMsg, setRefundMsg] = useState<string | null>(null);
  // One idempotency key per refund intent; reused on retry, reset on success.
  const refundKeyRef = useRef<string | null>(null);

  const submitRefund = async () => {
    if (order == null || refundId == null) return;
    if (refunding) return; // no re-entrancy
    const paise = Math.round(Number(refundAmount) * 100);
    if (!Number.isFinite(paise) || paise <= 0) {
      setRefundMsg(t('posPanels.receiptModal.enterRefundAmount'));
      return;
    }
    setRefunding(true);
    setRefundMsg(null);
    if (refundKeyRef.current == null) refundKeyRef.current = newIdempotencyKey();
    const key = refundKeyRef.current;
    try {
      const r = await posApi.refundPayment(order.id, refundId, paise, 'pos-counter', key);
      setRefundMsg(t('posPanels.receiptModal.refundRecorded', { id: r.payment_id }) + (r.replayed ? t('posPanels.receiptModal.refundReplayedSuffix') : ''));
      setRefundId(null);
      setRefundAmount('');
      refundKeyRef.current = null; // reset only after success
      await onResyncLedger?.(order.id); // re-sync payments/due/overpaid
    } catch (e) {
      const { status, message } = posErrorMessage(e);
      setRefundMsg(status === 403 ? t('posPanels.receiptModal.refundNotPermitted') : message);
      // keep refundKeyRef for retry of the SAME payment
    } finally {
      setRefunding(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title={t('posPanels.receiptModal.title')} size="sm">
      {order == null ? (
        <p className="text-sm text-zinc-500">{t('posPanels.receiptModal.noOrder')}</p>
      ) : (
        <div>
          {order.status === 'completed' && (
            <div className="rounded-2xl bg-emerald-600 text-white p-4 mb-3 text-center print:hidden">
              <CheckCircle2 size={28} className="mx-auto" />
              <div className="font-black text-xl mt-1">{t('posPanels.receiptModal.completed')}</div>
              <div className="text-sm opacity-90">{t('posPanels.receiptModal.completedSub', { number: order.order_number, amount: formatCurrency(order.total, currencySymbol) })}</div>
              {onNewSale && (
                <button
                  type="button"
                  onClick={onNewSale}
                  className="mt-3 w-full h-12 rounded-xl bg-white text-emerald-700 font-black transition-all active:scale-[0.98]"
                >
                  {t('posPanels.receiptModal.startNextSale')}
                </button>
              )}
            </div>
          )}
          <div className="print-receipt rounded-2xl border border-zinc-500 p-4 text-sm">
            <div className="text-center">
              <div className="font-bold">{outletName || 'Receipt'}</div>
              <div className="font-bold mt-1">Order #{order.order_number}</div>
              <div className="text-xs text-zinc-500">
                {order.order_type.replace(/_/g, ' ')} · {order.status} ·{' '}
                {new Date(order.created_at).toLocaleString('en-IN')}
              </div>
            </div>
            <hr className="my-2 border-dashed" />
            <ul className="space-y-1">
              {(order.items ?? []).map((it, i) => (
                <li key={i}>
                  <div className="flex justify-between tabular-nums">
                    <span>
                      {it.quantity}× {it.name}
                      {it.size ? ` (${it.size})` : ''}
                    </span>
                    <span>{formatCurrency(it.line_total, currencySymbol)}</span>
                  </div>
                  {/* Combo lines: list what was picked inside the combo. */}
                  {it.combo && it.combo.length > 0 && (
                    <ul className="mt-0.5 pl-3 border-l border-zinc-500 space-y-0.5">
                      {it.combo.map((ci, j) => (
                        <li key={j} className="flex justify-between tabular-nums text-xs text-zinc-500">
                          <span>
                            {ci.quantity}× {ci.name}
                            {ci.size && ci.size !== 'regular' ? ` (${ci.size})` : ''}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
            <hr className="my-2 border-dashed" />
            <dl className="space-y-0.5 tabular-nums">
              <div className="flex justify-between">
                <dt>{t('posPanels.receiptModal.subtotal')}</dt>
                <dd>{formatCurrency(order.subtotal, currencySymbol)}</dd>
              </div>
              {order.discount > 0 && (
                <div className="flex justify-between">
                  <dt>{t('posPanels.receiptModal.discount')}</dt>
                  <dd>−{formatCurrency(order.discount, currencySymbol)}</dd>
                </div>
              )}
              {(order.tax_amount ?? 0) > 0 && (
                <div className="flex justify-between">
                  <dt>{t('posPanels.receiptModal.tax')}</dt>
                  <dd>{formatCurrency(order.tax_amount ?? 0, currencySymbol)}</dd>
                </div>
              )}
              {(order.container_charge ?? 0) > 0 && (
                <div className="flex justify-between">
                  <dt>{t('posPanels.receiptModal.container')}</dt>
                  <dd>{formatCurrency(order.container_charge ?? 0, currencySymbol)}</dd>
                </div>
              )}
              {(order.tip_amount ?? 0) > 0 && (
                <div className="flex justify-between">
                  <dt>{t('posPanels.receiptModal.tip')}</dt>
                  <dd>{formatCurrency(order.tip_amount ?? 0, currencySymbol)}</dd>
                </div>
              )}
              <div className="flex justify-between font-bold text-base">
                <dt>{t('posPanels.receiptModal.total')}</dt>
                <dd>{formatCurrency(order.total, currencySymbol)}</dd>
              </div>
            </dl>
            {order.is_complimentary === true && (
              <p className="mt-1.5 text-center text-xs font-bold text-emerald-700">{t('posPanels.receiptModal.complimentary')}</p>
            )}
            {payments.length > 0 && (
              <>
                <hr className="my-2 border-dashed" />
                <ul className="space-y-0.5 tabular-nums">
                  {payments.map((p) => (
                    <li key={p.paymentId} className="flex justify-between">
                      <span className="uppercase">{p.method}</span>
                      <span>{formatCurrency(toRupees(p.amountPaise), currencySymbol)}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
            <div className="text-center text-xs text-zinc-400 mt-2">{t('posPanels.receiptModal.totalsNote')}</div>
          </div>

          <div className="flex gap-1.5 mt-3 print:hidden">
            <Button variant="secondary" className="flex-1" icon={<Printer size={15} />} onClick={() => {
              const el=(window as unknown as {electron?:{printReceipt?:(html:string,options?:{silent?:boolean;printBackground?:boolean})=>Promise<{ok:boolean;error?:string}>}}).electron;
              const html = wrapPrintDocument(extractReceiptHtml(document), t('posPanels.receiptModal.title'));
              if(el?.printReceipt){ el.printReceipt(html, { silent: true, printBackground: true }).then((r)=>{ if(r && r.ok===false) toast.push({type:'error',title:t('posPanels.receiptModal.printFailed'),message:r.error||t('posPanels.receiptModal.printFailedFallback')}); }).catch((e)=>{ console.error('Print failed', e); toast.push({type:'error',title:t('posPanels.receiptModal.printFailed'),message:(e as Error).message}); }); }
              else { window.print(); }
            }}>
              {t('posPanels.receiptModal.print')}
            </Button>
            <Badge variant="neutral">{order.status}</Badge>
          </div>

          {canRefund && payments.length > 0 && (
            <div className="mt-3 rounded-2xl border border-zinc-500 p-3 print:hidden">
              <div className="text-xs font-bold uppercase tracking-wider text-zinc-500 mb-1.5">{t('posPanels.receiptModal.refundTitle')}</div>
              {refundId == null ? (
                <ul className="space-y-1.5">
                  {payments.map((p) => (
                    <li key={p.paymentId}>
                      <button
                        type="button"
                        aria-label={t('posPanels.receiptModal.refundAria', { method: p.method, amount: formatCurrency(toRupees(p.amountPaise), currencySymbol) })}
                        onClick={() => {
                          setRefundId(p.paymentId); refundKeyRef.current = null; setRefundAmount('');
                          setRefundAmount(toRupees(p.amountPaise).toFixed(2));
                          setRefundMsg(null);
                        }}
                        className="w-full min-h-[44px] flex justify-between items-center rounded-xl border border-zinc-500 px-3 py-2 text-sm hover:border-zinc-600"
                      >
                        <span className="uppercase font-semibold flex items-center gap-1.5">
                          <Undo2 size={13} /> {p.method}
                        </span>
                        <span className="tabular-nums font-bold">{formatCurrency(toRupees(p.amountPaise), currencySymbol)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="space-y-2">
                  <Input label={t('posPanels.receiptModal.refundAmountLabel', { currency: currencySymbol })} inputMode="decimal" value={refundAmount} onChange={(e) => setRefundAmount(e.target.value)} />
                  <div className="flex gap-1.5">
                    <Button variant="secondary" className="flex-1" onClick={() => setRefundId(null)}>
                      {t('posPanels.receiptModal.back')}
                    </Button>
                    <Button variant="destructive" className="flex-1" loading={refunding} onClick={submitRefund}>
                      {t('posPanels.receiptModal.confirmRefund')}
                    </Button>
                  </div>
                </div>
              )}
              {refundMsg && <p className="text-xs mt-2 rounded-xl bg-stone-100 px-2.5 py-1.5">{refundMsg}</p>}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
