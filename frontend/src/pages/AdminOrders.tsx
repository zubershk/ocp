import { useState, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Search, ChevronLeft, ChevronRight, Eye, Trash2, Printer } from 'lucide-react';
import {
  listOrders,
  cancelAdminOrder,
  printAdminOrder,
} from '../services/orderService';
import { getAdminKey } from '../services/api';
import { useToast } from '../context/ToastContext';
import { Card, CardContent } from '@/components/shadcn/card';
import { Input } from '@/components/shadcn/input';
import { Button } from '@/components/shadcn/button';
import { Badge } from '@/components/shadcn/badge';
import { Skeleton } from '@/components/shadcn/skeleton';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/shadcn/select';
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from '@/components/shadcn/table';
import EmptyState from '@/components/ui/EmptyState';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import { useTranslation } from '../context/i18n/useTranslation';
import { format } from 'date-fns';

const PAGE_LIMIT = 20;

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
  if (!value) return 'â€”';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return 'â€”';
  return format(d, 'MMM d, yyyy, h:mm a');
}

function money(value: number | null | undefined): string {
  return `â‚¹${(value ?? 0).toFixed(2)}`;
}

export default function AdminOrders() {
  const { t } = useTranslation();
  const [authed] = useState(() => getAdminKey().length > 0);
  const qc = useQueryClient();
  const toast = useToast();

  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | (typeof STATUS_ORDER)[number]>('all');
  const [limit] = useState(PAGE_LIMIT);
  const [offset, setOffset] = useState(0);

  // Dialog state for cancel / reprint confirmations.
  const [actionOpen, setActionOpen] = useState(false);
  const [actionType, setActionType] = useState<'cancel' | 'reprint'>('cancel');
  const [actionId, setActionId] = useState<number | null>(null);

  // Debounce search ~300ms and reset to the first page.
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
      setOffset(0);
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);

  const ordersQuery = useQuery({
    queryKey: ['admin-orders', debouncedSearch, statusFilter, limit, offset],
    queryFn: async () =>
      listOrders({
        search: debouncedSearch || undefined,
        status: statusFilter === 'all' ? undefined : statusFilter,
        limit,
        offset,
      }),
    enabled: authed,
  });

  const cancelMut = useMutation({
    mutationFn: (id: number) => cancelAdminOrder(id),
    onSuccess: () => {
      setActionOpen(false);
      setActionId(null);
      qc.invalidateQueries({ queryKey: ['admin-orders'] });
      toast.push({ type: 'success', title: t('admin.orders.orderCancelled') });
    },
    onError: (e: Error) => {
      setActionOpen(false);
      setActionId(null);
      toast.push({ type: 'error', title: e.message || t('admin.orders.errorLoading') });
    },
  });

  const printMut = useMutation({
    mutationFn: (id: number) => printAdminOrder(id),
    onSuccess: () => {
      setActionOpen(false);
      setActionId(null);
      qc.invalidateQueries({ queryKey: ['admin-orders'] });
      toast.push({ type: 'success', title: t('admin.orders.orderReprinted') });
    },
    onError: (e: Error) => {
      setActionOpen(false);
      setActionId(null);
      toast.push({ type: 'error', title: e.message || t('admin.orders.errorLoading') });
    },
  });

  const onActionConfirm = () => {
    if (actionId === null) return;
    if (actionType === 'cancel') cancelMut.mutate(actionId);
    else printMut.mutate(actionId);
  };

  const orders = ordersQuery.data?.items ?? [];
  const total = ordersQuery.data?.total ?? 0;
  const isLoading = ordersQuery.isPending;
  const hasMore = orders.length === limit;
  const page = Math.max(1, Math.floor(offset / limit) + 1);
  const pageCount = Math.max(1, total ? Math.ceil(total / limit) : 1);
  const isEmpty = !isLoading && orders.length === 0;

  if (!authed) {
    return (
      <div className="max-w-md mx-auto px-4 py-16 text-center">
        <Card className="p-8">
          <CardContent>
            <Eye size={24} className="mx-auto text-muted-foreground" />
            <h1 className="font-bold mt-3">{t('admin.orders.title')}</h1>
            <p className="text-sm text-muted-foreground mt-1">
              Sign in via <a href="/admin" className="text-orange-600 underline">Orders</a> first.
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="page-container py-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-2xl font-heading font-bold">{t('admin.orders.title')}</h1>
          <p className="text-sm text-muted-foreground">{t('admin.orders.subtitle')}</p>
        </div>
      </div>

      <Card className="overflow-hidden">
        <CardContent className="p-0">
          <div className="p-4 border-b border-stone-100">
            <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
              <div className="w-full md:w-96 relative">
                <Search size={14} className="absolute left-3 top-3 text-zinc-400" />
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t('admin.orders.search')}
                  className="w-full pl-9"
                />
              </div>
              <div className="w-full md:w-64">
                <div className="space-y-2">
                  <SelectLabel className="ml-1">{t('admin.orders.status')}</SelectLabel>
                  <Select
                    value={statusFilter}
                    onValueChange={(v) => {
                      setStatusFilter(v as typeof statusFilter);
                      setOffset(0);
                    }}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue placeholder={t('admin.orders.all')}>
                        {statusFilter === 'all' ? t('admin.orders.all') : statusText(statusFilter, t)}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem key="all" value="all">
                        {t('admin.orders.all')}
                      </SelectItem>
                      {STATUS_ORDER.map((s) => (
                        <SelectItem key={s} value={s}>
                          {statusText(s, t)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </div>
          </div>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('admin.orders.orderNumber')}</TableHead>
                  <TableHead>{t('admin.orders.customer')}</TableHead>
                  <TableHead>{t('admin.orders.phone')}</TableHead>
                  <TableHead>{t('admin.orders.type')}</TableHead>
                  <TableHead>{t('admin.orders.payment')}</TableHead>
                  <TableHead>{t('admin.orders.status')}</TableHead>
                  <TableHead className="text-right">{t('admin.orders.total')}</TableHead>
                  <TableHead className="text-right">{t('admin.orders.date')}</TableHead>
                  <TableHead className="text-right">{t('admin.orders.actions')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  [...Array(5)].map((_, i) => (
                    <TableRow key={i} className="animate-pulse">
                      <TableCell><Skeleton className="h-4 w-24 font-mono" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-32" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-24" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-16" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-16" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-20" /></TableCell>
                      <TableCell className="text-right"><Skeleton className="h-4 w-16" /></TableCell>
                      <TableCell className="text-right"><Skeleton className="h-4 w-24" /></TableCell>
                      <TableCell className="text-right"><Skeleton className="h-4 w-8" /><Skeleton className="h-4 w-8" /></TableCell>
                    </TableRow>
                  ))
                ) : (
                  <>
                    {orders.map((o) => (
                      <TableRow key={o.id} className="hover:bg-stone-50/50">
                        <TableCell className="text-xs font-mono text-zinc-900">
                          <Link
                            to={`/admin/orders/${o.id}`}
                            className="font-medium hover:underline"
                          >
                            {o.order_number}
                          </Link>
                        </TableCell>
                        <TableCell className="text-xs text-zinc-900">{o.customer_name}</TableCell>
                        <TableCell className="text-xs text-zinc-600">{o.customer_phone}</TableCell>
                        <TableCell className="text-xs text-zinc-600">
                          <Badge className="border border-zinc-200 bg-zinc-50 text-zinc-600">
                            {statusText(o.order_type, t)}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-xs text-zinc-600">
                          <Badge className="border border-zinc-200 bg-zinc-50 text-zinc-600">
                            {statusText(o.payment_method, t)}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-xs">
                          <Badge className={`px-2.5 py-0.5 rounded text-[10px] font-medium border ${STATUS_CLASSES[o.status] ?? STATUS_CLASSES.held}`}>
                            {statusText(o.status, t)}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-xs text-right font-mono text-zinc-900">
                          {money(o.total)}
                        </TableCell>
                        <TableCell className="text-xs text-zinc-500 text-right">
                          {formatDate(o.created_at)}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex items-center justify-end gap-1">
                            <Link
                              to={`/admin/orders/${o.id}`}
                              className="p-1.5 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-900 rounded transition-colors"
                              title={t('admin.orders.view')}
                            >
                              <Eye size={12} />
                            </Link>
                            {!isTerminal(o.status) && !o.has_payments && (
                              <button
                                type="button"
                                onClick={() => {
                                  setActionType('cancel');
                                  setActionId(o.id);
                                  setActionOpen(true);
                                }}
                                className="p-1.5 text-zinc-400 hover:bg-red-50 hover:text-red-600 rounded transition-colors"
                                title={t('admin.orders.cancel')}
                              >
                                <Trash2 size={12} />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setActionType('reprint');
                                setActionId(o.id);
                                setActionOpen(true);
                              }}
                              className="p-1.5 text-zinc-400 hover:bg-orange-50 hover:text-orange-600 rounded transition-colors"
                              title={t('admin.orders.reprint')}
                            >
                              <Printer size={12} />
                            </button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                    {isEmpty && (
                      <TableRow>
                        <TableCell className="px-4 py-8 text-center text-zinc-500" colSpan={9}>
                          {t('admin.orders.noOrders')}
                        </TableCell>
                      </TableRow>
                    )}
                  </>
                )}
              </TableBody>
            </Table>
          </div>
          {!isLoading && isEmpty ? (
            <div className="px-4 py-8 text-center">
              <EmptyState
                title={t('admin.orders.noOrders')}
                description={t('messages.noOrders')}
              />
            </div>
          ) : (
            <div className="px-4 pt-4 border-t border-stone-100 flex items-center justify-between">
              <div className="text-xs text-zinc-500">
                {orders.length > 0
                  ? `${Math.min(offset + 1, offset + orders.length)}â€“${offset + orders.length}${
                      hasMore ? '+' : ''
                    }`
                  : 'â€”'}
                {` ${t('admin.orders.of')} ${total}`}
              </div>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={page === 1 || isLoading}
                  onClick={() => setOffset(Math.max(0, offset - limit))}
                >
                  <ChevronLeft size={14} /> {t('admin.orders.prev')}
                </Button>
                <span className="text-xs text-zinc-600 font-medium">
                  Page {page} of {pageCount}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!hasMore || isLoading}
                  onClick={() => setOffset(offset + limit)}
                >
                  {t('admin.orders.next')} <ChevronRight size={14} />
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={actionOpen}
        title={
          actionType === 'cancel'
            ? t('admin.orders.cancelOrder')
            : t('admin.orders.reprintOrder')
        }
        message={
          actionType === 'cancel'
            ? `${t('admin.orders.cancelConfirm')} ${t('admin.orders.cancelMessage')}`
            : `${t('admin.orders.reprintConfirm')} ${t('admin.orders.reprintMessage')}`
        }
        confirmLabel={actionType === 'cancel' ? t('admin.orders.cancel') : t('admin.orders.reprint')}
        cancelLabel={t('admin.orders.cancel')}
        danger={actionType === 'cancel'}
        onConfirm={onActionConfirm}
        onCancel={() => {
          setActionOpen(false);
          setActionId(null);
        }}
      />
    </div>
  );
}
