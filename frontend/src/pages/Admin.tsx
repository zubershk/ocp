import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Pizza, Clock, Phone, MapPin, RefreshCw, Search, Bell, BellOff, LogOut, MessageCircle,
  PhoneCall, AlertTriangle, ChefHat, CheckCircle2, XCircle, Timer, Printer,
  LayoutGrid, List, TrendingUp, Wallet, Flame, ArrowUpRight, MoreHorizontal, ShieldCheck,
  Activity, IndianRupee,
} from 'lucide-react';
import { adminFetch, getAdminKey, setAdminKey, apiGet, DESKTOP_ADMIN_KEY } from '../services/api';
import { isDesktopApp } from '../lib/desktop';
import { useCountUp } from '../hooks/useCountUp';
import { useRealtime } from '../context/RealtimeContext';
import { useToast } from '../context/ToastContext';
import { playOrderPing } from '../utils/adminSound';
import { isPendingG } from '../utils/keyboard';
import HoldButton from '../components/ui/HoldButton';
import { Button } from '@/components/shadcn/button';
import { Badge } from '@/components/shadcn/badge';
import { Card, CardContent } from '@/components/shadcn/card';
import { Input } from '@/components/shadcn/input';
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/shadcn/table';
import { Skeleton } from '@/components/shadcn/skeleton';
import { wrapLabel } from '@/lib/utils';

const NEXT_STATUSES: Record<string, { to: string; label: string; primary?: boolean }[]> = {
  placed: [{ to: 'confirmed', label: 'Confirm', primary: true }, { to: 'cancelled', label: 'Cancel' }],
  confirmed: [
    { to: 'out_for_delivery', label: 'Out for delivery', primary: true },
    { to: 'completed', label: 'Picked up' },
    { to: 'cancelled', label: 'Cancel' },
  ],
  // Legacy exits to close pre-simplify rows still in flight.
  preparing: [{ to: 'out_for_delivery', label: 'Out for delivery', primary: true }, { to: 'cancelled', label: 'Cancel' }],
  ready: [{ to: 'out_for_delivery', label: 'Out for delivery', primary: true }, { to: 'completed', label: 'Picked up' }],
  out_for_delivery: [{ to: 'delivered', label: 'Delivered', primary: true }],
};

const STATUS_TABS = [
  { id: 'active', label: 'Active' },
  { id: 'placed', label: 'New' },
  { id: 'confirmed', label: 'Confirmed' },
  { id: 'out_for_delivery', label: 'En route' },
  { id: 'delivered', label: 'Delivered' },
  { id: 'completed', label: 'Completed' },
  { id: 'cancelled', label: 'Cancelled' },
];

const STATUS_META: Record<string, { cls: string; dot: string }> = {
  placed: { cls: 'bg-zinc-50 text-zinc-600 border-zinc-200', dot: 'bg-zinc-400' },
  confirmed: { cls: 'bg-zinc-50 text-zinc-600 border-zinc-200', dot: 'bg-zinc-400' },
  preparing: { cls: 'bg-zinc-50 text-zinc-600 border-zinc-200', dot: 'bg-zinc-400' },
  ready: { cls: 'bg-zinc-50 text-zinc-600 border-zinc-200', dot: 'bg-zinc-400' },
  out_for_delivery: { cls: 'bg-zinc-50 text-zinc-600 border-zinc-200', dot: 'bg-zinc-400' },
  delivered: { cls: 'bg-zinc-50 text-zinc-600 border-zinc-200', dot: 'bg-zinc-400' },
  completed: { cls: 'bg-zinc-50 text-zinc-600 border-zinc-200', dot: 'bg-zinc-400' },
  cancelled: { cls: 'bg-red-50 text-red-700 border-red-200', dot: 'bg-red-500' },
};

interface AdminOrderItem {
  name: string; size?: string; crust?: string; quantity: number; unit_price: number; line_total: number;
  /** Present on combo lines: what was picked inside the combo. */
  combo?: { name: string; size?: string; quantity: number }[];
}
interface AdminOrder {
  id: number; order_number: string; status: string; customer_name: string; customer_phone: string;
  order_type: string; address?: string; landmark?: string; payment_method: string;
  subtotal: number; delivery_fee: number; total: number; created_at: string; items?: AdminOrderItem[]; source?: string;
}

function prettyStatus(s: string) { return s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()); }
function currencySymbolFor(code?: string): string {
  switch ((code || '').toUpperCase()) {
    case 'USD': return '$';
    case 'EUR': return '€';
    case 'GBP': return '£';
    case 'INR': return '₹';
    default: return code ? code : '₹';
  }
}
function timeAgo(iso: string) {
  const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return 'now';
  if (m === 1) return '1m';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}
function minutesSince(iso: string) { return Math.floor((Date.now() - new Date(iso).getTime()) / 60000); }
function isUrgent(o: AdminOrder) {
  const mins = minutesSince(o.created_at);
  if (o.status === 'placed' && mins >= 8) return true;
  if ((o.status === 'confirmed' || o.status === 'preparing') && mins >= 22) return true;
  if (o.status === 'ready' && mins >= 12) return true;
  return false;
}
function isToday(iso: string) {
  const d = new Date(iso); const n = new Date();
  return d.getDate() === n.getDate() && d.getMonth() === n.getMonth() && d.getFullYear() === n.getFullYear();
}

// Desktop app: the main process holds a per-install admin key and injects it
// into requests; the renderer only stores the placeholder. Done at module
// load (idempotent) so `authed` can initialize true without an effect.
const isDesktopAdmin = isDesktopApp();
if (isDesktopAdmin) setAdminKey(DESKTOP_ADMIN_KEY);

export default function Admin() {
  // Palette deep-link: read the handoff once (lazy init instead of a mount
  // effect), then scroll it into view below when it is rendered.
  const [focusOrder] = useState<{ id: number; number: string } | null>(() => {
    try {
      const raw = sessionStorage.getItem('ocp_order_focus');
      if (!raw) return null;
      sessionStorage.removeItem('ocp_order_focus');
      return JSON.parse(raw) as { id: number; number: string };
    } catch { return null; }
  });
  const [keyInput, setKeyInput] = useState('');
  const [authed, setAuthed] = useState(() => isDesktopAdmin || getAdminKey().length > 0);
  const [tab, setTab] = useState('active');
  const [search, setSearch] = useState(focusOrder?.number ?? '');
  const [view, setView] = useState<'board' | 'list'>('board');
  const [soundOn, setSoundOn] = useState(() => { try { return localStorage.getItem('ocp_admin_sound') !== 'off'; } catch { return true; } });
  const [autoRefresh, setAutoRefresh] = useState(() => { try { return localStorage.getItem('ocp_admin_autorefresh') !== 'off'; } catch { return true; } });
  const queryClient = useQueryClient();
  const prevIdsRef = useRef<Set<number>>(new Set());
  const searchRef = useRef<HTMLInputElement>(null);
  const { live, subscribe } = useRealtime();
  const [freshIds, setFreshIds] = useState<Set<number>>(new Set());
  const [selId, setSelId] = useState<number | null>(focusOrder?.id ?? null);
  const [liveMsg, setLiveMsg] = useState('');
  const toast = useToast();

  const [, setTick] = useState(0);
  useEffect(() => { const id = setInterval(() => setTick((n) => n + 1), 30000); return () => clearInterval(id); }, []);
  useEffect(() => { try { localStorage.setItem('ocp_admin_sound', soundOn ? 'on' : 'off'); } catch {} }, [soundOn]);
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      // Ctrl/⌘+K is owned by AdminPalette (opens the command palette). Use /
      // here for search focus so the two handlers don't both fire.
      if (e.key === '/' && !/input|textarea/i.test((e.target as HTMLElement)?.tagName)) { e.preventDefault(); searchRef.current?.focus(); }
    };
    window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h);
  }, []);

  const ordersQuery = useQuery({
    queryKey: ['admin-orders'],
    queryFn: () => adminFetch<AdminOrder[]>('/admin/orders?limit=50'),
    enabled: authed,
    refetchInterval: autoRefresh && !live ? 8000 : false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: 1,
    placeholderData: (prev) => prev,
  });

  // Realtime: instant refresh + pulse + sound on order events.
  // (Kept below printerQuery/printOrderReceipt so the effect captures
  // initialized bindings.)

  const _configQuery = useQuery({
    queryKey: ['admin-config'],
    queryFn: () => adminFetch<{ phone: string }>('/admin/config'),
    enabled: authed,
  });

  const printerQuery = useQuery({
    queryKey: ['admin-printer'],
    queryFn: () => adminFetch<{ printer_config?: { printer_type: string; auto_print: boolean; paper_width: number } }>('/admin/printer/config'),
    enabled: authed,
  });

  const printOrderReceipt = useCallback(async (orderId: number) => {
    try {
      const order = await adminFetch<any>(`/admin/orders/${orderId}`);
      if (!order) return;

      // Fetch printer template config
      let template: any = null;
      try {
        const tmplData = await adminFetch<{ printer_template_config?: any }>('/admin/printer/template/config');
        template = tmplData.printer_template_config;
      } catch {
        // Fall back to default if template fetch fails
      }

      // Fetch restaurant info from admin config
      let restaurantName = 'Restaurant';
      let restaurantAddress = '';
      let currencySymbol = '₹';
      try {
        const cfgData = await adminFetch<{ name?: string; address?: string; currency?: string; currency_symbol?: string }>('/admin/config');
        restaurantName = cfgData?.name || restaurantName;
        restaurantAddress = cfgData?.address || '';
        currencySymbol = cfgData?.currency_symbol || currencySymbolFor(cfgData?.currency) || currencySymbol;
      } catch {
        // Fall back to defaults
      }

      let paperWidth = printerQuery.data?.printer_config?.paper_width || template?.paper_width;
      if (!paperWidth) {
        // The printer query may not have loaded yet; receipts for a 58mm
        // printer would otherwise be clipped at 80mm.
        try {
          const pc = await adminFetch<{ printer_config?: { paper_width: number } }>('/admin/printer/config');
          paperWidth = pc.printer_config?.paper_width;
        } catch { /* keep the fallback */ }
      }
      paperWidth = paperWidth || 80;
      const el = (window as unknown as { electron?: { printReceipt?: (html: string, options?: { silent?: boolean; printBackground?: boolean; deviceName?: string }) => Promise<{ ok: boolean; error?: string }> } }).electron;
      const isDesktop = !!el?.printReceipt;

      // HTML-escape untrusted text before embedding in print HTML.
      const esc = (v: unknown): string =>
        String(v ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');

      // Helper to replace template variables
      const replaceVars = (text: string): string => {
        const items = order.items || [];
        const nameWidth = paperWidth === 58 ? 18 : 28;
        const indent = '  ';
        const itemsList = items.map((it: any) => {
          const name = (it.name || '');
          const price = it.line_total || it.subtotal || 0;
          const qty = it.quantity || 0;
          const lines: string[] = [];
          const safeName = esc(name);
          if (name.length > nameWidth) {
            // Wrap on word boundaries so long dish names are never cut
            // mid-word. `name` is escaped AFTER wrapping (don't break tags).
            const wrapped = wrapLabel(name, nameWidth);
            lines.push(`${esc(wrapped[0]).padEnd(nameWidth)} ${String(qty).padStart(3)} ${currencySymbol}${price.toFixed(2).padStart(7)}`);
            for (const chunk of wrapped.slice(1)) {
              lines.push(`${indent}${esc(chunk)}`);
            }
          } else {
            lines.push(`${safeName.padEnd(nameWidth)} ${String(qty).padStart(3)} ${currencySymbol}${price.toFixed(2).padStart(7)}`);
          }
          // Combo lines are billed at the combo price; list what was
          // picked inside so the kitchen ticket shows the actual items.
          const combo = Array.isArray(it.combo) ? it.combo : [];
          for (const ci of combo) {
            const label = `${ci.quantity} x ${ci.name}${ci.size && ci.size !== 'regular' ? ` (${ci.size})` : ''}`;
            for (const chunk of wrapLabel(label, Math.max(8, nameWidth - indent.length))) {
              lines.push(`${indent}${esc(chunk)}`);
            }
          }
          return lines.join('\n');
        }).join('\n');

        // Use replacement FUNCTIONS so `$&`/`$'`/`$\``/`$1` in values aren't
        // interpreted; HTML-escape untrusted values before insertion.
        return text
          .replace(/\{\{brand_name\}\}/g, () => esc(restaurantName))
          .replace(/\{\{restaurant_address\}\}/g, () => esc(restaurantAddress))
          .replace(/\{\{order_number\}\}/g, () => esc(order.order_number || ''))
          .replace(/\{\{customer_name\}\}/g, () => esc(order.customer_name || ''))
          .replace(/\{\{customer_phone\}\}/g, () => esc(order.customer_phone || ''))
          .replace(/\{\{customer_address\}\}/g, () => esc(order.address || ''))
          .replace(/\{\{customer_landmark\}\}/g, () => esc(order.landmark || ''))
          .replace(/\{\{order_type\}\}/g, () => esc(order.order_type || ''))
          .replace(/\{\{payment_method\}\}/g, () => esc((order.payment_method || '').toUpperCase()))
          .replace(/\{\{status\}\}/g, () => esc(order.status || ''))
          .replace(/\{\{date_time\}\}/g, () => esc(new Date(order.created_at).toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short' })))
          .replace(/\{\{subtotal\}\}/g, () => Number(order.subtotal || 0).toFixed(2))
          .replace(/\{\{delivery_fee\}\}/g, () => Number(order.delivery_fee || 0).toFixed(2))
          .replace(/\{\{discount\}\}/g, () => Number(order.discount || 0).toFixed(2))
          .replace(/\{\{total\}\}/g, () => Number(order.total || 0).toFixed(2))
          .replace(/\{\{currency_subtotal\}\}/g, () => currencySymbol + Number(order.subtotal || 0).toFixed(2))
          .replace(/\{\{currency_delivery_fee\}\}/g, () => currencySymbol + Number(order.delivery_fee || 0).toFixed(2))
          .replace(/\{\{currency_discount\}\}/g, () => currencySymbol + Number(order.discount || 0).toFixed(2))
          .replace(/\{\{currency_total\}\}/g, () => currencySymbol + Number(order.total || 0).toFixed(2))
          .replace(/\{\{items_list\}\}/g, () => itemsList)
          .replace(/\{\{footer\}\}/g, () => esc(template?.footer || 'Thank you for your order!'));
      };

      // Build HTML from template elements (or default layout)
      const elements = template?.elements || [];
      let bodyHtml = '';

      if (elements.length > 0) {
        for (const el of elements) {
          // Check conditional display
          if (el.condition === 'show_if_delivery' && order.order_type !== 'delivery') continue;
          if (el.condition === 'show_if_discount' && Number(order.discount || 0) <= 0) continue;
          if (el.condition === 'show_if_customer' && !(order.customer_name || '').trim()) continue;
          if (el.condition === 'show_if_tax' && Number(order.tax_amount || 0) <= 0) continue;
          if (el.condition === 'show_if_container' && Number(order.container_charge || 0) <= 0) continue;
          if (el.condition === 'show_if_tip' && Number(order.tip_amount || 0) <= 0) continue;

          const sizeMap: Record<number, string> = { 1: '9px', 2: '11px', 3: '13px', 4: '16px' };
          const fontSize = sizeMap[el.size] || '11px';
          const align = el.align === 'center' ? 'center' : el.align === 'right' ? 'right' : 'left';
          const fontWeight = el.bold ? 'bold' : 'normal';
          const textDecoration = el.underline ? 'underline' : 'none';
          const fontStyle = el.italic ? 'italic' : 'normal';
          const marginTop = (el.padding_top || 0) * 4;
          const marginBottom = (el.padding_bottom || 0) * 4;

          if (el.type === 'divider') {
            bodyHtml += `<div style="border-top:1px dashed #000;margin:${marginTop}px 0 ${marginBottom}px 0;"></div>`;
          } else if (el.type === 'spacer') {
            bodyHtml += `<div style="height:${(el.spacer_lines || 2) * 10}px;"></div>`;
          } else if (el.type === 'qr') {
            bodyHtml += `<div style="text-align:center;margin:${marginTop}px 0 ${marginBottom}px 0;font-size:9px;">[QR: ${replaceVars(esc(el.qr_value || el.text || ''))}]</div>`;
          } else {
            // text
            const rawText = el.text || '';
            let text = replaceVars(esc(rawText));
            // Handle multi-line text (like items_list) - use pre to preserve formatting
            if (text.includes('\n')) {
              text = text.split('\n').map((line: string) =>
                `<div class="line">${line}</div>`
              ).join('');
            }
            bodyHtml += `<div style="font-size:${fontSize};text-align:${align};font-weight:${fontWeight};font-style:${fontStyle};text-decoration:${textDecoration};margin:${marginTop}px 0 ${marginBottom}px 0;overflow-wrap:break-word;word-wrap:break-word;">${text}</div>`;
          }
        }
      } else {
        // Fallback default layout
        const items = order.items || [];
        const itemRows = items.map((it: any) => {
          const row = `<tr><td>${esc(it.name)}</td><td style="text-align:center">${esc(it.quantity)}</td><td style="text-align:right">${currencySymbol}${Number(it.line_total || it.subtotal || 0).toFixed(2)}</td></tr>`;
          // Combo lines: list what was picked inside the combo.
          const combo = Array.isArray(it.combo) ? it.combo : [];
          if (combo.length === 0) return row;
          const detail = combo
            .map((ci: any) => {
              const label = `${ci.quantity} x ${ci.name}${ci.size && ci.size !== 'regular' ? ` (${ci.size})` : ''}`;
              return `<tr><td colspan="3" style="padding-left:8px">${esc(label)}</td></tr>`;
            })
            .join('');
          return row + detail;
        }).join('');
        bodyHtml = `
          <div style="text-align:center;font-weight:bold;font-size:16px;margin:4px 0;">${esc(template?.header || restaurantName)}</div>
          ${restaurantAddress ? `<div style="text-align:center;font-size:9px;margin:2px 0;">${esc(restaurantAddress)}</div>` : ''}
          <div style="border-top:1px dashed #000;margin:4px 0;"></div>
          <div>Order #${esc(order.order_number || '')}</div>
          <div>${esc(new Date(order.created_at).toLocaleString())}</div>
          ${order.customer_name ? `<div>Customer: ${esc(order.customer_name)}</div>` : ''}
          ${order.customer_phone ? `<div>Phone: ${esc(order.customer_phone)}</div>` : ''}
          ${order.address ? `<div>Address: ${esc(order.address)}</div>` : ''}
          ${order.landmark ? `<div>Landmark: ${esc(order.landmark)}</div>` : ''}
          <div>Type: ${esc(order.order_type || '')} | Payment: ${esc((order.payment_method || '').toUpperCase())}</div>
          <div style="border-top:1px dashed #000;margin:4px 0;"></div>
          <table style="width:100%;border-collapse:collapse;">${itemRows}</table>
          <div style="border-top:1px dashed #000;margin:4px 0;"></div>
          <div style="text-align:center;">${esc(template?.footer || 'Thank you for your order!')}</div>
        `;
      }

      if (isDesktop) {
        const result = await el!.printReceipt!(bodyHtml, { silent: true, printBackground: true });
        if (!result.ok) {
          toast.push({ type: 'error', title: 'Print failed', message: result.error || 'Could not print receipt' });
          return false;
        }
        return true;
      }

      // Non-desktop fallback: open a print preview window.
      // `noopener` prevents the print window from reaching window.opener
      // (it shares origin); `noreferrer`. bodyHtml is HTML-escaped above.
      const w = window.open('', '_blank', 'width=400,height=600');
      if (!w) {
        toast.push({ type: 'error', title: 'Popup blocked', message: 'Please allow popups for this site to print receipts' });
        return false;
      }
      w.opener = null;
      w.document.write(`<!DOCTYPE html><html><head><title>Receipt ${esc(order.order_number || '')}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: 'Courier New', monospace; font-size: 8px; width: ${paperWidth}mm; max-width: ${paperWidth}mm; margin: 0 auto; padding: 1mm; overflow-wrap: break-word; word-wrap: break-word; }
  .line { white-space: pre-wrap; word-break: break-word; line-height: 1.3; overflow-wrap: break-word; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; }
  td { padding: 1px 0; overflow: hidden; text-overflow: ellipsis; font-size: 8px; }
  div { max-width: 100%; }
  .divider { border-top: 1px dashed #000; margin: 3px 0; }
  .bold { font-weight: bold; }
  .center { text-align: center; }
  .right { text-align: right; }
  @media print {
    body { margin: 0; padding: 1mm; overflow: visible; }
    @page { margin: 0; size: ${paperWidth}mm auto; }
    html, body { width: ${paperWidth}mm; max-width: ${paperWidth}mm; overflow: visible; }
    * { overflow: visible !important; }
  }
  @media screen {
    body { background: #f5f5f5; padding: 10px; }
  }
</style></head><body>
${bodyHtml}
</body></html>`);
      w.document.close();
      // The app CSP (script-src 'self') blocks an inline print script, so
      // trigger the print dialog from the opener instead.
      w.focus();
      setTimeout(() => { try { w.print(); } catch { /* window closed */ } }, 300);
      return true;
    } catch (e) {
      console.error('Print failed:', e);
      toast.push({ type: 'error', title: 'Print failed', message: 'Could not print receipt' });
      return false;
    }
  }, [printerQuery.data, toast]);

  // Realtime: instant refresh + pulse + sound on order events. The work runs
  // in the subscription callback (an event handler), not in the effect body.
  useEffect(() => subscribe((ev) => {
    if (ev.type === 'order.created' || ev.type === 'order.status') {
      queryClient.invalidateQueries({ queryKey: ['admin-orders'] });
    }
    if (ev.type === 'order.created') {
      const d = (ev.data ?? {}) as { order_id?: number; order_number?: string };
      const id = Number(d.order_id);
      if (id) {
        setFreshIds((s) => new Set(s).add(id));
        setTimeout(() => setFreshIds((s) => { const n = new Set(s); n.delete(id); return n; }), 15000);
        setLiveMsg(`New order ${d.order_number ?? ''} arrived`);
        if (soundOn) playOrderPing();
        const pc = printerQuery.data?.printer_config;
        if (pc && pc.auto_print && pc.printer_type !== 'none') {
          printOrderReceipt(id).then((ok) => {
            if (!ok) toast.push({ type: 'error', title: 'Auto-print failed', message: 'Could not send receipt to configured printer' });
          });
        }
      }
    }
  }), [subscribe, queryClient, soundOn, printerQuery.data, printOrderReceipt, toast]);

  // Polling fallback beep (realtime path above handles the live case).
  useEffect(() => {
    if (live) return;
    const orders = ordersQuery.data; if (!orders || !soundOn) return;
    const cur = new Set(orders.map((o) => o.id)); const prev = prevIdsRef.current;
    const first = prev.size === 0 && cur.size > 0;
    if (!first) for (const id of cur) if (!prev.has(id)) {
      playOrderPing();
      break;
    }
    prevIdsRef.current = cur;
  }, [ordersQuery.data, soundOn, live ]);

  const statusMutation = useMutation({
    mutationFn: ({ id, status }: { id: number; status: string }) => adminFetch(`/admin/orders/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['admin-orders'] }),
    onError: (e: Error) => {
      toast.push({ type: 'error', title: 'Status update failed', message: e.message });
      queryClient.invalidateQueries({ queryKey: ['admin-orders'] });
    },
  });

  // Stable identity: `?? []` alone creates a new array every render, which
  // would defeat the useMemo consumers below.
  const orders = useMemo(() => ordersQuery.data ?? [], [ordersQuery.data]);

  const counts = useMemo(() => {
    const c: Record<string, number> = { active: 0 };
    for (const t of STATUS_TABS) if (t.id !== 'active') c[t.id] = 0;
    for (const o of orders) { c[o.status] = (c[o.status] ?? 0) + 1; if (!['delivered', 'completed', 'cancelled'].includes(o.status)) c.active += 1; }
    return c;
  }, [orders]);

  const kpi = useMemo(() => {
    const today = orders.filter((o) => isToday(o.created_at) && o.status !== 'cancelled');
    const revenueToday = today.reduce((a, b) => a + b.total, 0);
    const urgent = orders.filter(isUrgent).length;
    const active = counts.active ?? 0;
    const avg = today.length ? Math.round(revenueToday / today.length) : 0;
    return { revenueToday, urgent, active, avg, todayCount: today.length };
  }, [orders, counts]);

  const filtered = useMemo(() => {
    let base = tab === 'active' ? orders.filter((o) => !['delivered', 'completed', 'cancelled'].includes(o.status)) : orders.filter((o) => o.status === tab);
    const q = search.trim().toLowerCase();
    if (q) base = base.filter((o) => o.order_number.toLowerCase().includes(q) || o.customer_name.toLowerCase().includes(q) || o.customer_phone.includes(q) || (o.address && o.address.toLowerCase().includes(q)));
    return [...base].sort((a, b) => {
      const ua = isUrgent(a) ? 1 : 0, ub = isUrgent(b) ? 1 : 0;
      if (ua !== ub) return ub - ua;
      return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    });
  }, [orders, tab, search]);

  const lastUpdated = ordersQuery.dataUpdatedAt ? new Date(ordersQuery.dataUpdatedAt).toLocaleTimeString() : '—';

  // Alerts strip data.
  const pendingReviews = useQuery({
    queryKey: ['admin-reviews-pending-count'],
    queryFn: () => adminFetch<{ reviews: unknown[] }>('/admin/reviews?pending=1').then((r) => r.reviews.length),
    enabled: authed,
    refetchInterval: 60000,
  });
  const hiddenItems = useQuery({
    queryKey: ['menu-hidden-count'],
    queryFn: () => apiGet<{ items: { available: boolean }[] }>('/api/menu').then((d) => d.items.filter((i) => !i.available).length),
    refetchInterval: 120000,
  });
  // Ticking clock so the "stale" badge updates without waiting for a re-render.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  const staleNew = orders.filter((o) => o.status === 'placed' && nowMs - new Date(o.created_at).getTime() > 2 * 60 * 1000).length;

  // Palette deep-link: scroll the focused order into view once it rendered.
  useEffect(() => {
    if (!focusOrder) return;
    const t = setTimeout(() => document.getElementById(`order-${focusOrder.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 400);
    return () => clearTimeout(t);
  }, [focusOrder]);

  // Keep selection inside the visible list (adjusted during render).
  if (selId != null && !filtered.some((o) => o.id === selId)) setSelId(null);

  // Board keyboard: j/k move, Enter scrolls, c runs primary action.
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const tag = t?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t?.isContentEditable) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (filtered.length === 0) return;
      if (e.key === 'j' || e.key === 'k') {
        e.preventDefault();
        setSelId((cur) => {
          const idx = cur == null ? -1 : filtered.findIndex((o) => o.id === cur);
          const next = e.key === 'j'
            ? filtered[(idx + 1) % filtered.length]
            : filtered[(idx - 1 + filtered.length) % filtered.length];
          setTimeout(() => document.getElementById(`order-${next.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 50);
          return next.id;
        });
      } else if (e.key === 'Enter' && selId != null) {
        document.getElementById(`order-${selId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else if ((e.key === 'c' || e.key === 'C') && selId != null && !isPendingG()) {
        const o = filtered.find((x) => x.id === selId);
        const next = o ? (NEXT_STATUSES[o.status] ?? []).find((n) => n.to !== 'cancelled') : undefined;
        if (o && next) statusMutation.mutate({ id: o.id, status: next.to });
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [filtered, selId, statusMutation]);

  const revenueCountUp = useCountUp(kpi.revenueToday);
  const activeCountUp = useCountUp(kpi.active);
  const urgentCountUp = useCountUp(kpi.urgent);
  const throughputCountUp = useCountUp(orders.length);

  const logout = () => { try { setAdminKey(''); } catch {} setAuthed(false); setKeyInput(''); };

  // Re-run desktop auto-auth when key changes / after sign-out so desktop
  // users aren't stranded on the key gate.
  useEffect(() => {
    const reauth = (e: Event) => {
      const detail = (e as CustomEvent).detail as string | undefined;
      // Explicit sign-out (empty key) must not be fought by auto-auth.
      if (detail === '') return;
      if (!isDesktopApp()) return;
      // Never call setAdminKey here: it re-dispatches this same event and
      // would recurse until a stack overflow.
      if (getAdminKey() !== DESKTOP_ADMIN_KEY) setAdminKey(DESKTOP_ADMIN_KEY);
      setAuthed(true);
    };
    window.addEventListener('ocp-admin-key-changed', reauth);
    return () => window.removeEventListener('ocp-admin-key-changed', reauth);
  }, []);

  if (!authed) {
    return (
      <div className="min-h-[70vh] grid place-items-center px-4 py-12 bg-background">
        <div className="w-full max-w-[420px]">
          <Card className="overflow-hidden">
            <div className="h-1.5 w-full bg-primary" />
            <CardContent className="p-8 text-center">
              <div className="w-14 h-14 mx-auto rounded-2xl bg-primary flex items-center justify-center text-primary-foreground"><Pizza size={22} /></div>
              <h1 className="text-xl font-heading font-bold mt-4 tracking-tight">OCP Admin</h1>
              <p className="text-[13px] text-muted-foreground mt-1">Sign in to manage live orders, kitchen queue and payouts.</p>
              <form onSubmit={(e) => { e.preventDefault(); if (keyInput.trim()) { setAdminKey(keyInput.trim()); setAuthed(true); } }} className="mt-6 text-left space-y-3">
                <label htmlFor="f-Admin-1" className="text-[11px] font-semibold tracking-normal text-muted-foreground">Admin key</label>
                <div className="relative">
                  <Input id="f-Admin-1" type="password" value={keyInput} onChange={(e) => setKeyInput(e.target.value)} placeholder="BOT_ADMIN_KEY" className="font-mono pr-10" autoFocus />
                  <ShieldCheck size={16} className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                </div>
                <p className="text-[11px] leading-relaxed text-muted-foreground">Stored only in this browser. In the desktop app the key is generated on first run and filled in automatically.</p>
                <Button type="submit" className="w-full" size="lg">Open dashboard <ArrowUpRight size={16} /></Button>
              </form>
            </CardContent>
            <div className="px-8 py-3 bg-muted border-t flex items-center justify-between text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" /> System operational</span>
              <span className="font-mono">OCP</span>
            </div>
          </Card>
          <p className="text-center text-[11px] text-muted-foreground mt-3">Your admin key stays on this machine. Back it up via the app menu before reinstalling.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      {/* Top bar */}
      <div className="sticky top-0 z-30 bg-card border-b">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 h-[56px] flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-zinc-100 text-zinc-800 grid place-items-center"><Pizza size={16} /></div>
            <div className="hidden sm:block h-6 w-px bg-border" />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="text-[14px] font-bold tracking-tight leading-none">OCP Admin</h1>
                <Badge variant="outline" className="hidden sm:inline-flex gap-1.5 border-border text-zinc-600"><Activity size={12} className="text-zinc-600" />Live</Badge>
                <span className="hidden md:inline-flex items-center gap-1 text-[11px] text-muted-foreground"><Activity size={12} />{lastUpdated}</span>
              </div>
              <div className="hidden lg:flex items-center gap-1.5 text-[11px] text-muted-foreground"><span className="w-1 h-1 rounded-full bg-muted-foreground/30" /> Admin Panel</div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Badge variant="outline" className="hidden md:inline-flex gap-1.5 border-border text-zinc-600">
              <Flame size={12} /> {kpi.active} active
            </Badge>
            {kpi.urgent > 0 && (
              <Badge variant="outline" className="hidden sm:inline-flex gap-1.5 border-red-200 text-red-700">
                <AlertTriangle size={12} /> {kpi.urgent} urgent
              </Badge>
            )}
            <div className="hidden sm:flex items-center gap-1">
              <Button variant={soundOn ? 'default' : 'outline'} size="icon" aria-label={soundOn ? 'Mute new-order sound' : 'Unmute new-order sound'} className="h-10 w-10 rounded-full" onClick={() => setSoundOn((v) => !v)}>
                {soundOn ? <Bell size={14} /> : <BellOff size={14} />}
              </Button>
              <Button variant={autoRefresh ? 'outline' : 'secondary'} size="icon" aria-label={autoRefresh ? 'Pause auto-refresh' : 'Resume auto-refresh'} className="h-10 w-10 rounded-full" onClick={() => setAutoRefresh((v) => !v)}>
                <Timer size={14} />
              </Button>
              <Button variant="outline" size="icon" aria-label="Refresh orders now" className="h-10 w-10 rounded-full" onClick={() => queryClient.invalidateQueries({ queryKey: ['admin-orders'] })}>
                <RefreshCw size={14} className={ordersQuery.isFetching ? 'animate-spin' : ''} />
              </Button>
            </div>
            <div className="h-6 w-px bg-border hidden sm:block" />
            <Button variant="outline" size="sm" onClick={logout} className="gap-1.5">
              <LogOut size={14} /> <span className="hidden sm:inline">Sign out</span>
            </Button>
          </div>
        </div>
      </div>

      <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-6">

        {/* KPI Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <Card className="stagger-child" style={{ animationDelay: '0ms' }}>
            <CardContent className="p-4">
              <div className="flex items-start justify-between">
                <div className="w-9 h-9 rounded-xl bg-zinc-100 text-zinc-800 grid place-items-center"><Wallet size={16} /></div>
                <Badge variant="outline" className="gap-1 border-border text-zinc-600"><TrendingUp size={12} /> Today</Badge>
              </div>
              <div className="mt-3 text-[11px] font-semibold tracking-normal text-muted-foreground">Revenue today</div>
              <div className="text-[22px] font-bold tracking-tight leading-none mt-1 flex items-baseline gap-1"><IndianRupee size={16} className="text-muted-foreground" />{revenueCountUp.toLocaleString('en-IN')}</div>
              <div className="text-[11px] text-muted-foreground mt-1">{kpi.todayCount} orders • avg ₹{kpi.avg.toLocaleString('en-IN')}</div>
            </CardContent>
          </Card>
          <Card className="stagger-child" style={{ animationDelay: '60ms' }}>
            <CardContent className="p-4">
              <div className="w-9 h-9 rounded-xl bg-muted border border-border text-muted-foreground grid place-items-center"><Flame size={16} /></div>
              <div className="mt-3 text-[11px] font-semibold tracking-normal text-muted-foreground">Active orders</div>
              <div className="text-[22px] font-bold tracking-tight leading-none mt-1">{activeCountUp}</div>
              <div className="text-[11px] text-muted-foreground mt-1">{counts.placed ?? 0} new • {counts.preparing ?? 0} cooking • {counts.ready ?? 0} ready</div>
            </CardContent>
          </Card>
          <Card className="stagger-child" style={{ animationDelay: '120ms' }}>
            <CardContent className="p-4">
              <div className="w-9 h-9 rounded-xl grid place-items-center border border-border text-muted-foreground"><AlertTriangle size={16} /></div>
              <div className="mt-3 text-[11px] font-semibold tracking-normal text-muted-foreground">Needs attention</div>
              <div className={`text-[22px] font-bold tracking-tight leading-none mt-1 ${kpi.urgent ? 'text-red-700' : ''}`}>{urgentCountUp}</div>
              <div className="text-[11px] text-muted-foreground mt-1">{kpi.urgent ? 'Over SLA — act now' : 'All clear'}</div>
            </CardContent>
          </Card>
          <Card className="stagger-child">
            <CardContent className="p-4">
              <div className="w-9 h-9 rounded-xl bg-zinc-100 text-zinc-800 grid place-items-center"><Activity size={16} /></div>
              <div className="mt-3 text-[11px] font-semibold tracking-normal text-muted-foreground">Throughput</div>
              <div className="text-[22px] font-bold tracking-tight leading-none mt-1">{throughputCountUp}<span className="text-sm font-medium text-muted-foreground"> / 50</span></div>
              <div className="text-[11px] text-muted-foreground mt-1">Last 50 orders • {orders.filter((o) => o.source === 'whatsapp').length} WhatsApp</div>
            </CardContent>
          </Card>
        </div>

        {/* Alerts */}
        {(staleNew > 0 || (pendingReviews.data ?? 0) > 0 || (hiddenItems.data ?? 0) > 0) && (
          <div className="mt-4 space-y-2">
            {staleNew > 0 && (
              <button onClick={() => { setTab('placed'); }} className="w-full text-left px-4 py-2.5 rounded-xl bg-red-50 border border-red-200 text-red-800 text-xs font-semibold hover:bg-red-100 transition-colors">
                {staleNew} new order{staleNew === 1 ? '' : 's'} waiting over 2 min — tap to review
              </button>
            )}
            {(pendingReviews.data ?? 0) > 0 && (
              <Link to="/admin/reviews" className="block px-4 py-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs font-semibold hover:bg-amber-100 transition-colors">
                {pendingReviews.data} review{(pendingReviews.data ?? 0) === 1 ? '' : 's'} awaiting moderation
              </Link>
            )}
            {(hiddenItems.data ?? 0) > 0 && (
              <Link to="/admin/catalog" className="block px-4 py-2.5 rounded-xl bg-muted border border-border text-muted-foreground text-xs font-semibold hover:bg-muted/70 transition-colors">
                {hiddenItems.data} menu item{(hiddenItems.data ?? 0) === 1 ? '' : 's'} hidden from customers
              </Link>
            )}
          </div>
        )}

        {/* Toolbar */}
        <Card className="mt-6">
          <CardContent className="p-2">
            <div className="flex flex-col lg:flex-row gap-2 lg:items-center lg:justify-between">
              <div className="flex flex-wrap gap-1 p-1 bg-muted rounded-xl border border-border w-fit">
                {STATUS_TABS.map((t) => {
                  const count = counts[t.id] ?? 0; const active = tab === t.id;
                  return (
                    <button key={t.id} onClick={() => setTab(t.id)} className={`px-3 py-1.5 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 transition-[background-color,color,box-shadow] duration-150 ease-out ${active ? 'bg-primary text-primary-foreground shadow-sm' : 'text-muted-foreground hover:bg-background hover:text-foreground'}`}>
                      {t.label} <span className={`px-1.5 py-0.5 rounded-lg text-[10px] font-bold tabular-nums ${active ? 'bg-white/15 text-white' : 'bg-background border border-border text-muted-foreground'}`}>{count}</span>
                    </button>
                  );
                })}
              </div>
              <div className="flex items-center gap-2">
                <div className="relative flex-1 lg:w-[320px]">
                  <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                  <Input ref={searchRef} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search order, customer, phone…" className="pl-9 pr-16" />
                  <span className="hidden sm:inline-flex absolute right-1.5 top-1/2 -translate-y-1/2 items-center gap-1 px-1.5 py-1 rounded-lg bg-background border border-border text-[10px] font-bold tracking-normal text-muted-foreground">⌘K</span>
                  {search && <Button variant="ghost" size="icon" aria-label="Clear search" className="absolute right-8 sm:right-[52px] top-1/2 -translate-y-1/2 h-7 w-7" onClick={() => setSearch('')}><XCircle size={14} /></Button>}
                </div>
                <div className="hidden sm:flex items-center rounded-lg border border-border overflow-hidden">
                  <Button variant={view === 'board' ? 'default' : 'ghost'} size="sm" className="gap-1.5 rounded-r-none" onClick={() => setView('board')}><LayoutGrid size={14} />Board</Button>
                  <Button variant={view === 'list' ? 'default' : 'ghost'} size="sm" className="gap-1.5 rounded-l-none border-l" onClick={() => setView('list')}><List size={14} />List</Button>
                </div>
              </div>
            </div>
          </CardContent>
        </Card>

        {ordersQuery.isError && (
          <div className="mt-4 px-4 py-3 rounded-xl bg-destructive/10 border border-destructive/20 text-sm text-destructive flex items-center gap-2"><XCircle size={16} />{(ordersQuery.error as { status?: number; message?: string }).status === 401 || (ordersQuery.error as { message?: string }).message?.includes('401') ? 'Unauthorized — sign out and re-enter the admin key.' : (ordersQuery.error as Error).message}</div>
        )}

        {/* Content */}
        {ordersQuery.isLoading ? (
          view === 'board' ? (
            <div className="mt-6 grid md:grid-cols-2 xl:grid-cols-3 gap-4">
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <Card key={i}>
                  <CardContent className="p-5 space-y-3">
                    <Skeleton className="h-4 w-32" /><Skeleton className="h-3 w-44" />
                    <Skeleton className="h-20 w-full rounded-xl" /><Skeleton className="h-24 w-full rounded-xl" />
                  </CardContent>
                </Card>
              ))}
            </div>
          ) : (
            <Card className="mt-6">
              <CardContent className="p-0">
                <Skeleton className="h-10 w-full rounded-none" />
                <div className="p-4 space-y-3">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-12 w-full rounded-xl" />)}</div>
              </CardContent>
            </Card>
          )
        ) : filtered.length === 0 ? (
          <Card className="mt-6">
            <CardContent className="py-16 text-center px-6">
              <div className="w-16 h-16 mx-auto rounded-2xl bg-muted border border-border grid place-items-center text-muted-foreground"><ChefHat size={22} /></div>
              <h3 className="font-semibold mt-4">No {tab === 'active' ? 'active' : prettyStatus(tab).toLowerCase()} orders</h3>
              <p className="text-sm text-muted-foreground mt-1.5 max-w-md mx-auto">{search ? `No match for "${search}". Try a different order number, name or phone.` : tab === 'placed' ? 'New orders land here first. Confirm to start — the customer gets a WhatsApp update.' : 'Orders appear here as they move through the pipeline.'}</p>
              <div className="mt-5 flex justify-center gap-2">
                {search ? <Button onClick={() => setSearch('')}>Clear search</Button> : <Button variant="outline" onClick={() => queryClient.invalidateQueries({ queryKey: ['admin-orders'] })}>Refresh</Button>}
              </div>
            </CardContent>
          </Card>
        ) : view === 'list' ? (
          <Card className="mt-6">
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow className="bg-muted/50">
                    <TableHead className="font-semibold">Order</TableHead>
                    <TableHead className="font-semibold">Customer</TableHead>
                    <TableHead className="font-semibold">Items</TableHead>
                    <TableHead className="font-semibold text-right">Total</TableHead>
                    <TableHead className="font-semibold">Status</TableHead>
                    <TableHead className="font-semibold">Age</TableHead>
                    <TableHead className="font-semibold text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.map((o) => {
                    const meta = STATUS_META[o.status] ?? STATUS_META.placed;
                    const urgent = isUrgent(o);
                    return (
                      <TableRow key={o.id} id={`order-${o.id}`} className={`${urgent ? 'bg-red-50/40' : ''} ${selId === o.id ? 'outline outline-2 outline-primary outline-offset-[-2px]' : ''} ${freshIds.has(o.id) ? 'order-arrive' : ''}`}>
                        <TableCell>
                          <div className="font-mono text-xs font-bold">{o.order_number}</div>
                          <div className="text-[11px] text-muted-foreground inline-flex items-center gap-1"><span className={`w-1.5 h-1.5 rounded-full ${o.order_type === 'delivery' ? 'bg-sky-500' : 'bg-muted-foreground'}`} />{o.order_type} • {o.payment_method}</div>
                        </TableCell>
                        <TableCell>
                          <div className="font-semibold text-[13px] leading-tight">{o.customer_name}</div>
                          <div className="text-xs text-muted-foreground flex items-center gap-1"><Phone size={11} />{o.customer_phone}</div>
                        </TableCell>
                        <TableCell className="max-w-[320px]">
                          <div className="text-xs text-foreground line-clamp-2 leading-relaxed">{(o.items ?? []).map((it) => `${it.quantity}× ${it.name}`).join(' • ') || '—'}</div>
                        </TableCell>
                        <TableCell className="text-right font-semibold tabular-nums">₹{o.total.toLocaleString('en-IN')}</TableCell>
                        <TableCell>
                          <Badge variant="outline" className={`gap-1.5 ${meta.cls}`}>
                            <span className={`w-1.5 h-1.5 rounded-full ${meta.dot}`} />{prettyStatus(o.status)}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <Badge variant="outline" className={`gap-1 ${urgent ? 'bg-red-50 border-red-200 text-red-700' : 'bg-muted border-border text-muted-foreground'}`}>
                            <Clock size={11} />{timeAgo(o.created_at)}{urgent ? ' • urgent' : ''}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <div className="flex justify-end gap-1.5">
                            {(NEXT_STATUSES[o.status] ?? []).slice(0, 2).map((n) => (
                              n.to === 'cancelled' ? (
                                <HoldButton key={n.to} size="sm" variant="destructive" disabled={statusMutation.isPending}
                                  onConfirm={() => statusMutation.mutate({ id: o.id, status: 'cancelled' })}
                                  className="text-xs">
                                  Hold to cancel
                                </HoldButton>
                              ) : (
                                <Button key={n.to} size="sm" disabled={statusMutation.isPending}
                                  variant={n.primary ? 'default' : 'outline'}
                                  onClick={() => statusMutation.mutate({ id: o.id, status: n.to })}
                                  className="text-xs">
                                  {n.label}
                                </Button>
                              )
                            ))}
                            <a href={`tel:${o.customer_phone}`} aria-label={`Call ${o.customer_name}`}><Button variant="outline" size="icon" className="h-7 w-7"><PhoneCall size={12} /></Button></a>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        ) : (
          <div className="mt-6 grid md:grid-cols-2 xl:grid-cols-3 gap-4">
            {filtered.map((o, i) => {
              const meta = STATUS_META[o.status] ?? STATUS_META.placed;
              const urgent = isUrgent(o);
              return (
                <Card key={o.id} id={`order-${o.id}`} className={`group stagger-child flex flex-col overflow-hidden transition-[box-shadow,transform] duration-200 ease-out hover:shadow-md hover:-translate-y-px ${urgent ? 'border-red-200 ring-1 ring-red-100' : ''} ${selId === o.id ? 'ring-2 ring-primary' : ''} ${freshIds.has(o.id) ? 'ring-2 ring-emerald-400 order-arrive' : ''}`} style={{ animationDelay: `${i * 30}ms` }}>
                  {/* accent */}
                  <div className={`h-1 w-full ${urgent ? 'bg-red-500' : o.status === 'placed' ? 'bg-orange-500' : o.status === 'ready' ? 'bg-emerald-500' : 'bg-primary'}`} />
                  <CardContent className="p-5 flex flex-col flex-1">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-base font-extrabold tracking-tight">{o.order_number}</span>
                          {o.source === 'whatsapp' && <Badge variant="secondary" className="gap-1 bg-green-50 text-green-700 border border-green-200"><MessageCircle size={10} />WA</Badge>}
                          {urgent && <Badge variant="destructive" className="gap-1"><Flame size={10} />Urgent</Badge>}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                          <Badge variant="outline" className={`gap-1.5 font-semibold text-xs ${meta.cls}`}><span className={`w-2 h-2 rounded-full ${meta.dot}`} />{prettyStatus(o.status)}</Badge>
                          <Badge variant="outline" className="gap-1 bg-muted border-border text-muted-foreground"><Clock size={11} />{timeAgo(o.created_at)}</Badge>
                        </div>
                      </div>
                      <div className="flex flex-col items-end gap-1">
                        <Badge variant="outline" className={`text-[10px] ${o.order_type === 'delivery' ? 'bg-sky-50 border-sky-200 text-sky-700' : 'bg-muted border-border text-muted-foreground'}`}>{o.order_type}</Badge>
                        <span className="text-[10px] font-mono text-muted-foreground">{new Date(o.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                      </div>
                    </div>

                    <div className="mt-4 rounded-xl bg-muted border border-border p-3">
                      <div className="flex items-center justify-between gap-2">
                        <div className="font-bold text-base truncate" title={o.customer_name}>{o.customer_name}</div>
                        <Badge variant="outline" className="text-[10px] bg-background border-border">{o.payment_method}</Badge>
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        <a href={`tel:${o.customer_phone}`} className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-full bg-background border border-border hover:bg-muted font-medium shadow-sm">
                          <Phone size={12} className="text-muted-foreground" />{o.customer_phone}
                        </a>
                        <a href={`https://wa.me/91${o.customer_phone.replace(/\D/g, '').slice(-10)}?text=Hi%20${encodeURIComponent(o.customer_name.split(' ')[0])},%20about%20your%20order%20${o.order_number}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-full bg-emerald-600 text-white hover:bg-emerald-700 font-semibold shadow-sm">
                          <MessageCircle size={12} />WhatsApp
                        </a>
                        <button type="button" onClick={() => printOrderReceipt(o.id)} className="inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-full bg-orange-600 text-white hover:bg-orange-700 font-semibold shadow-sm" title="Print receipt">
                          <Printer size={12} />Print
                        </button>
                      </div>
                      {o.address ? (
                        <div className="mt-2.5 text-xs text-muted-foreground flex gap-1.5 leading-relaxed"><MapPin size={12} className="shrink-0 mt-0.5 text-muted-foreground" /><span className="line-clamp-2">{o.address}{o.landmark ? ` • ${o.landmark}` : ''}</span></div>
                      ) : o.order_type === 'delivery' ? (
                        <div className="mt-2 text-xs text-destructive inline-flex items-center gap-1 font-medium"><MapPin size={11} />Missing address</div>
                      ) : null}
                    </div>

                    <div className="mt-4 space-y-1.5">
                      {(o.items ?? []).slice(0, 4).map((it, i) => (
                        <div key={i}>
                          <div className="flex justify-between gap-3 text-[13px] leading-tight">
                            <span className="text-foreground truncate"><span className="font-semibold tabular-nums">{it.quantity}×</span> {it.name}{it.size ? ` · ${it.size}` : ''}{it.crust ? ` · ${it.crust}` : ''}</span>
                            <span className="font-semibold tabular-nums shrink-0">₹{Number(it.line_total).toLocaleString('en-IN')}</span>
                          </div>
                          {/* Combo lines: what was picked inside the combo. */}
                          {it.combo && it.combo.length > 0 && (
                            <ul className="mt-0.5 pl-3 border-l border-border space-y-0.5">
                              {it.combo.map((ci, j) => (
                                <li key={j} className="text-[11px] text-muted-foreground">
                                  <span className="font-semibold tabular-nums">{ci.quantity}×</span> {ci.name}{ci.size && ci.size !== 'regular' ? ` · ${ci.size}` : ''}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      ))}
                      {(o.items?.length ?? 0) > 4 && <div className="text-xs text-muted-foreground">+{o.items!.length - 4} more items</div>}
                    </div>

                    <div className="mt-4 pt-3 border-t border-border flex items-center justify-between">
                      <div className="text-[11px] font-semibold tracking-normal text-muted-foreground">Total</div>
                      <div className="text-2xl font-extrabold tracking-tight tabular-nums">₹{o.total.toLocaleString('en-IN')}</div>
                    </div>
                    <div className="text-[11px] text-muted-foreground flex items-center justify-between">
                      <span>Sub ₹{o.subtotal.toLocaleString('en-IN')}{o.delivery_fee ? ` + ₹${o.delivery_fee}` : ' • free delivery'}</span>
                      <span className="inline-flex items-center gap-1"><ShieldCheck size={11} className="text-emerald-600" /> incl. tax</span>
                    </div>

                    {NEXT_STATUSES[o.status] ? (
                      <div className="mt-4 flex gap-2">
                        {NEXT_STATUSES[o.status].map((n) => (
                          n.to === 'cancelled' ? (
                            <HoldButton
                              key={n.to}
                              disabled={statusMutation.isPending}
                              variant="destructive"
                              className="flex-1 gap-1.5"
                              onConfirm={() => statusMutation.mutate({ id: o.id, status: 'cancelled' })}
                            >
                              <XCircle size={14} /> Hold to cancel
                            </HoldButton>
                          ) : (
                            <Button
                              key={n.to}
                              disabled={statusMutation.isPending}
                              variant={n.primary ? 'default' : 'outline'}
                              className="flex-1 gap-1.5"
                              onClick={() => statusMutation.mutate({ id: o.id, status: n.to })}
                            >
                              {n.primary ? <CheckCircle2 size={14} /> : <MoreHorizontal size={14} />} {n.label}
                            </Button>
                          )
                        ))}
                      </div>
                    ) : (
                      <div className="mt-4 text-[11px] text-muted-foreground inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-muted border border-border w-full justify-center"><CheckCircle2 size={12} /> Completed — no further actions</div>
                    )}
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}

        <div aria-live="polite" className="sr-only">{liveMsg}</div>

        <div className="mt-8 flex items-center justify-center gap-2 text-[11px] text-muted-foreground">
          <span className={`w-1.5 h-1.5 rounded-full animate-pulse ${live ? 'bg-emerald-500' : 'bg-amber-500'}`} />
          {live ? 'Live sync · Status changes notify customers on WhatsApp' : 'Live paused — polling every 8s'}
        </div>
      </div>
    </div>
  );
}
