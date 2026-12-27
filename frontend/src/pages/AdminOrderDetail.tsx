import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useParams, Link } from 'react-router-dom';
import { ChevronLeft, Phone, Trash2, Printer, RefreshCw, Clock, MapPin } from 'lucide-react';
import {
  getAdminOrder,
  updateAdminOrderStatus,
  cancelAdminOrder,
  printAdminOrder,
} from '../services/orderService';
import { getAdminKey } from '../services/api';
import { useToast } from '../context/ToastContext';
import { Card, CardContent } from '@/components/shadcn/card';
import { Button } from '@/components/shadcn/button';
import { Badge } from '@/components/shadcn/badge';
import { Skeleton } from '@/components/shadcn/skeleton';
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from '@/components/shadcn/table';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/shadcn/select';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import { useTranslation } from '../context/i18n/useTranslation';
import { format } from 'date-fns';

const TERMINAL_STATUSES = ['completed', 'cancelled'];

const STATUS_ORDER: string[] = [
  'pending',
  'confirmed',
  'preparing',
  'ready',
  'out_for_delivery',
  'completed',
  'cancelled',
  'held',
];

const STATUS_CLASSES: Record<string, string> = {
  pending: 'border-amber-200 bg-amber-50 text-amber-700',
  confirmed: 'border-blue-200 bg-blue-50 text-blue-700',
  preparing: 'border-purple-200 bg-purple-50 text-purple-700',
  ready: 'border-indigo-200 bg-indigo-50 text-indigo-700',
  out_for_delivery: 'border-orange-200 bg-orange-50 text-orange-700',
  completed: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  cancelled: 'border-red-200 bg-red-50 text-red-700',
  held: 'border-zinc-200 bg-zinc-100 text-zinc-600',
};

function isTerminal(status: string): boolean {
  return TERMINAL_STATUSES.includes((status || '').toLowerCase());
}

function statusText(status: string, t: (key: string) => string): string {
  const key = `admin.orders.status.${(status || '').toLowerCase()}`;
  const translated = t(key);
  if (translated && translated !== key) return translated;
  return (status || '')
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function formatDate(value: string | undefined): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return format(d, 'MMM d, yyyy, h:mm a');
}

function money(value: number | null | undefined): string {
  return `₹${(value ?? 0).toFixed(2)}`;
}

export default function AdminOrderDetail() {
  const { t } = useTranslation();
  const [authed] = useState(() => getAdminKey().length > 0);
  const qc = useQueryClient();
  const toast = useToast();
  const { id } = useParams();
  const orderId = id ? Number(id) : NaN;

  const [, setUpdateOpen] = useState(false);
  const [newStatus, setNewStatus] = useState<string>('');
  const [cancelOpen, setCancelOpen] = useState(false);

  const orderQuery = useQuery({
    queryKey: ['admin-order', orderId],
    queryFn: async () => getAdminOrder(orderId),
    enabled: authed && Number.isFinite(orderId),
  });

  const updateStatusMut = useMutation({
    mutationFn: (status: string) => updateAdminOrderStatus(orderId, status),
    onSuccess: () => {
      setUpdateOpen(false);
      setNewStatus('');
      qc.invalidateQueries({ queryKey: ['admin-order', orderId] });
      qc.invalidateQueries({ queryKey: ['admin-orders'] });
      toast.push({ type: 'success', title: t('admin.orders.statusUpdated') });
    },
    onError: (e: Error) => {
      toast.push({ type: 'error', title: e.message || t('error.somethingWentWrong') });
    },
  });

  const cancelMut = useMutation({
    mutationFn: () => cancelAdminOrder(orderId),
    onSuccess: () => {
      setCancelOpen(false);
      qc.invalidateQueries({ queryKey: ['admin-order', orderId] });
      qc.invalidateQueries({ queryKey: ['admin-orders'] });
      toast.push({ type: 'success', title: t('admin.orders.orderCancelled') });
    },
    onError: (e: Error) => {
      setCancelOpen(false);
      toast.push({ type: 'error', title: e.message || t('admin.orders.errorLoading') });
    },
  });

  const printMut = useMutation({
    mutationFn: () => printAdminOrder(orderId),
    onSuccess: () => {
      toast.push({ type: 'success', title: t('admin.orders.orderReprinted') });
    },
    onError: (e: Error) => {
      toast.push({ type: 'error', title: e.message || t('admin.orders.errorLoading') });
    },
  });

  const order = orderQuery.data;
  const terminal = order ? isTerminal(order.status) : false;

  if (!authed) {
    return (
      <div className="max-w-md mx-auto px-4 py-16 text-center">
        <Card className="p-8">
          <CardContent>
            <Printer size={24} className="mx-auto text-muted-foreground" />
            <h1 className="font-bold mt-3">{t('admin.orderDetail.title')}</h1>
            <p className="text-sm text-muted-foreground mt-1">
              Sign in via <a href="/admin" className="text-orange-600 underline">Orders</a> first.
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (orderQuery.isPending) {
    return (
      <div className="page-container py-8">
        <Card className="mx-auto max-w-2xl p-8">
          <CardContent>
            <div className="flex gap-4">
              <Skeleton className="h-10 w-40" /><Skeleton className="h-10 w-32" />
            </div>
            <div className="mt-4 space-y-2">
              <Skeleton className="h-4 w-1/3" /><Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-4 w-1/2" /><Skeleton className="h-4 w-1/2" />
              <Skeleton className="h-4 w-1/4" />
            </div>
            <div className="mt-6">
              <Skeleton className="h-4 w-full" /><Skeleton className="h-4 w-3/4" />
              <Skeleton className="h-4 w-full" /><Skeleton className="h-4 w-3/4" />
              <Skeleton className="h-4 w-full" /><Skeleton className="h-4 w-3/4" />
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (orderQuery.isError || !order) {
    return (
      <div className="page-container py-8">
        <Card className="mx-auto max-w-md p-8 text-center">
          <CardContent>
            <p className="text-destructive">
              {orderQuery.error instanceof Error ? orderQuery.error.message : t('admin.orderDetail.notFound')}
            </p>
            <Link
              to="/admin/orders"
              className="mt-4 inline-flex items-center gap-2 text-sm text-orange-600 underline"
            >
              <ChevronLeft size={14} /> {t('admin.orderDetail.back')}
            </Link>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="page-container py-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <Link to="/admin/orders" className="inline-flex items-center gap-2 text-sm text-zinc-600 hover:text-zinc-900 mb-2">
            <ChevronLeft size={14} /> {t('admin.orderDetail.back')}
          </Link>
          <div className="flex items-center gap-2 mb-1">
            <span className="text-xs font-mono font-bold text-zinc-900">{order.order_number}</span>
            <Badge className={`px-2.5 py-0.5 rounded text-[10px] font-medium border ${STATUS_CLASSES[order.status] ?? STATUS_CLASSES.held}`}>
              {statusText(order.status, t)}
            </Badge>
          </div>
          <h1 className="text-2xl font-heading font-bold">Order #{order.order_number}</h1>
          <p className="text-sm text-muted-foreground flex items-center gap-2">
            <Clock size={14} className="shrink-0" /> {formatDate(order.created_at)}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {!terminal && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setNewStatus(order.status);
                setUpdateOpen(true);
              }}
            >
              <RefreshCw size={14} /> {t('admin.orderDetail.updateStatus')}
            </Button>
          )}
          {!terminal && (
            <button
              type="button"
              onClick={() => setCancelOpen(true)}
              className="p-1.5 text-zinc-400 hover:bg-red-50 hover:text-red-600 rounded transition-colors"
              title={t('admin.orderDetail.cancelOrder')}
            >
              <Trash2 size={14} />
            </button>
          )}
          <button
            type="button"
            onClick={() => printMut.mutate()}
            className="p-1.5 text-zinc-400 hover:bg-orange-50 hover:text-orange-600 rounded transition-colors"
            title={t('admin.orderDetail.reprintOrder')}
          >
            <Printer size={14} />
          </button>
        </div>
      </div>

      <Card className="overflow-hidden">
        <CardContent className="p-6">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4 mb-6">
            <div className="p-4 bg-muted/50 rounded-xl">
              <div className="text-xs text-muted-foreground">{t('admin.orderDetail.customer')}</div>
              <div className="text-lg font-semibold break-words">{order.customer_name}</div>
            </div>
            <div className="p-4 bg-muted/50 rounded-xl">
              <div className="text-xs text-muted-foreground flex items-center gap-1.5">
                <Phone size={14} className="shrink-0" /> {t('admin.orders.phone')}
              </div>
              <div className="text-lg font-semibold">{order.customer_phone}</div>
            </div>
            <div className="p-4 bg-muted/50 rounded-xl">
              <div className="text-xs text-muted-foreground">{t('admin.orderDetail.orderType')}</div>
              <div className="text-lg font-semibold">
                <Badge className="border border-zinc-200 bg-zinc-50 text-zinc-600">
                  {statusText(order.order_type, t)}
                </Badge>
              </div>
            </div>
            <div className="p-4 bg-muted/50 rounded-xl">
              <div className="text-xs text-muted-foreground">{t('admin.orderDetail.paymentMethod')}</div>
              <div className="text-lg font-semibold">
                <Badge className="border border-zinc-200 bg-zinc-50 text-zinc-600">
                  {statusText(order.payment_method, t)}
                </Badge>
              </div>
            </div>
          </div>

          {order.address || order.landmark ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground mb-6">
              <MapPin size={14} className="shrink-0" />
              <span className="line-clamp-1">{order.address || '—'}</span>
              {order.landmark && <span className="mx-1">·</span>}
              {order.landmark && <span>{order.landmark}</span>}
            </div>
          ) : null}

          <div className="mb-6">
            <h2 className="text-lg font-semibold mb-3">{t('admin.orderDetail.items')}</h2>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('admin.orderDetail.item')}</TableHead>
                    <TableHead className="text-center">{t('admin.orderDetail.qty')}</TableHead>
                    <TableHead className="text-center">{t('admin.orderDetail.sizeCrust')}</TableHead>
                    <TableHead>{t('admin.orderDetail.addons')}</TableHead>
                    <TableHead className="text-right">{t('admin.orderDetail.unitPrice')}</TableHead>
                    <TableHead className="text-right">{t('admin.orderDetail.lineTotal')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody className="divide-y border-stone-100">
                  {order.items.map((item) => (
                    <TableRow key={item.id ?? item.name} className="hover:bg-stone-50/50">
                      <TableCell className="text-xs text-zinc-900">{item.name}</TableCell>
                      <TableCell className="text-xs text-center text-zinc-600 font-mono">
                        {item.quantity}
                      </TableCell>
                      <TableCell className="text-xs text-center text-zinc-600">
                        {item.size || item.crust ? [
                          item.size && <span key="size">{item.size}</span>,
                          item.crust && <span key="crust" className="mx-1">/</span>,
                          item.crust && <span key="crust-val">{item.crust}</span>,
                        ] : '—'}
                      </TableCell>
                      <TableCell className="text-xs text-zinc-500">
                        {item.addons?.length ? (
                          item.addons.map((a) => a.name).join(', ')
                        ) : (
                          '—'
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-right font-mono text-zinc-900">
                        {money(item.unit_price)}
                      </TableCell>
                      <TableCell className="text-xs text-right font-mono text-zinc-900">
                        {money(item.line_total)}
                      </TableCell>
                    </TableRow>
                  ))}
                  {order.items.length === 0 && (
                    <TableRow>
                      <TableCell className="px-4 py-4 text-center text-zinc-500" colSpan={6}>
                        No items.
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          </div>

          <div className="mt-6">
            <h2 className="text-lg font-semibold mb-3">{t('admin.orderDetail.totals')}</h2>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
              <div className="border border-border rounded-lg p-3 bg-stone-50">
                <div className="text-muted-foreground">{t('admin.orderDetail.subtotal')}</div>
                <div className="font-mono text-zinc-900">{money(order.subtotal)}</div>
              </div>
              <div className="border border-border rounded-lg p-3 bg-stone-50">
                <div className="text-muted-foreground">{t('admin.orderDetail.deliveryFee')}</div>
                <div className="font-mono text-zinc-900">{money(order.delivery_fee)}</div>
              </div>
              <div className="border border-border rounded-lg p-3 bg-stone-50">
                <div className="text-muted-foreground">{t('admin.orderDetail.tax')}</div>
                <div className="font-mono text-zinc-900">{money(order.tax_amount)}</div>
              </div>
              <div className="border border-border rounded-lg p-3 bg-stone-50">
                <div className="text-muted-foreground">{t('admin.orderDetail.discount')}</div>
                <div className="font-mono text-zinc-900">-{money(order.discount)}</div>
              </div>
              <div className="border border-border rounded-lg p-3 bg-stone-50">
                <div className="text-muted-foreground">{t('admin.orderDetail.tip')}</div>
                <div className="font-mono text-zinc-900">{money(order.tip_amount)}</div>
              </div>
              <div className="border border-border rounded-lg p-3 bg-stone-50">
                <div className="text-muted-foreground">{t('admin.orderDetail.container')}</div>
                <div className="font-mono text-zinc-900">{money(order.container_charge)}</div>
              </div>
              <div className="border border-zinc-300 rounded-lg p-3">
                <div className="text-muted-foreground">{t('admin.orderDetail.total')}</div>
                <div className="font-semibold font-mono text-zinc-900">{money(order.total)}</div>
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {!terminal && (
        <div className="mt-6 flex items-center gap-2">
          <Select
            value={newStatus}
            onValueChange={(v) => setNewStatus(String(v))}
          >
            <SelectTrigger className="w-48">
              <SelectValue placeholder={t('admin.orderDetail.status')}>{newStatus || statusText(order.status, t)}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {STATUS_ORDER.map((s) => (
                <SelectItem key={s} value={s}>{statusText(s, t)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            disabled={!newStatus || newStatus === order.status || updateStatusMut.isPending}
            onClick={() => updateStatusMut.mutate(newStatus)}
          >
            {updateStatusMut.isPending ? t('common.saving') : t('admin.orderDetail.updateStatus')}
          </Button>
        </div>
      )}

      <ConfirmDialog
        open={cancelOpen}
        title={t('admin.orderDetail.cancelOrder')}
        message={t('admin.orders.cancelConfirm')}
        confirmLabel={t('admin.orders.cancel')}
        cancelLabel={t('common.cancel')}
        danger
        onConfirm={() => cancelMut.mutate()}
        onCancel={() => setCancelOpen(false)}
      />
    </div>
  );
}
