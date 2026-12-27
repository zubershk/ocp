import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useParams, Link, useNavigate } from 'react-router-dom';
import { ChevronLeft, ChevronRight, Phone, MapPin, Clock, CreditCard, RefreshCw, Delete } from 'lucide-react';
import { getAdminKey } from '../services/api';
import { useToast } from '../context/ToastContext';
import { getCustomer, deleteCustomer, listCustomerOrders } from '../services/customerService';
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
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import { useTranslation } from '../context/i18n/useTranslation';
import { format, isValid } from 'date-fns';

const PAGE_LIMIT = 20;

function formatDate(value: string | undefined): string {
  if (!value) return '—';
  const d = new Date(value);
  if (!isValid(d)) return '—';
  return format(d, 'MMM d, yyyy');
}

function money(value: number | null | undefined): string {
  return `₹${(value ?? 0).toFixed(2)}`;
}

function statusBadge(status: string): string {
  switch ((status || '').toLowerCase()) {
    case 'delivered':
    case 'completed':
      return 'border-emerald-200 bg-emerald-50 text-emerald-700';
    case 'pending':
      return 'border-amber-200 bg-amber-50 text-amber-700';
    case 'cancelled':
      return 'border-red-200 bg-red-50 text-red-700';
    default:
      return 'border-zinc-200 bg-zinc-100 text-zinc-600';
  }
}

export default function CustomerDetail() {
  const { t } = useTranslation();
  const [authed] = useState(() => getAdminKey().length > 0);
  const qc = useQueryClient();
  const toast = useToast();
  const { id } = useParams();
  const navigate = useNavigate();
  const customerId = id ? Number(id) : NaN;

  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [orderLimit, setOrderLimit] = useState(PAGE_LIMIT);
  const [orderOffset, setOrderOffset] = useState(0);

  const customerQuery = useQuery({
    queryKey: ['admin-customer', customerId],
    queryFn: async () => {
      const data = await getCustomer(customerId);
      return data.customer;
    },
    enabled: authed && Number.isFinite(customerId),
  });

  const ordersQuery = useQuery({
    queryKey: ['admin-customer-orders', customerId, orderLimit, orderOffset],
    queryFn: async () => {
      const data = await listCustomerOrders(customerId, {
        limit: orderLimit,
        offset: orderOffset,
      });
      return data;
    },
    enabled: authed && Number.isFinite(customerId),
  });

  const deleteMut = useMutation({
    mutationFn: (id: number) => deleteCustomer(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-customer', customerId] });
      setDeleteOpen(false);
      setDeletingId(null);
      navigate('/admin/customers');
      toast.push({ type: 'success', title: t('admin.customers.customerDeleted') });
    },
    onError: (e: Error) => {
      toast.push({ type: 'error', title: e.message || 'Failed to delete customer' });
    },
  });

  const customer = customerQuery.data;
  const orders = ordersQuery.data?.orders ?? [];
  const totalOrders = ordersQuery.data?.total ?? 0;
  const orderPage = Math.max(1, Math.floor(orderOffset / orderLimit) + 1);
  const orderPageCount = Math.max(1, Math.ceil(totalOrders / orderLimit));

  if (!authed) {
    return (
      <div className="max-w-md mx-auto px-4 py-16 text-center">
        <Card className="p-8">
          <CardContent>
            <CreditCard size={24} className="mx-auto text-muted-foreground" />
            <h1 className="font-bold mt-3">{t('admin.customers.title')}</h1>
            <p className="text-sm text-muted-foreground mt-1">
              Sign in via <a href="/admin" className="text-orange-600 underline">Orders</a> first.
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (customerQuery.isPending) {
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

  if (customerQuery.isError || !customer) {
    return (
      <div className="page-container py-8">
        <Card className="mx-auto max-w-md p-8 text-center">
          <CardContent>
            <p className="text-destructive">
              {customerQuery.error instanceof Error ? customerQuery.error.message : 'Customer not found.'}
            </p>
            <Link to="/admin/customers" className="mt-4 inline-flex items-center gap-2 text-sm text-orange-600 underline">
              <ChevronLeft size={14} /> {t('common.back')}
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
          <Link to="/admin/customers" className="inline-flex items-center gap-2 text-sm text-zinc-600 hover:text-zinc-900 mb-2">
            <ChevronLeft size={14} /> {t('common.back')}
          </Link>
          <h1 className="text-2xl font-heading font-bold">{customer.name}</h1>
          <p className="text-sm text-muted-foreground flex items-center gap-2">
            <Phone size={14} className="shrink-0" /> {customer.whatsapp_number}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => navigate('/admin/customers')}>
            {t('admin.customers.viewOrders')}
          </Button>
          <button
            type="button"
            onClick={() => { setDeletingId(customer.id); setDeleteOpen(true); }}
            className="p-1.5 text-zinc-400 hover:bg-red-50 hover:text-red-600 rounded transition-colors"
            title={t('admin.customers.deleteCustomer')}
          >
            <Delete size={14} />
          </button>
        </div>
      </div>

      <Card className="overflow-hidden">
        <CardContent className="p-6">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4 mb-6">
            <div className="p-4 bg-muted/50 rounded-xl">
              <div className="text-xs text-muted-foreground">{t('admin.customers.phone')}</div>
              <div className="text-lg font-semibold">{customer.whatsapp_number}</div>
            </div>
            <div className="p-4 bg-muted/50 rounded-xl">
              <div className="text-xs text-muted-foreground">Email</div>
              <div className="text-lg font-semibold">{customer.email || '—'}</div>
            </div>
            <div className="p-4 bg-muted/50 rounded-xl">
              <div className="text-xs text-muted-foreground">{t('admin.customers.totalOrders')}</div>
              <div className="text-lg font-semibold">{customer.total_orders}</div>
            </div>
            <div className="p-4 bg-muted/50 rounded-xl">
              <div className="text-xs text-muted-foreground">{t('admin.customers.totalSpent')}</div>
              <div className="text-lg font-semibold">{money(customer.total_spent)}</div>
            </div>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
            <div className="p-4 bg-muted/50 rounded-xl">
              <div className="text-xs text-muted-foreground">{t('admin.customers.address')}</div>
              <div className="text-sm text-zinc-900 break-words">{customer.default_address || '—'}</div>
            </div>
            <div className="p-4 bg-muted/50 rounded-xl">
              <div className="text-xs text-muted-foreground">{t('admin.customers.landmark')}</div>
              <div className="text-sm text-zinc-900 break-words">{customer.landmark || '—'}</div>
            </div>
          </div>
          <div className="flex items-center gap-2 pt-4 text-xs text-muted-foreground">
            <MapPin size={14} className="shrink-0" />
            <span>{customer.default_address || '—'}</span>
            {customer.landmark && (
              <>
                <span className="mx-1">·</span>
                <Clock size={14} className="shrink-0" />
                <span>{customer.landmark}</span>
              </>
            )}
            <span className="mx-1">·</span>
            <span>{formatDate(customer.last_seen_at)}</span>
          </div>
        </CardContent>
      </Card>

      <div className="flex items-center justify-between mb-4">
        <h2 className="text-lg font-semibold">{t('admin.customers.orderHistory')}</h2>
        <button
          type="button"
          onClick={() => {
            setOrderLimit(PAGE_LIMIT);
            setOrderOffset(0);
          }}
          className="text-xs text-orange-600 hover:underline"
          disabled={ordersQuery.isPending}
        >
          <RefreshCw size={12} className="mr-1" /> {ordersQuery.isPending ? 'Refreshing...' : 'Refresh'}
        </button>
      </div>

      <Card className="overflow-hidden">
        <CardContent className="p-0">
          {ordersQuery.isPending ? (
            <div className="p-8 text-center">
              <Skeleton className="h-4 w-1/2 mx-auto" /><Skeleton className="h-4 w-1/2 mx-auto mt-2" />
              <Skeleton className="h-4 w-1/2 mx-auto mt-2" />
            </div>
          ) : orders.length === 0 ? (
            <div className="p-8 text-center">
              <p className="text-zinc-500">{t('admin.customers.noOrders')}</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('admin.customers.orderNumber')}</TableHead>
                    <TableHead>{t('admin.customers.orderDate')}</TableHead>
                    <TableHead>{t('admin.customers.orderStatus')}</TableHead>
                    <TableHead className="text-right">{t('admin.customers.orderTotal')}</TableHead>
                    <TableHead className="text-right">Payment</TableHead>
                    <TableHead className="text-right">Type</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {orders.map((o) => (
                    <TableRow key={o.id} className="hover:bg-stone-50/50">
                      <TableCell className="text-xs font-mono text-zinc-900">{o.order_number}</TableCell>
                      <TableCell className="text-xs text-zinc-600">{formatDate(o.created_at)}</TableCell>
                      <TableCell className="text-xs">
                        <Badge className={statusBadge(o.status)}>{o.status.charAt(0).toUpperCase() + o.status.slice(1)}</Badge>
                      </TableCell>
                      <TableCell className="text-xs text-right font-mono text-zinc-900">{money(o.total)}</TableCell>
                      <TableCell className="text-xs text-right text-zinc-600">{o.payment_method}</TableCell>
                      <TableCell className="text-xs text-right text-zinc-600">{o.order_type}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <div className="px-4 pt-4 border-t border-stone-100 flex items-center justify-between">
            <div className="text-xs text-zinc-500">
              Showing {orders.length} of {totalOrders}
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={orderPage === 1 || ordersQuery.isPending}
                onClick={() => setOrderOffset(Math.max(0, orderOffset - orderLimit))}
              >
                <ChevronLeft size={14} /> Prev
              </Button>
              <span className="text-xs text-zinc-600 font-medium">
                Page {orderPage} of {orderPageCount}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={orderOffset + orderLimit >= totalOrders || ordersQuery.isPending}
                onClick={() => setOrderOffset(orderOffset + orderLimit)}
              >
                Next <ChevronRight size={14} />
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={deleteOpen}
        title={t('admin.customers.deleteCustomer')}
        message={t('admin.customers.confirmDelete')}
        confirmLabel={t('admin.customers.deleteCustomer')}
        cancelLabel={t('admin.customers.cancel')}
        danger
        onConfirm={() => {
          if (deletingId !== null) deleteMut.mutate(deletingId);
        }}
        onCancel={() => setDeleteOpen(false)}
      />
    </div>
  );
}
