import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { adminFetch, getAdminKey, setAdminKey, ADMIN_KEY_CHANGED_EVENT } from '../services/api';
import { isDesktopApp } from '../lib/desktop';
import {
  posApi,
  getPosOutletId,
  setPosOutletId,
  toPaise,
  posErrorMessage,
  type PosOrder,
  type PosOrderType,
} from '../services/posService';
import PosAuthGate from '../components/pos/PosAuthGate';
import PosHeader from '../components/pos/PosHeader';
import MenuPanel from '../components/pos/MenuPanel';
import HoldDrawer from '../components/pos/HoldDrawer';
import { usePosConfig } from '../hooks/usePosConfig';
import ConfirmDialog from '../components/ui/ConfirmDialog';
import CategoryColumn from '../components/pos/CategoryColumn';
import RightBill from '../components/pos/RightBill';
import { useToast } from '../context/ToastContext';
import ReceiptModal from '../components/pos/ReceiptModal';
import { extractReceiptHtml, wrapPrintDocument } from '../components/pos/printDocument';
import type { CartLine, CustomerInfo, HeldOrder, RecordedPayment } from '../components/pos/types';
import { enqueueOp, flushOutbox, getDeviceToken, pairDevice, pendingOps } from '../services/posSync';
import { useTranslation } from '../context/i18n/useTranslation';
import { OfflineQueueIndicator } from '../components/pos/OfflineQueueIndicator';

type PendingConfirm =
  | { kind: 'outlet'; id: number | null }
  | { kind: 'new-sale' }
  | { kind: 'cancel' }
  | { kind: 'remove'; key: string; name: string }
  | { kind: 'clear'; count: number }
  | null;

const PAYMENTS_KEY = (orderId: number): string => `ocp_pos_payments:${orderId}`;

function loadJSON<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? ((JSON.parse(raw) as T) ?? fallback) : fallback;
  } catch {
    return fallback;
  }
}
function saveJSON(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export default function POS() {
  const [authed, setAuthed] = useState(() => getAdminKey().length > 0);
  // Idle auto-lock for web/PWA tills. The desktop app auto-restores its
  // install key on mount, so locking there would instantly re-auth.
  const isDesktop = isDesktopApp();
  // Follow key changes made elsewhere (sign-out, 401 handling) so POS doesn't
  // stay "authed" against a key that no longer exists.
  useEffect(() => {
    const onKeyChanged = (e: Event) => {
      if (((e as CustomEvent).detail as string | undefined) === '') setAuthed(false);
    };
    window.addEventListener(ADMIN_KEY_CHANGED_EVENT, onKeyChanged);
    return () => window.removeEventListener(ADMIN_KEY_CHANGED_EVENT, onKeyChanged);
  }, []);
  const lastActivityRef = useRef(0);
  useEffect(() => {
    if (!authed || isDesktop) return;
    lastActivityRef.current = Date.now();
    const IDLE_LOCK_MS = 15 * 60 * 1000;
    const bump = () => { lastActivityRef.current = Date.now(); };
    const events: (keyof WindowEventMap)[] = ['pointerdown', 'keydown', 'touchstart'];
    events.forEach((e) => window.addEventListener(e, bump, { passive: true }));
    const timer = setInterval(() => {
      if (Date.now() - lastActivityRef.current >= IDLE_LOCK_MS) {
        try { setAdminKey(''); } catch {}
        setAuthed(false);
      }
    }, 30_000);
    return () => {
      events.forEach((e) => window.removeEventListener(e, bump));
      clearInterval(timer);
    };
  }, [authed, isDesktop]);
  const heldKey = (id: number | null) => `ocp_pos_held:${id ?? 'default'}`;
  const orderKey = (id: number | null) => `ocp_pos_order:${id ?? 'default'}`;
  const [outletId, setOutletId] = useState<number | null>(() => getPosOutletId());
  const [cart, setCart] = useState<CartLine[]>([]);
  const [orderType, setOrderType] = useState<PosOrderType>('dine_in');
  const [tableId, setTableId] = useState(0);
  const [orderId, setOrderId] = useState<number | null>(() => loadJSON<number | null>(orderKey(getPosOutletId()), null));
  const [held, setHeld] = useState<HeldOrder[]>(() => loadJSON<HeldOrder[]>(heldKey(getPosOutletId()), []));
  const [payments, setPayments] = useState<RecordedPayment[]>([]);
  const [duePaise, setDuePaise] = useState<number | null>(null);
  const [overpaidPaise, setOverpaidPaise] = useState(0);
  const [ledgerReady, setLedgerReady] = useState(true);
  const [creating, setCreating] = useState(false);
  const [holding, setHolding] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [resumingId, setResumingId] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [holdOpen, setHoldOpen] = useState(false);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm>(null);
  const toast = useToast();
  const { t } = useTranslation();
  // Last-added cart line: drives toast-adjacent highlight + scroll-into-view.
  const [lastAddedKey, setLastAddedKey] = useState<string | null>(null);
  const [pulseKey, setPulseKey] = useState<string | null>(null);
  const lineRefs = useRef(new Map<string, HTMLDivElement>());
  const saleGenRef = useRef(0); // incremented on resetSale/outlet switch; ignores stale async results
  const createKeyRef = useRef<string | null>(null); // stable idempotency key per sale
  const creatingRef = useRef(false); // synchronous double-submit guard
  const queryClient = useQueryClient();

  // Customer / extra billing state
  const [customer, setCustomer] = useState<CustomerInfo>({ phone: '', name: '', address: '', locality: '' });
  const [containerCharge, setContainerCharge] = useState(0);
  const [tip, setTip] = useState(0);
  const [isComplimentary, setIsComplimentary] = useState(false);
  const [isAdvance, setIsAdvance] = useState(false);
  const [advanceAt, setAdvanceAt] = useState('');
  const [guestCount, setGuestCount] = useState(1);
  const [selectedCategory, setSelectedCategory] = useState<string>('all');

  // Offline sync state
  const [deviceToken, setDeviceTokenState] = useState<string>(() => getDeviceToken());
  const [paired, setPaired] = useState<boolean>(() => Boolean(getDeviceToken()));
  const offlineOpCount = pendingOps().length;
  const [offlineNotice, setOfflineNotice] = useState<string | null>(null);

  const [online, setOnline] = useState(true);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);

    // Warn before navigating away with an unsaved cart.
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (cart.length > 0 || orderId != null) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [cart.length, orderId]);

  // Flush queued offline ops when connectivity returns.
  useEffect(() => {
    if (!online || !deviceToken) return;
    let flushed = false;
    const flush = async () => {
      if (flushed) return;
      flushed = true;
      try {
        const results = await flushOutbox();
        const applied = results.filter((r) => r.status === 'applied').length;
        const rejected = results.filter((r) => r.status === 'rejected').length;
        setOfflineNotice(
          applied > 0
            ? `Synced ${applied} offline operation${applied > 1 ? 's' : ''}.`
            : rejected > 0
              ? `${rejected} offline operation${rejected > 1 ? 's' : ''} could not be applied.`
              : null,
        );
      } catch (e) {
        setOfflineNotice(`Sync flush failed: ${(e as Error).message}`);
      }
    };
    flush();
    const interval = setInterval(flush, 10_000);
    return () => clearInterval(interval);
  }, [online, deviceToken]);

  // Pair device if no token yet (one-time setup for offline mode).
  useEffect(() => {
    if (deviceToken) return;
    (async () => {
      try {
        const code = sessionStorage.getItem('ocp_pos_pair_code');
        if (!code) return; // No pairing code available — offline queue disabled
        await pairDevice(code, `POS-${outletId ?? 'default'}`);
        const token = getDeviceToken();
        setDeviceTokenState(token);
        setPaired(true);
        sessionStorage.removeItem('ocp_pos_pair_code');
        setOfflineNotice('Device paired — offline mode enabled.');
      } catch {
        // Pairing failed — offline mode unavailable, user must pair from Admin → Devices
      }
    })();
  }, [deviceToken, outletId]);

  const roleQuery = useQuery({
    queryKey: ['pos-role'],
    queryFn: () => adminFetch<{ role?: string; name?: string; user?: { role?: string; name?: string } }>('/admin/me'),
    enabled: authed,
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });
  // /admin/me returns { id, name, role, ... }; keep the whole object and derive.
  // Default to NO capabilities while loading/failed; server still enforces,
  // but don't show Pay/Discount/Cancel/Refund/Table to an unverified caller.
  const role = roleQuery.data?.role ?? roleQuery.data?.user?.role ?? '';
  const operatorName = roleQuery.data?.name ?? roleQuery.data?.user?.name ?? '';
  const _canRefund = ['owner', 'manager'].includes(role);
const canPay = ['owner', 'manager', 'cashier'].includes(role);
const canDiscount = ['owner', 'manager'].includes(role);
const canCancel = ['owner', 'manager'].includes(role);
const canManageTables = ['owner', 'manager'].includes(role);
  const outletsQuery = useQuery({ queryKey: ['pos-outlets-name'], queryFn: posApi.getOutlets, enabled: authed, staleTime: 60_000 });
  const outletName = outletsQuery.data?.find(o => o.id === outletId)?.name ?? null;
  const { config, isFallback, error: configError, currencySymbol: posCurrencySymbol } = usePosConfig();
  const activeOrderTypes = useMemo(() => config.order_types.filter(o => o.active), [config.order_types]);
  // Sync container default from config (once, when config loads, if not dirty).
  // Adjusted during render (React's documented pattern) instead of an effect.
  if (config.charges.container_default !== containerCharge && cart.length === 0 && orderId == null) {
    setContainerCharge(config.charges.container_default);
  }
  // Apply POS accent token reactively
  useEffect(() => {
    const root = document.querySelector('.pos') as HTMLElement | null;
    if (root && config.ui.pos_accent) {
      root.style.setProperty('--pos-accent', config.ui.pos_accent);
      root.style.setProperty('--pos-accent-hover', config.ui.pos_accent);
    }
  }, [config.ui.pos_accent]);
  // Keep orderType in sync with config's active order types (during render).
  if (activeOrderTypes.length && !activeOrderTypes.find(o => o.key === orderType)) {
    const first = activeOrderTypes[0]?.key as PosOrderType | undefined;
    if (first) setOrderType(first);
  }

  // Load the per-outlet held orders / current order when the outlet changes,
  // adjusted during render instead of from an effect.
  const [outletSnapshot, setOutletSnapshot] = useState(outletId);
  if (outletSnapshot !== outletId) {
    setOutletSnapshot(outletId);
    setHeld(loadJSON<HeldOrder[]>(heldKey(outletId), []));
    setOrderId(loadJSON<number | null>(orderKey(outletId), null));
  }
  useEffect(() => { saveJSON(heldKey(outletId), held); }, [outletId, held]);
  useEffect(() => { if (orderId != null) saveJSON(orderKey(outletId), orderId); }, [orderId, outletId]);
  // Authoritative payment state comes from the server ledger, never from
  // local arithmetic. localStorage is recovery only, overwritten on resync.
  const orderIdRef = useRef<number | null>(orderId);
  useEffect(() => { orderIdRef.current = orderId; }, [orderId]);
  const ledgerReqRef = useRef(0);
  const resyncLedger = useCallback(async (id: number) => {
    const req = ++ledgerReqRef.current;
    try {
      const ledger = await posApi.getLedger(id);
      // Ignore stale responses: another order may have become current, or a
      // newer resync was issued.
      if (req !== ledgerReqRef.current || orderIdRef.current !== id) return null;
      const mapped: RecordedPayment[] = (ledger.payments ?? []).map((p) => ({
        paymentId: p.id, method: p.method, amountPaise: p.amount_paise,
        reference: p.reference ?? '', replayed: false, at: p.created_at,
      }));
      setPayments(mapped);
      setDuePaise(ledger.due_paise);
      setOverpaidPaise(ledger.overpaid_paise);
      setLedgerReady(true);
      return ledger;
    } catch (e) {
      if (req !== ledgerReqRef.current || orderIdRef.current !== id) return null;
      setLedgerReady(false);
      setNotice(posErrorMessage(e as Error).message);
      return null;
    }
  }, []);
  // Recover persisted payment state when the order changes (adjusted during
  // render), then resync with the server ledger from an effect.
  const [ledgerOrderId, setLedgerOrderId] = useState<number | null | undefined>(undefined);
  if (ledgerOrderId !== orderId) {
    setLedgerOrderId(orderId);
    if (orderId == null) {
      setPayments([]); setDuePaise(null); setOverpaidPaise(0); setLedgerReady(true);
    } else {
      const saved = loadJSON<{ due: number | null; overpaid: number; payments: RecordedPayment[] }>(PAYMENTS_KEY(orderId), { due: null, overpaid: 0, payments: [] });
      setPayments(saved.payments); setDuePaise(saved.due ?? null); setOverpaidPaise(saved.overpaid ?? 0);
      setLedgerReady(false);
    }
  }
  useEffect(() => {
    if (orderId == null) return;
    // Defer the network call out of the commit phase: resyncLedger applies
    // server state, which should never happen synchronously inside an effect.
    const t = setTimeout(() => void resyncLedger(orderId), 0);
    return () => clearTimeout(t);
  }, [orderId, resyncLedger]);
  useEffect(() => { if (orderId != null) saveJSON(PAYMENTS_KEY(orderId), { due: duePaise, overpaid: overpaidPaise, payments }); }, [orderId, duePaise, overpaidPaise, payments]);

  const resetSale = useCallback(() => {
    // Hardening: clear both order and ledger together (P0 leak fix)
    // Bump generation so an in-flight createOrder result can't wipe this new sale.
    saleGenRef.current++;
    const prevOrderId = orderId;
    setCart([]); setOrderType('dine_in'); setTableId(0); setOrderId(null); setPayments([]); setDuePaise(null); setOverpaidPaise(0); setLedgerReady(true);
    setCustomer({ phone: '', name: '', address: '', locality: '' }); setContainerCharge(0); setTip(0); setIsComplimentary(false); setIsAdvance(false); setAdvanceAt(''); setGuestCount(1); setNotice(null);
    try {
      localStorage.removeItem(`ocp_pos_order:${outletId ?? 'default'}`);
      if (prevOrderId != null) localStorage.removeItem(PAYMENTS_KEY(prevOrderId));
    } catch {}
  }, [outletId, orderId]);

  const openOrder = useCallback((id: number, totalRupees: number) => {
    setOrderId(id); setPayments([]); setDuePaise(toPaise(totalRupees)); setOverpaidPaise(0); setLedgerReady(true); queryClient.invalidateQueries({ queryKey: ['pos-tables'] });
  }, [queryClient]);

  const addLine = useCallback((line: Omit<CartLine, 'key'>) => {
    // addon-aware key: size|crust|sorted addon ids (server is price authority, frontend key is dedupe only)
    const addonKey = (line.addons ?? []).map(a => `${a.group_id}:${a.menu_item_id}`).sort().join(',');
    const key = `${line.menuItemID}|${line.size}|${line.crust}|${addonKey}`;
    // Pure updater; side effects (notice) outside, not inside setCart.
    let noticeMsg: string | null = null;
    setCart((prev) => {
      const found = prev.find((l) => l.key === key);
      if (found) {
        const nextQty = Math.min(20, found.quantity + line.quantity);
        if (nextQty === 20 && found.quantity === 20) noticeMsg = 'Maximum quantity 20 reached.';
        return prev.map((l) => (l.key === key ? { ...l, quantity: nextQty } : l));
      }
      if (line.quantity > 20) noticeMsg = 'Quantity capped at 20.';
      return [...prev, { ...line, key, quantity: Math.min(20, line.quantity), addons: line.addons } as CartLine];
    });
    setNotice(noticeMsg);
    // Confirmation feedback: toast + highlight + scroll. No cart/pricing/order change.
    setLastAddedKey(key);
    setPulseKey(key);
    toast.push({
      type: 'success',
      title: `${Math.min(20, line.quantity)}× ${line.name} added`,
      action: {
        label: 'View bill',
        onClick: () => document.getElementById('pos-bill')?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' }),
      },
    });
  }, [toast]);

  // Scroll the newly added bill line into view inside the bill list.
  useEffect(() => {
    if (lastAddedKey == null) return;
    const t = requestAnimationFrame(() => {
      lineRefs.current.get(lastAddedKey)?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'nearest' });
    });
    return () => cancelAnimationFrame(t);
  }, [cart, lastAddedKey]);

  // Clear the highlight pulse shortly after render.
  useEffect(() => {
    if (pulseKey == null) return;
    const t = setTimeout(() => setPulseKey(null), 1600);
    return () => clearTimeout(t);
  }, [pulseKey]);

  const createOrder = async () => {
    if (cart.length === 0) return;
    if (creating || creatingRef.current) return; // synchronous double-submit guard
    // Basic customer validation for hardening (defer required enforcement to PR4, but warn)
    if (orderType === 'delivery' && !customer.phone.trim()) {
      setFatal('Delivery requires phone number.');
      return;
    }
    if (orderType === 'dine_in' && tableId === 0) {
      setFatal('Dine-in requires table selection.');
      return;
    }
    // Enforce server-defined required customer fields (POS customer_fields).
    const cf = (config as { customer_fields?: Record<string, { required?: boolean }> }).customer_fields ?? {};
    for (const key of ['name', 'phone', 'address', 'locality'] as const) {
      if (cf[key]?.required && !customer[key].trim()) {
        setFatal(`Required field missing: ${key}.`);
        return;
      }
    }
    const gen = saleGenRef.current; // capture; if a new sale starts, ignore this result
    // Stable idempotency key for this sale; reused on retry, reset on success.
    if (createKeyRef.current == null) createKeyRef.current = `pos-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const createKey = createKeyRef.current;
    creatingRef.current = true;
    setCreating(true); setFatal(null);
    try {
      const created = await posApi.createOrder(
        cart.map((l) => ({ menuItemID: l.menuItemID, size: l.size, crust: l.crust, quantity: l.quantity, addons: (l.addons ?? []).map(a => ({ group_id: a.group_id, menu_item_id: a.menu_item_id })) })),
        orderType === 'dine_in' ? tableId : 0,
        orderType,
        {
          customer_phone: customer.phone,
          customer_name: customer.name,
          address: customer.address,
          locality: customer.locality,
          guest_count: Math.max(1, Math.min(50, guestCount)),
          container_charge: Math.max(0, containerCharge),
          tip_amount: Math.max(0, tip),
          is_complimentary: isComplimentary,
          advance_at: isAdvance ? advanceAt : '',
        },
        createKey,
      );
      createKeyRef.current = null; // reset only after success
      // If a new sale started while we were awaiting, don't clobber it.
      if (gen !== saleGenRef.current) return;
      // POS orchestrates lifecycle: create (draft) → confirm (confirmed).
      // Payment and completion stay separate services; confirm here so
      // Pay/Complete work without a manual hold→resume loop.
      // Confirmation failures surface explicitly: never pretend confirmed.
      try {
        await posApi.confirmOrder(created.id);
      } catch (e) {
        if (gen !== saleGenRef.current) return;
        const { status, message } = posErrorMessage(e);
        setCart([]); setTableId(0); openOrder(created.id, created.total);
        setFatal(`Order #${created.order_number} created but confirm failed (${status ?? 'error'}): ${message}. Pay/complete may be blocked until confirmed.`);
        return;
      }
      if (gen !== saleGenRef.current) return;
      setCart([]); setTableId(0); openOrder(created.id, created.total);
    setNotice(t('pos.orderConfirmed', { number: created.order_number }));
    } catch (e) {
      const { status, message } = posErrorMessage(e);
      // Network error (bot unreachable): queue order for offline sync
      if (!status && deviceToken) {
        const op = enqueueOp('order.create', {
          items: cart.map((l) => ({
            menuItemID: l.menuItemID,
            size: l.size,
            crust: l.crust,
            quantity: l.quantity,
            addons: (l.addons ?? []).map(a => ({ group_id: a.group_id, menu_item_id: a.menu_item_id })),
          })),
          table_id: orderType === 'dine_in' ? tableId : 0,
          source: 'pos',
          order_type: orderType,
          customer_phone: customer.phone,
          customer_name: customer.name,
          address: customer.address,
          locality: customer.locality,
          guest_count: Math.max(1, Math.min(50, guestCount)),
          container_charge: Math.max(0, containerCharge),
          tip_amount: Math.max(0, tip),
          is_complimentary: isComplimentary,
          advance_at: isAdvance ? advanceAt : '',
          idempotency_key: createKey,
        });
        // Clear cart and set a temporary order id so UI can proceed offline.
        const tempOrderId = -Date.now();
        setOrderId(tempOrderId);
        setPayments([]);
        setDuePaise(null);
        setOverpaidPaise(0);
        setLedgerReady(true);
        setCart([]);
        setTableId(0);
        setOfflineNotice(`Order queued for offline sync (op ${op.op_id.slice(0, 8)}). Will sync when back online.`);
        setNotice(`Order queued offline — ${offlineOpCount + 1} pending sync.`);
        return;
      }
      setFatal(status === 403 ? 'Your role cannot create orders.' : message);
    } finally { creatingRef.current = false; setCreating(false); }
  };

  const doOutletSwitch = useCallback((id: number | null) => {
    if (creating) return; // don't switch outlets while a sale is being created
    saleGenRef.current++; // invalidate any in-flight create result
    setPosOutletId(id); setOutletId(id); resetSale(); queryClient.invalidateQueries({ queryKey: ['pos-menu'] }); queryClient.invalidateQueries({ queryKey: ['pos-tables'] }); queryClient.invalidateQueries({ queryKey: ['pos-categories'] });
  }, [queryClient, resetSale, creating]);

  const doCancelOrder = useCallback(async () => {
    if (orderId == null) return;
    setCancelling(true);
    try { await posApi.cancelOrder(orderId); resetSale(); setNotice(t('pos.orderCancelled')); }
    catch (e) { setNotice(posErrorMessage(e as Error).message); }
    finally { setCancelling(false); }
  }, [orderId, resetSale, t]);

  const confirmingRef = useRef(false);
  const executePendingConfirm = useCallback(async () => {
    if (confirmingRef.current) return;
    const pc = pendingConfirm;
    if (!pc) return;
    confirmingRef.current = true;
    setPendingConfirm(null);
    try {
      if (pc.kind === 'outlet') doOutletSwitch(pc.id);
      else if (pc.kind === 'new-sale') resetSale();
      else if (pc.kind === 'cancel') await doCancelOrder();
      else if (pc.kind === 'remove') setCart((p: CartLine[]) => p.filter(l => l.key !== pc.key));
      else if (pc.kind === 'clear') setCart([]);
    } finally {
      confirmingRef.current = false;
    }
  }, [pendingConfirm, doOutletSwitch, resetSale, doCancelOrder]);

  const confirmCopy: { title: string; message: string; confirmLabel: string; danger: boolean } = pendingConfirm == null
    ? { title: '', message: '', confirmLabel: 'Confirm', danger: false }
    : pendingConfirm.kind === 'outlet'
      ? { title: 'Switch outlet?', message: 'Current sale will be cleared.', confirmLabel: 'Switch', danger: true }
      : pendingConfirm.kind === 'new-sale'
        ? { title: 'Start new sale?', message: 'This will clear the current cart and inputs.', confirmLabel: 'New sale', danger: true }
        : pendingConfirm.kind === 'cancel'
          ? { title: 'Cancel this order?', message: 'The order will be cancelled. This cannot be undone.', confirmLabel: 'Cancel order', danger: true }
          : pendingConfirm.kind === 'remove'
            ? { title: `Remove ${pendingConfirm.name}?`, message: 'The item will be removed from the cart.', confirmLabel: 'Remove', danger: true }
            : { title: `Clear ${pendingConfirm.count} item(s)?`, message: 'The cart will be emptied.', confirmLabel: 'Clear', danger: true };

  const header = useMemo(() => (
    <PosHeader
      outletId={outletId}
      onOutlet={(id) => {
        if (cart.length > 0 || orderId != null) { setPendingConfirm({ kind: 'outlet', id }); return; }
        doOutletSwitch(id);
      }}
      operator={operatorName}
      role={role}
      heldCount={held.length}
      onNewSale={() => {
        if (cart.length > 0 || orderId != null) { setPendingConfirm({ kind: 'new-sale' }); return; }
        resetSale();
      }}
      onHeld={() => setHoldOpen(true)}
      onLock={() => { try { sessionStorage.setItem('ocp_pos_locked', '1'); setAdminKey(''); } catch {} setAuthed(false); }}
      online={online}
      offlineOpCount={offlineOpCount}
      paired={paired}
      billNo={orderId ? `#${orderId}` : null}
      kotNo={null}
      headerTitle={config.ui.header_title}
    />
  ), [outletId, operatorName, role, held.length, cart.length, orderId, resetSale, doOutletSwitch, online, config.ui.header_title, offlineOpCount, paired]);

  const orderQuery = useQuery({
    queryKey: ['pos-order', orderId],
    queryFn: () => posApi.getOrder(orderId as number),
    enabled: authed && orderId != null,
    staleTime: 5 * 1000,
    retry: 1,
  });
  const order: PosOrder | undefined = orderQuery.data;

  // Sync local form state from the authoritative server order when it loads /
  // refreshes (don't clobber in-progress edits on a brand-new sale). Adjusted
  // during render; react-query's structural sharing keeps the identity stable
  // when the data is unchanged, so a refetch of the same order does nothing.
  const [syncedOrder, setSyncedOrder] = useState<PosOrder | undefined>(undefined);
  if (order != null && order !== syncedOrder) {
    setSyncedOrder(order);
    if (order.order_type) setOrderType(order.order_type as PosOrderType);
    if (order.table_id != null) setTableId(order.table_id ?? 0);
    if (order.guest_count != null) setGuestCount(order.guest_count);
    setCustomer({
      phone: order.customer_phone ?? '',
      name: order.customer_name ?? '',
      address: (order as unknown as { address?: string }).address ?? '',
      locality: (order as unknown as { landmark?: string }).landmark ?? '',
    });
    if (order.container_charge != null) setContainerCharge(order.container_charge);
    if (order.tip_amount != null) setTip(order.tip_amount);
    setIsComplimentary(order.is_complimentary === true);
    if (order.advance_at) { setIsAdvance(true); setAdvanceAt(order.advance_at.slice(0, 16)); }
  }
  // Stale persisted order (e.g. saved against a different database):
  // a 404 means the order is gone, so drop the id and start fresh
  // instead of refetching a ghost on every load.
  const staleOrderId = orderId != null && orderQuery.error != null && posErrorMessage(orderQuery.error as Error).status === 404 ? orderId : null;
  const [droppedOrderId, setDroppedOrderId] = useState<number | null>(null);
  if (staleOrderId != null && droppedOrderId !== staleOrderId) {
    setDroppedOrderId(staleOrderId);
    setOrderId(null);
    setNotice(t('pos.orderNoLongerExists'));
  }
  useEffect(() => {
    if (droppedOrderId == null) return;
    try {
      localStorage.removeItem(orderKey(outletId));
      localStorage.removeItem(PAYMENTS_KEY(droppedOrderId));
    } catch { /* ignore */ }
  }, [droppedOrderId, outletId]);
  const serverHeldQuery = useQuery({
    queryKey: ['pos-held', outletId],
    queryFn: () => posApi.getHeldOrders(),
    enabled: authed && holdOpen,
    staleTime: 10_000,
    retry: 1,
  });
  const serverHeld = serverHeldQuery.data ?? [];

  if (!authed) return <PosAuthGate onAuthed={() => setAuthed(true)} />;
  return (
    <div className="pos min-h-screen bg-[var(--pos-panel)] flex flex-col">
      <a href="#pos-main" className="sr-only focus:not-sr-only focus:absolute focus:z-[70] focus:px-4 focus:py-2 focus:bg-zinc-900 focus:text-white focus:rounded-xl focus:m-2">
        Skip to menu
      </a>
      {header}
      <OfflineQueueIndicator />
      {offlineNotice && (
        <div role="alert" className="mx-auto w-full max-w-[1600px] px-2 pt-2">
          <div className="rounded-xl border border-orange-300 bg-orange-50 px-3 py-2 text-xs font-semibold text-orange-800">
            {offlineNotice}
          </div>
        </div>
      )}
      {isFallback && (
        <div role="alert" className="mx-auto w-full max-w-[1600px] px-2 pt-2">
          <div className="rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800">
            POS configuration unavailable — showing development defaults. {configError ?? 'Complete setup to configure this register.'}
          </div>
        </div>
      )}
      <main id="pos-main" className="mx-auto w-full max-w-[1600px] flex-1 p-2 gap-2 grid grid-cols-1 md:grid-cols-[200px_1fr] lg:grid-cols-[220px_minmax(0,1fr)_340px] xl:grid-cols-[220px_minmax(0,1fr)_400px] items-start">
        {/* LEFT - Categories vertical (md+; tabs below md/lg breakpoint) */}
        <div className="hidden md:flex md:flex-col rounded-xl border border-[var(--pos-border)] bg-white overflow-hidden md:max-h-[calc(100dvh-72px)] md:sticky md:top-[66px]">
          <div className="h-9 px-3 flex items-center bg-zinc-900 text-white text-xs font-bold tracking-wider">CATEGORIES</div>
          <div className="flex-1 overflow-y-auto min-h-0">
            <CategoryColumn selected={selectedCategory} onSelect={setSelectedCategory} />
          </div>
        </div>
        {/* MIDDLE - Menu grid */}
        <div className="rounded-xl border border-[var(--pos-border)] bg-white p-3 flex flex-col min-h-0 md:max-h-[calc(100dvh-72px)] md:overflow-hidden">
          <MenuPanel onAdd={addLine} outletId={outletId} cart={cart} onQty={(k: string,d: number)=> setCart((p: CartLine[])=>p.map(l=>l.key===k?{...l,quantity:Math.max(1, Math.min(20, l.quantity+d))}:l).filter(l=>l.quantity>0))} selectedCategory={selectedCategory} onSelectCategory={setSelectedCategory} />
        </div>
        {/* Bill anchor — navigation only, no pricing (visible below lg where bill sits under menu) */}
        <a href="#pos-bill" className="md:col-span-2 lg:hidden rounded-xl border border-[var(--pos-border)] bg-zinc-900 text-white text-sm font-bold text-center py-3 min-h-[44px] flex items-center justify-center gap-2">
          Go to bill ↓
        </a>
        {/* RIGHT - Bill (below on <lg, sticky third column at lg+) */}
        <div id="pos-bill" className="@container rounded-xl border border-[var(--pos-border)] bg-white overflow-hidden flex flex-col min-h-0 md:col-span-2 lg:col-span-1 lg:h-[calc(100dvh-72px)] lg:sticky lg:top-[66px] scroll-mt-[72px]">
          <RightBill
            config={config}
            activeOrderTypes={activeOrderTypes}
            orderType={orderType} onOrderType={(t: PosOrderType)=>{setOrderType(t); if(t!=='dine_in') setTableId(0);}}
            tableId={tableId} setTableId={setTableId} guestCount={guestCount} setGuestCount={setGuestCount}
            customer={customer} setCustomer={setCustomer}
            cart={cart} order={order} orderId={orderId}
            containerCharge={containerCharge} setContainerCharge={setContainerCharge}
            tip={tip} setTip={setTip}
            isComplimentary={isComplimentary} setIsComplimentary={setIsComplimentary}
            isAdvance={isAdvance} setIsAdvance={setIsAdvance} advanceAt={advanceAt} setAdvanceAt={setAdvanceAt}
            onQty={(k: string,d: number)=> setCart((p: CartLine[])=>p.map(l=>l.key===k?{...l,quantity:Math.min(20, Math.max(1, l.quantity+d))}:l).filter(l=>l.quantity>0))}
            onCreate={createOrder} creating={creating} canCreate={cart.length>0}
            // checkout props — live CheckoutPanel once the order exists
            payments={payments} duePaise={duePaise ?? (order ? toPaise(order.total) : 0)}
            onPaid={(p: RecordedPayment,due: number,overpaid: number)=>{setPayments((prev: RecordedPayment[])=>[...prev.filter(x=>x.paymentId!==p.paymentId),p]); setDuePaise(due); setOverpaidPaise(overpaid);}}
            onCompleted={()=>{queryClient.invalidateQueries({queryKey:['pos-order',orderId]}); setReceiptOpen(true);}}
            overpaidPaise={overpaidPaise} ledgerReady={ledgerReady} onResyncLedger={resyncLedger}
            onHold={async()=>{ if(holding||orderId==null) return; setHolding(true); try{await posApi.holdOrder(orderId); const d=await posApi.getOrder(orderId); setHeld((prev: HeldOrder[])=>[{id:d.id,orderNumber:d.order_number,total:d.total,at:new Date().toISOString()},...prev].slice(0,20)); resetSale(); setNotice(`Order #${d.order_number} held.`);}catch(e){setNotice(posErrorMessage(e as Error).message);}finally{setHolding(false);}}}
            onCancel={async()=>{ if(orderId==null||cancelling) return; setPendingConfirm({ kind: 'cancel' }); }}
            onModify={()=>{ setNotice('To change items, cancel this order and start a new sale.'); }}
            onReceipt={()=>setReceiptOpen(true)}
            onSavePrint={()=>{ setReceiptOpen(true); const el=(window as unknown as {electron?:{printReceipt?:(html:string,options?:{silent?:boolean;printBackground?:boolean})=>Promise<{ok:boolean;error?:string}>}}).electron; if(el?.printReceipt){ setTimeout(()=>{ const orderHtml = wrapPrintDocument(extractReceiptHtml(document), 'Receipt'); el.printReceipt!(orderHtml, { silent: true, printBackground: true }).then((r)=>{ if(r && r.ok===false) toast.push({type:'error',title:'Print failed',message:r.error||'Could not print receipt'}); }).catch((e)=>toast.push({type:'error',title:'Print failed',message:(e as Error).message})); }, 250); } else { setTimeout(()=>window.print(), 450); } }}
            onRequestRemove={(key: string, name: string)=> setPendingConfirm({ kind: 'remove', key, name })}
            onRequestClear={(count: number)=> setPendingConfirm({ kind: 'clear', count })}
            canPay={canPay} canDiscount={canDiscount} canCancel={canCancel && !cancelling} canManageTables={canManageTables}
            lineRefs={lineRefs} pulseKey={pulseKey}
            fatal={fatal} setFatal={setFatal} notice={notice}
          />
        </div>
      </main>
      <HoldDrawer open={holdOpen} onClose={()=>setHoldOpen(false)} held={[...serverHeld.map(s => ({ id: s.id, orderNumber: s.order_number, total: s.total, at: s.created_at })), ...held.filter(l => !serverHeld.some(s => s.id === l.id))].slice(0,20)} orderTypes={{}} onResume={async(h: HeldOrder)=>{ setResumingId(h.id); try{await posApi.resumeOrder(h.id); setHeld((prev: HeldOrder[])=>prev.filter(x=>x.id!==h.id)); setHoldOpen(false); const r=await posApi.getOrder(h.id); openOrder(r.id,r.total); setNotice(`Order #${r.order_number} resumed.`);}catch(e){setNotice(posErrorMessage(e as Error).message); void serverHeldQuery.refetch();}finally{setResumingId(null);}}} resumingId={resumingId} currencySymbol={posCurrencySymbol} />
      <ReceiptModal open={receiptOpen} onClose={()=>setReceiptOpen(false)} order={order ?? null} payments={payments} canRefund={role==='owner'||role==='manager'} outletName={outletName ?? 'Outlet'} onNewSale={resetSale} currencySymbol={posCurrencySymbol} onResyncLedger={resyncLedger} />
      <ConfirmDialog open={pendingConfirm != null} title={confirmCopy.title} message={confirmCopy.message} confirmLabel={confirmCopy.confirmLabel} danger={confirmCopy.danger} onConfirm={() => { void executePendingConfirm(); }} onCancel={() => setPendingConfirm(null)} />
    </div>
  );
}



