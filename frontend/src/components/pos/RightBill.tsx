import React, { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Banknote, ChevronDown, ChevronUp, CreditCard, ReceiptText, Wallet } from 'lucide-react';
import Input from '../ui/Input';
import { Modal } from '../ui/Modal';
import CheckoutPanel from './CheckoutPanel';
import DiscountList from './DiscountList';
import OrderTypeStrip from './OrderTypeStrip';
import { shouldShowField } from './billRules';
import type { POSConfig } from '../../config/posDefaults';
import { formatCurrency, posApi, posErrorMessage, toRupees, type LedgerSummary, type PosOrder, type PosOrderType, type PosPayMethod } from '../../services/posService';
import type { CartLine, CustomerInfo, RecordedPayment } from './types';
import { useTranslation } from '../../context/i18n/useTranslation';

export interface RightBillProps {
  config: POSConfig;
  activeOrderTypes: POSConfig['order_types'];
  orderType: PosOrderType;
  onOrderType: (t: PosOrderType) => void;
  tableId: number;
  setTableId: (n: number) => void;
  guestCount: number;
  setGuestCount: (n: number) => void;
  customer: CustomerInfo;
  setCustomer: (c: CustomerInfo) => void;
  cart: CartLine[];
  order: PosOrder | undefined;
  orderId: number | null;
  containerCharge: number;
  setContainerCharge: (n: number) => void;
  tip: number;
  setTip: (n: number) => void;
  isComplimentary: boolean;
  setIsComplimentary: (b: boolean) => void;
  isAdvance: boolean;
  setIsAdvance: (b: boolean | ((prev: boolean) => boolean)) => void;
  advanceAt: string;
  setAdvanceAt: (s: string) => void;
  onQty: (key: string, delta: number) => void;
  onCreate: () => void;
  creating: boolean;
  canCreate: boolean;
  payments: RecordedPayment[];
  duePaise: number | null;
  overpaidPaise: number;
  ledgerReady: boolean;
  onPaid: (p: RecordedPayment, duePaise: number, overpaidPaise: number) => void;
  onResyncLedger: (id: number) => Promise<LedgerSummary | null>;
  onCompleted: () => void;
  onHold: () => void;
  onCancel: () => void;
  onModify: () => void;
  onReceipt: () => void;
  onSavePrint: () => void;
  canPay: boolean;
  canDiscount: boolean;
  canCancel: boolean;
  canManageTables: boolean;
  lineRefs: React.RefObject<Map<string, HTMLDivElement>>;
  pulseKey: string | null;
  onRequestRemove: (key: string, name: string) => void;
  onRequestClear: (count: number) => void;
  fatal: string | null;
  setFatal: (s: string | null) => void;
  notice: string | null;
}

function CustomerQuickAdd({ cfg, orderType, customer, setCustomer, locked }: {
  cfg: POSConfig;
  orderType: PosOrderType;
  customer: CustomerInfo;
  setCustomer: (c: CustomerInfo) => void;
  locked: boolean;
}) {
  const { t } = useTranslation();
  const fields = ([
    { key: 'name', label: t('posPanels.rightBill.fieldName'), autoComplete: 'name' },
    { key: 'phone', label: t('posPanels.rightBill.fieldMobile'), autoComplete: 'tel' },
    { key: 'address', label: t('posPanels.rightBill.fieldAddress'), autoComplete: 'street-address' },
    { key: 'locality', label: t('posPanels.rightBill.fieldLocality'), autoComplete: undefined },
  ] as const).filter((f) => f.key === 'name' || f.key === 'phone' ? true : shouldShowField(cfg, orderType, f.key));
  return (
    <div className="px-2 py-1.5 border-b border-[var(--pos-border)] bg-[var(--pos-panel)]">
      <div className="grid grid-cols-2 gap-1.5" role="group" aria-label={t('posPanels.rightBill.customerDetails')}>
        {fields.map((f) => {
          const required = !!cfg.customer_fields?.[f.key]?.required;
          return (
            <label key={f.key} className="min-w-0 text-xs font-bold text-zinc-600">
              <span className="block truncate px-0.5">{f.label}{required ? ' *' : ''}</span>
              <input
                id={`pos-${f.key}`}
                type={f.key === 'phone' ? 'tel' : 'text'}
                inputMode={f.key === 'phone' ? 'numeric' : undefined}
                autoComplete={f.autoComplete}
                maxLength={f.key === 'phone' ? 15 : undefined}
                required={required}
                aria-required={required}
                disabled={locked}
                aria-disabled={locked}
                value={customer[f.key]}
                onChange={(e) => setCustomer({
                  ...customer,
                  [f.key]: f.key === 'phone' ? e.target.value.replace(/[^0-9+\- ]/g, '') : e.target.value,
                })}
                placeholder={f.label}
                className="mt-0.5 w-full h-11 min-h-[44px] rounded-lg border border-zinc-400 bg-white px-2.5 text-sm font-medium focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[var(--pos-accent,#b91c1c)] disabled:opacity-60"
              />
            </label>
          );
        })}
      </div>
      {locked && (
        <p role="note" className="mt-1 text-xs text-zinc-500">{t('posPanels.rightBill.customerFixed')}</p>
      )}
    </div>
  );
}

function CartLines({ order, cart, onQty, onRequestRemove, onRequestClear, lineRefs, pulseKey, currencySymbol = '₹' }: {
  order: PosOrder | undefined;
  cart: CartLine[];
  onQty: (key: string, delta: number) => void;
  onRequestRemove: (key: string, name: string) => void;
  onRequestClear: (count: number) => void;
  lineRefs: React.RefObject<Map<string, HTMLDivElement>>;
  pulseKey: string | null;
  currencySymbol?: string;
}) {
  const { t } = useTranslation();
  return (
    <div className="p-2 space-y-2 bg-white">
      {order ? (
        (order.items ?? []).length ? (order.items ?? []).map((it) => (
          <div key={it.id} className="border-b py-1.5 text-sm min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <span className="flex-1 min-w-0 truncate">{it.quantity}× {it.name}</span>
              <span className="shrink-0 font-bold tabular-nums">{currencySymbol}{(it.line_total ?? it.subtotal).toFixed(2)}</span>
            </div>
            {(it.size || it.crust) && (
              <div className="text-xs text-zinc-500 truncate">{[it.size, it.crust].filter(Boolean).join(' · ')}</div>
            )}
            {(it.addons?.length ?? 0) > 0 && (
              <div className="text-xs text-zinc-500 truncate" title={(it.addons ?? []).map((a) => a.name).join(', ')}>{(it.addons ?? []).map((a) => a.name).join(', ')}</div>
            )}
          </div>
        )) : <div className="grid place-items-center py-8 text-center" role="status"><div className="text-sm font-bold">{t('posPanels.rightBill.noItemSelected')}</div><div className="text-xs text-zinc-500">{t('posPanels.rightBill.selectItemHint')}</div></div>
      ) : cart.length ? cart.map((l) => (
        <div
          key={l.key}
          ref={(el) => { if (el) lineRefs.current.set(l.key, el); else lineRefs.current.delete(l.key); }}
          className={`border rounded p-1.5 text-sm min-w-0 space-y-1.5 transition-colors ${pulseKey === l.key ? 'border-[var(--pos-accent,#b91c1c)] bg-amber-50' : ''}`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="flex-1 min-w-0 truncate" title={l.name}>{l.quantity}× {l.name}</span>
            <span className="shrink-0 text-xs font-bold tabular-nums">{currencySymbol}{((l.unitPaise ?? 0) * l.quantity / 100).toFixed(2)}</span>
          </div>
          {(l.size || l.crustName) && (
            <div className="text-xs text-zinc-500 truncate">{[l.size, l.crustName].filter(Boolean).join(' · ')}</div>
          )}
          {(l.addons?.length ?? 0) > 0 && (
            <div className="text-xs text-zinc-500 truncate" title={(l.addons ?? []).map((a) => a.name).join(', ')}>{(l.addons ?? []).map((a) => a.name).join(', ')}</div>
          )}
          <div className="flex items-center gap-1">
            <button type="button" aria-label={t('posPanels.rightBill.decreaseItem', { name: l.name })} aria-disabled={l.quantity <= 1} onClick={() => onQty(l.key, -1)} disabled={l.quantity <= 1} className="w-11 h-11 min-h-[44px] min-w-[44px] rounded border grid place-items-center disabled:opacity-50 shrink-0">−</button>
            <span className="w-6 text-center shrink-0">{l.quantity}</span>
            <button type="button" aria-label={t('posPanels.rightBill.increaseItem', { name: l.name })} aria-disabled={l.quantity >= 20} onClick={() => onQty(l.key, 1)} disabled={l.quantity >= 20} className="w-11 h-11 min-h-[44px] min-w-[44px] rounded border bg-zinc-900 text-white disabled:opacity-50 grid place-items-center shrink-0">+</button>
            <button type="button" aria-label={t('posPanels.rightBill.removeItem', { name: l.name })} onClick={() => onRequestRemove(l.key, l.name)} className="w-11 h-11 min-h-[44px] min-w-[44px] ml-auto rounded border border-red-200 text-red-600 grid place-items-center text-lg shrink-0">×</button>
          </div>
        </div>
      )) : (
          <div className="grid place-items-center py-8 text-center" role="status">
            <svg width="48" height="48" viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" className="mb-2 text-zinc-300" aria-hidden="true">
              <circle cx="24" cy="24" r="10" />
              <circle cx="24" cy="24" r="5.5" />
              <path d="M8 12v8M11 12v8M14 12v8M11 20v16" />
              <path d="M37 12v8M37 20v16" />
            </svg>
            <div className="text-sm font-bold">{t('posPanels.rightBill.noItemSelected')}</div>
            <div className="text-xs text-zinc-500">{t('posPanels.rightBill.selectItemHint')}</div>
          </div>
      )}
      {cart.length > 0 && <button type="button" onClick={() => onRequestClear(cart.length)} className="w-full mt-2 h-11 min-h-[44px] rounded border text-xs text-zinc-600 hover:bg-zinc-50">{t('posPanels.rightBill.clearCart')}</button>}
    </div>
  );
}

export default function RightBill(props: RightBillProps) {
  const { config, activeOrderTypes, orderType, onOrderType, tableId, setTableId, guestCount, setGuestCount, customer, setCustomer, cart, order, orderId, containerCharge, setContainerCharge, tip, setTip, isComplimentary, setIsComplimentary, isAdvance, setIsAdvance, advanceAt, setAdvanceAt, onQty, onCreate, creating, canCreate, payments, duePaise, overpaidPaise, ledgerReady, onPaid, onResyncLedger, onCompleted, onHold, onCancel, onModify, onReceipt, onSavePrint, canPay, canDiscount, canCancel, canManageTables, lineRefs, pulseKey, onRequestRemove, onRequestClear, fatal, setFatal, notice } = props;
  const cfg = config;
  const currency = cfg.ui?.currency_symbol || '₹';
  const { t } = useTranslation();
  // Display-only estimates for immediate UI feedback (quantity/addon/cart edits).
  // Invariant: these values are presentation previews only. Order creation
  // and all persisted financial values are calculated and validated
  // server-side; no payment or order API consumes these client totals.
  const displaySubtotal = order ? order.subtotal : cart.reduce((s, l) => s + (l.unitPaise ?? 0) * l.quantity, 0) / 100;
  const displayDiscount = order?.discount ?? 0;
  const displayTax = order?.tax_amount ?? 0;
  // Net paid: original payments minus refunds (refund rows are negative).
  const displayPaid = payments.reduce((s, p) => s + p.amountPaise, 0) / 100;
  const displayChange = Math.max(0, displayPaid - (order ? order.total : displaySubtotal));
  const tabs = activeOrderTypes?.length ? activeOrderTypes : cfg.order_types.filter((o) => o.active);
  const isDine = orderType === 'dine_in';
  // datetime-local expects LOCAL time; toISOString is UTC. Shift by offset.
  const [_now] = useState(() => new Date());
  const nowLocal = new Date(_now.getTime() - _now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const billRows = (cfg.bill_rows || []).filter((b) => b.visible);
  const rowValues: Record<string, number> = {
    subtotal: displaySubtotal,
    discount: displayDiscount,
    container: containerCharge,
    tax: displayTax,
    customer_paid: displayPaid,
    return_to_customer: displayChange,
    tip,
  };
  const qc = useQueryClient();
  const [payRequest, setPayRequest] = useState<{ key: number; method?: PosPayMethod; orderId?: number } | null>(null);
  const [bogoOpen, setBogoOpen] = useState(false);
  const [bogoBusy, setBogoBusy] = useState(false);
  const hasOrder = orderId != null;
  // orderOpen: a saved order that can still be edited/paid. orderMutable: editing allowed (no order yet OR open).
  const orderOpen = order != null && ['draft', 'held', 'confirmed'].includes(order.status);
  const orderMutable = order == null || orderId == null || orderOpen;
  const holdable = orderId != null && (order == null || ['draft', 'confirmed'].includes(order.status));
  const isPaid = hasOrder && ledgerReady && duePaise === 0 && overpaidPaise === 0;
  const bogoEnabled = cfg.features?.bogo === true;
  const kotEnabled = cfg.features?.kot === true;
  const [tapeOpen, setTapeOpen] = useState(false);

  const tableReqRef = useRef(0);
  const assignTableId = async (next: number) => {
    const prev = tableId;
    setTableId(next);
    if (orderId == null) return;
    // Serialize: only the latest request may revert/apply; commit once.
    const req = ++tableReqRef.current;
    try {
      await posApi.assignTable(next, orderId);
      await qc.invalidateQueries({ queryKey: ['pos-tables'] });
    } catch (e) {
      if (req !== tableReqRef.current) return; // a newer request superseded us
      setTableId(prev);
      setFatal(posErrorMessage(e).message);
    }
  };

  const changeOrderType = async (nextType: PosOrderType) => {
    if (nextType === orderType) return;
    if (!orderMutable) {
      setFatal(t('posPanels.rightBill.frozenOrderType'));
      return;
    }
    if (orderId == null) {
      onOrderType(nextType);
      return;
    }
    try {
      await posApi.updateOrderType(orderId, nextType);
      onOrderType(nextType);
      await qc.invalidateQueries({ queryKey: ['pos-order', orderId] });
    } catch (e) {
      setFatal(posErrorMessage(e).message);
    }
  };

  const requestPay = (method?: PosPayMethod) => {
    if (!hasOrder) {
      setFatal(t('posPanels.rightBill.saveBeforePay'));
      return;
    }
    if (!orderMutable) {
      setFatal(t('posPanels.rightBill.frozenOrderPay'));
      return;
    }
    if (!canPay) {
      setFatal(t('posPanels.rightBill.payNeedsManager'));
      return;
    }
    setPayRequest({ key: Date.now(), method, orderId: orderId ?? undefined });
  };

  const handleBogo = () => {
    if (!bogoEnabled) {
      setFatal(t('posPanels.rightBill.enableBogo'));
      return;
    }
    if (!hasOrder) {
      setFatal(t('posPanels.rightBill.saveBeforeBogo'));
      return;
    }
    if (!canDiscount) {
      setFatal(t('posPanels.rightBill.bogoNeedsManager'));
      return;
    }
    setBogoOpen(true);
  };

  const applyBogo = async (discountId: number) => {
    if (orderId == null) return;
    setBogoBusy(true);
    try {
      await posApi.applyDiscount(orderId, discountId);
      setBogoOpen(false);
      await qc.invalidateQueries({ queryKey: ['pos-order', orderId] });
      await onResyncLedger(orderId);
    } catch (e) {
      setFatal(posErrorMessage(e).message);
    } finally {
      setBogoBusy(false);
    }
  };

  const removeBogo = async () => {
    if (orderId == null) return;
    setBogoBusy(true);
    try {
      await posApi.removeDiscount(orderId);
      await qc.invalidateQueries({ queryKey: ['pos-order', orderId] });
      await onResyncLedger(orderId);
    } catch (e) {
      setFatal(posErrorMessage(e).message);
    } finally {
      setBogoBusy(false);
    }
  };

  const handleKot = () => {
    if (!kotEnabled) {
      setFatal(t('posPanels.rightBill.enableKot'));
      return;
    }
    setFatal(t('posPanels.rightBill.kotNotWired'));
  };

  const dueRupeesValue = duePaise != null ? toRupees(duePaise) : null;
  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="shrink-0">
        <OrderTypeStrip tabs={tabs} orderType={orderType} onOrderType={changeOrderType} disabled={!orderMutable} />
        {isDine && (
          <div className="px-2 py-1.5 space-y-1.5 border-b border-[var(--pos-border)] bg-[var(--pos-panel)]">
            <div className="flex gap-2 items-center">
              <span id="pos-table-label" className="text-xs font-bold w-14 shrink-0 text-zinc-600">{t('posPanels.rightBill.table')}</span>
              <div className="flex-1 flex gap-1 min-w-0" role="group" aria-labelledby="pos-table-label">
                <button type="button" aria-label={t('posPanels.rightBill.decreaseTable')} onClick={() => void assignTableId(Math.max(0, tableId - 1))} disabled={(orderId != null && !canManageTables) || tableId <= 0} className="w-11 h-11 min-h-[44px] min-w-[44px] rounded-lg border border-zinc-500 bg-white grid place-items-center disabled:opacity-50 shrink-0">−</button>
                <input id="pos-table" type="text" inputMode="numeric" pattern="[0-9]*" value={tableId || ''} disabled={orderId != null && !canManageTables} onChange={e => setTableId(Math.max(0, Math.min(99, parseInt(e.target.value) || 0)))} onBlur={() => void assignTableId(tableId)} onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} placeholder="—" aria-label={t('posPanels.rightBill.tableNumber')} aria-disabled={orderId != null && !canManageTables} className="flex-1 min-w-0 h-11 min-h-[44px] rounded-lg border border-zinc-400 bg-white text-center text-sm font-bold tabular-nums focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[var(--pos-accent,#b91c1c)] disabled:opacity-60" />
                <button type="button" aria-label={t('posPanels.rightBill.increaseTable')} onClick={() => void assignTableId(Math.min(99, tableId + 1))} disabled={orderId != null && !canManageTables} className="w-11 h-11 min-h-[44px] min-w-[44px] rounded-lg border border-zinc-500 bg-white grid place-items-center disabled:opacity-50 shrink-0">+</button>
              </div>
            </div>
            <div className="flex gap-2 items-center">
              <span id="pos-guests-label" className="text-xs font-bold w-14 shrink-0 text-zinc-600">{t('posPanels.rightBill.guests')}</span>
              <div className="flex-1 flex gap-1 items-center min-w-0" role="group" aria-labelledby="pos-guests-label">
                <button type="button" aria-label={t('posPanels.rightBill.decreaseGuests')} disabled={orderId != null || (guestCount ?? 1) <= 1} onClick={() => setGuestCount(Math.max(1, (guestCount ?? 1) - 1))} className="w-11 h-11 min-h-[44px] min-w-[44px] rounded-lg border border-zinc-500 bg-white grid place-items-center disabled:opacity-50 shrink-0">−</button>
                <input id="pos-guests" type="text" inputMode="numeric" pattern="[0-9]*" value={guestCount} disabled={orderId != null} onChange={e => setGuestCount(Math.max(1, Math.min(50, parseInt(e.target.value) || 1)))} aria-label={t('posPanels.rightBill.guestCount')} aria-disabled={orderId != null} className="flex-1 min-w-0 h-11 min-h-[44px] rounded-lg border border-zinc-400 bg-white text-center text-sm font-bold tabular-nums focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[var(--pos-accent,#b91c1c)] disabled:opacity-60" />
                <button type="button" aria-label={t('posPanels.rightBill.increaseGuests')} disabled={orderId != null || (guestCount ?? 1) >= 50} onClick={() => setGuestCount(Math.min(50, (guestCount ?? 1) + 1))} className="w-11 h-11 min-h-[44px] min-w-[44px] rounded-lg border border-zinc-500 bg-white grid place-items-center disabled:opacity-50 shrink-0">+</button>
              </div>
            </div>
            {orderId != null && (
              <p role="note" className="text-xs text-zinc-500">{canManageTables ? t('posPanels.rightBill.tableApplyNote') : t('posPanels.rightBill.tableFixedNote')}</p>
            )}
          </div>
        )}
        <CustomerQuickAdd
          cfg={cfg} orderType={orderType}
          customer={customer} setCustomer={setCustomer}
          locked={orderId != null}
        />
        <div className="px-2 py-1.5 bg-zinc-900 text-white text-2xs font-bold tracking-wider">
          {t('posPanels.rightBill.itemsHeading')} ({order ? ((order.items ?? []).length) : cart.length})
        </div>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto">
      {(cart.length > 0 || orderId != null) && (
        <p role="status" aria-live="polite" className="sr-only">
          {t('posPanels.rightBill.itemsSummary', { count: order ? (order.items ?? []).length : cart.length, total: order ? formatCurrency(order.total, currency) : `${currency}${displaySubtotal.toFixed(2)} estimated` })}
        </p>
      )}
      <CartLines order={order} cart={cart} onQty={onQty} onRequestRemove={onRequestRemove} onRequestClear={onRequestClear} lineRefs={lineRefs} pulseKey={pulseKey} currencySymbol={currency} />
      {orderId == null ? (
      <>
      <button
        type="button"
        onClick={() => setTapeOpen((v) => !v)}
        aria-expanded={tapeOpen}
        aria-controls="pos-tape"
        className="w-full min-h-[44px] flex items-center justify-between px-3 border-t bg-white text-xs font-bold text-zinc-700"
      >
        {t('posPanels.rightBill.billDetails')}
        {tapeOpen ? <ChevronUp size={16} aria-hidden /> : <ChevronDown size={16} aria-hidden />}
      </button>
      {tapeOpen ? (
      <div id="pos-tape">
      <dl className="border-t">
        {billRows.map((br) => {
          // Round Off has no server computation behind it — never render it.
          if (br.key === 'round_off') return null;
          const val = rowValues[br.key] ?? 0;
          const isDiscount = br.key === 'discount';
          if (br.key === 'tip' && cfg.charges && cfg.charges.tip_enabled === false) return null;
          return (
            <div key={br.key} className="grid grid-cols-[1fr_80px] gap-2 px-3 py-1.5 text-xs odd:bg-zinc-100 even:bg-white border-b">
              <dt className="font-medium">{br.label} {br.key === 'discount' && <span className="text-2xs text-zinc-500">{t('posPanels.rightBill.afterOrder')}</span>}</dt>
              <dd className="text-right tabular-nums">{isDiscount ? `(${currency}${Number(val).toFixed(2)})` : `${currency}${Number(val).toFixed(2)}`}</dd>
            </div>
          );
        })}
        </dl>
        <div className="grid grid-cols-1 @[360px]:grid-cols-2 gap-2 p-2 bg-white">
          {billRows.find((b) => b.key === 'container') && (
            <label htmlFor="pos-container" className="flex items-center gap-1 text-xs">{billRows.find((b) => b.key === 'container')?.label || t('posPanels.rightBill.container')} <input id="pos-container" type="number" inputMode="numeric" min={0} value={containerCharge} onChange={e => setContainerCharge(Math.max(0, parseFloat(e.target.value) || 0))} className="ml-auto w-16 h-11 min-h-[44px] rounded border border-zinc-400 px-1 text-right focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[var(--pos-accent,#b91c1c)]" /></label>
          )}
          {cfg.charges?.tip_enabled !== false && billRows.find((b) => b.key === 'tip') && (
            <label htmlFor="pos-tip" className="flex items-center gap-1 text-xs">{billRows.find((b) => b.key === 'tip')?.label || t('posPanels.rightBill.tip')} <input id="pos-tip" type="number" inputMode="numeric" min={0} value={tip} onChange={e => setTip(Math.max(0, parseFloat(e.target.value) || 0))} className="ml-auto w-16 h-11 min-h-[44px] rounded border border-zinc-400 px-1 text-right focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[var(--pos-accent,#b91c1c)]" /></label>
          )}
        </div>
      </div>
      ) : null}
      </>
      ) : null}
      {orderId != null ? (
            <CheckoutPanel
              orderId={orderId}
              payments={payments}
              duePaise={duePaise}
              overpaidPaise={overpaidPaise}
              ledgerReady={ledgerReady}
              onResyncLedger={onResyncLedger}
              payRequest={payRequest}
              onPayRequestConsumed={() => setPayRequest(null)}
              compact
          onPaid={onPaid}
          onCompleted={onCompleted}
          onHold={onHold}
          onCancel={onCancel}
          onModify={onModify}
              onReceipt={onReceipt}
              canPay={canPay}
              canDiscount={canDiscount}
              canCancel={canCancel}
              currencySymbol={currency}
            />
      ) : null}
      </div>
      <div className="border-t bg-white shrink-0">
        <div className="px-2 pt-2 shrink-0">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex flex-1 flex-wrap items-center gap-1" role="group" aria-label={t('posPanels.rightBill.offerActions')}>
              <button
                type="button"
                onClick={handleBogo}
                title={bogoEnabled ? t('posPanels.rightBill.applyDiscountTitle') : t('posPanels.rightBill.offerDiscountsTitle')}
                className={`h-11 min-h-[44px] px-2.5 rounded-lg border text-xs font-bold shrink-0 ${bogoEnabled ? 'bg-amber-100 border-amber-300 text-amber-900' : 'bg-zinc-100 border-zinc-500 text-zinc-600'}`}
              >
                {t('posPanels.rightBill.discount')}
              </button>
              <button
                type="button"
                disabled
                aria-disabled={true}
                title={t('posPanels.rightBill.splitTitle')}
                className="h-11 min-h-[44px] px-2.5 rounded-lg border text-xs font-bold shrink-0 bg-zinc-100 border-zinc-500 text-zinc-500 disabled:opacity-70"
              >
                {t('posPanels.rightBill.split')}
              </button>
              {orderId == null && cfg.features?.advance_order !== false && (
                <button type="button" onClick={() => setIsAdvance((v: boolean) => !v)} aria-pressed={isAdvance} aria-expanded={isAdvance} aria-controls="advance-at" className={`h-11 min-h-[44px] px-2.5 rounded-lg border text-xs font-bold shrink-0 ${isAdvance ? 'bg-blue-100 border-blue-300 text-blue-900' : 'bg-zinc-100 border-zinc-500 text-zinc-700'}`}>{t('posPanels.rightBill.advanceOrder')}</button>
              )}
              {orderId == null && cfg.features?.complimentary !== false && (
                <label className="flex items-center gap-1.5 text-xs font-semibold text-zinc-700 shrink-0 px-1"><input type="checkbox" checked={isComplimentary} onChange={e => setIsComplimentary(e.target.checked)} className="h-4 w-4 accent-[var(--pos-accent,#b91c1c)]" />{t('posPanels.rightBill.complimentary')}</label>
              )}
            </div>
            <span className="ml-auto whitespace-nowrap text-sm font-black tabular-nums shrink-0">{t('posPanels.rightBill.total', { amount: order ? formatCurrency(order.total, currency) : `${currency}${displaySubtotal.toFixed(2)}` })}</span>
          </div>
          {isAdvance && cfg.features?.advance_order !== false && (
            <Input id="advance-at" label={t('posPanels.rightBill.advanceTime')} type="datetime-local" value={advanceAt} min={nowLocal} onChange={e => setAdvanceAt(e.target.value)} aria-label={t('posPanels.rightBill.advanceOrderTime')} className="h-11 min-h-[44px] text-xs border border-zinc-400 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[var(--pos-accent,#b91c1c)]" />
          )}
          {fatal && <div role="alert" aria-live="assertive" aria-atomic="true" className="mt-1.5 rounded border border-red-200 bg-red-50 p-2 text-xs text-red-700">{fatal} <button type="button" onClick={() => setFatal(null)} className="underline">{t('posPanels.rightBill.dismiss')}</button></div>}
          {notice && <div role="status" aria-live="polite" aria-atomic="true" className="mt-1.5 rounded border border-amber-200 bg-amber-50 p-2 text-xs">{notice}</div>}
        </div>

        {hasOrder && (
        <div className="grid grid-cols-3 @[380px]:grid-cols-5 border-t border-l border-zinc-500 shrink-0" role="group" aria-label={t('posPanels.rightBill.paymentMethods')}>
          <button type="button" onClick={() => requestPay('cash')} aria-disabled={!canPay} disabled={!canPay} title={!canPay ? t('posPanels.rightBill.payTitleNeedsManager') : t('posPanels.rightBill.payWithCash')} className="min-h-[44px] px-1 py-1 text-[11px] font-bold inline-flex flex-col items-center justify-center gap-0.5 bg-emerald-50 text-emerald-900 border-b border-r border-zinc-500 disabled:opacity-40">
            <Banknote size={16} aria-hidden /><span>{t('posPanels.rightBill.cash')}</span>
          </button>
          <button type="button" onClick={() => requestPay('card')} aria-disabled={!canPay} disabled={!canPay} title={!canPay ? t('posPanels.rightBill.payTitleNeedsManager') : t('posPanels.rightBill.payWithCard')} className="min-h-[44px] px-1 py-1 text-[11px] font-bold inline-flex flex-col items-center justify-center gap-0.5 bg-white text-zinc-700 border-b border-r border-zinc-500 disabled:opacity-40">
            <CreditCard size={16} aria-hidden /><span>{t('posPanels.rightBill.card')}</span>
          </button>
          <button type="button" disabled aria-disabled={true} title={t('posPanels.rightBill.dueIsStatusTitle')} className="min-h-[44px] px-1 py-1 text-[11px] font-bold inline-flex flex-col items-center justify-center gap-0.5 bg-white text-zinc-400 border-b border-r border-zinc-500 disabled:opacity-60">
            <ReceiptText size={16} aria-hidden /><span>{t('posPanels.rightBill.due')}</span>
          </button>
          <button type="button" onClick={() => requestPay('other')} aria-disabled={!canPay} disabled={!canPay} title={!canPay ? t('posPanels.rightBill.payTitleNeedsManager') : t('posPanels.rightBill.payWithOther')} className="min-h-[44px] px-1 py-1 text-[11px] font-bold inline-flex flex-col items-center justify-center gap-0.5 bg-white text-zinc-700 border-b border-r border-zinc-500 disabled:opacity-40">
            <Wallet size={16} aria-hidden /><span>{t('posPanels.rightBill.other')}</span>
          </button>
          <button type="button" onClick={() => requestPay()} aria-disabled={!canPay} disabled={!canPay} title={!canPay ? t('posPanels.rightBill.payTitleNeedsManager') : t('posPanels.rightBill.morePaymentMethods')} className="min-h-[44px] px-1 py-1 text-[11px] font-bold inline-flex flex-col items-center justify-center gap-0.5 bg-white text-zinc-700 border-b border-r border-zinc-500 disabled:opacity-40">
            <ChevronUp size={16} aria-hidden /><span>{t('posPanels.rightBill.more')}</span>
          </button>
        </div>
        )}

        {hasOrder && (
        <div className="flex items-center justify-center gap-2 border-t px-2 py-1.5 shrink-0">
          {!ledgerReady ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-zinc-100 border border-zinc-500 text-zinc-500 text-xs font-bold px-3 py-1">{t('posPanels.rightBill.syncingPayment')}</span>
          ) : overpaidPaise > 0 ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-100 border border-amber-300 text-amber-800 text-xs font-bold px-3 py-1">{t('posPanels.rightBill.overpaid', { amount: formatCurrency(toRupees(overpaidPaise), currency) })}</span>
          ) : isPaid ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 border border-emerald-300 text-emerald-800 text-xs font-bold px-3 py-1">{t('posPanels.rightBill.paid')}</span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-zinc-100 border border-zinc-500 text-zinc-600 text-xs font-bold px-3 py-1">
              {t('posPanels.rightBill.dueAmount', { amount: dueRupeesValue != null ? ` ${formatCurrency(dueRupeesValue, currency)}` : '' })}
            </span>
          )}
        </div>
        )}

        {orderId == null ? (
        <div className="p-2 border-t shrink-0">
          <button type="button" aria-disabled={!canCreate || creating} disabled={!canCreate || creating} onClick={onCreate} aria-busy={creating} title={t('posPanels.rightBill.saveOrderTitle')} className="w-full h-12 min-h-[48px] rounded-xl bg-[var(--pos-accent,#b91c1c)] text-white text-sm font-black disabled:opacity-50">
            {creating ? t('posPanels.rightBill.creatingOrder') : t('posPanels.rightBill.save')}
          </button>
        </div>
        ) : (
        <div className="relative border-t shrink-0">
        <div className="flex items-center gap-1 overflow-x-auto p-2" role="group" aria-label={t('posPanels.rightBill.billActions')}>
          <button type="button" disabled aria-disabled={true} title={t('posPanels.rightBill.orderSavedTitle')} className="h-11 min-h-[44px] px-3 rounded-lg bg-zinc-100 border border-zinc-500 text-zinc-500 text-xs font-bold shrink-0 disabled:opacity-60">
            {t('posPanels.rightBill.save')}
          </button>
          <button type="button" onClick={onSavePrint} title={t('posPanels.rightBill.savePrintTitle')} className="h-11 min-h-[44px] px-3 rounded-lg bg-[var(--pos-accent,#b91c1c)] text-white text-xs font-bold shrink-0 disabled:opacity-50">
            {t('posPanels.rightBill.savePrint')}
          </button>
          <button type="button" onClick={onReceipt} title={t('posPanels.rightBill.receiptTitle')} className="h-11 min-h-[44px] px-3 rounded-lg bg-white border-2 border-zinc-500 text-zinc-700 text-xs font-bold shrink-0 disabled:opacity-50">
            {t('posPanels.rightBill.receipt')}
          </button>
          <button type="button" disabled aria-disabled={true} onClick={handleKot} title={kotEnabled ? t('posPanels.rightBill.kotNotWiredTitle') : t('posPanels.rightBill.enableKotTitle')} className="h-11 min-h-[44px] px-3 rounded-lg bg-zinc-100 border border-zinc-500 text-zinc-500 text-xs font-bold shrink-0 disabled:opacity-70 inline-flex flex-col items-center justify-center leading-none">
            <span>{t('posPanels.rightBill.kot')}</span>
            <span className="text-[10px] font-semibold">{t('posPanels.rightBill.notAvailable')}</span>
          </button>
          {cfg.features?.hold !== false && (
          <button type="button" aria-disabled={!holdable} onClick={onHold} disabled={!holdable} title={!hasOrder ? t('posPanels.rightBill.holdSaveFirstTitle') : (!holdable ? t('posPanels.rightBill.holdNotDraftTitle') : t('posPanels.rightBill.holdTitle'))} className="h-11 min-h-[44px] px-3 rounded-lg bg-amber-600 text-white text-xs font-bold shrink-0 disabled:opacity-50">
            {t('posPanels.rightBill.hold')}
          </button>
          )}
        </div>
        <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-white to-transparent" />
        </div>
        )}

        <Modal open={bogoOpen} onClose={() => setBogoOpen(false)} title={t('posPanels.rightBill.bogoModalTitle')} size="sm">
          <div className="space-y-3">
            <p className="text-xs text-zinc-500">{t('posPanels.rightBill.bogoChooseHint')}</p>
            <DiscountList
              busy={bogoBusy}
              onPick={applyBogo}
              onRemove={order && order.discount > 0 ? removeBogo : null}
              currencySymbol={currency}
            />
          </div>
        </Modal>
      </div>
    </div>
  );
}
