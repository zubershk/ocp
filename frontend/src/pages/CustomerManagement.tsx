import { useState, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Search, Edit3, Delete, Phone, ChevronLeft, ChevronRight, CreditCard } from 'lucide-react';
import { getAdminKey } from '../services/api';
import { useToast } from '../context/ToastContext';
import {
  listCustomers,
  updateCustomer,
  deleteCustomer,
  type Customer,
} from '../services/customerService';
import { Card, CardContent } from '@/components/shadcn/card';
import { Input } from '@/components/shadcn/input';
import { Button } from '@/components/shadcn/button';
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
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/shadcn/dialog';
import ConfirmDialog from '@/components/ui/ConfirmDialog';
import { useTranslation } from '../context/i18n/useTranslation';
import { format } from 'date-fns';

const PAGE_LIMIT = 20;

function formatDate(value: string | undefined): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return format(d, 'MMM d, yyyy');
}

function money(value: number | null | undefined): string {
  return `₹${(value ?? 0).toFixed(2)}`;
}

export default function CustomerManagement() {
  const { t } = useTranslation();
  const [authed] = useState(() => getAdminKey().length > 0);
  const qc = useQueryClient();
  const toast = useToast();

  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [limit] = useState(PAGE_LIMIT);
  const [offset, setOffset] = useState(0);

  const [editOpen, setEditOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [editing, setEditing] = useState<Customer | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [nameError, setNameError] = useState('');

  const [formName, setFormName] = useState('');
  const [formAddress, setFormAddress] = useState('');
  const [formLandmark, setFormLandmark] = useState('');

  // Debounce search ~300ms and reset to the first page.
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
      setOffset(0);
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);

  const customersQuery = useQuery({
    queryKey: ['admin-customers', debouncedSearch, limit, offset],
    queryFn: async () => {
      const data = await listCustomers({
        search: debouncedSearch || undefined,
        limit,
        offset,
      });
      return data;
    },
    enabled: authed,
  });

  const editMut = useMutation({
    mutationFn: ({ id, body }: { id: number; body: { name?: string; default_address?: string; landmark?: string } }) =>
      updateCustomer(id, body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-customers'] });
      setEditOpen(false);
      setEditing(null);
      setNameError('');
      toast.push({ type: 'success', title: t('admin.customers.customerUpdated') });
    },
    onError: (e: Error) => {
      toast.push({ type: 'error', title: e.message || 'Failed to update customer' });
    },
  });

  const deleteMut = useMutation({
    mutationFn: (id: number) => deleteCustomer(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-customers'] });
      setDeleteOpen(false);
      setDeletingId(null);
      toast.push({ type: 'success', title: t('admin.customers.customerDeleted') });
    },
    onError: (e: Error) => {
      toast.push({ type: 'error', title: e.message || 'Failed to delete customer' });
    },
  });

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    if (!formName.trim()) {
      setNameError(t('common.requiredField'));
      return;
    }
    if (!editing) return;
    editMut.mutate({
      id: editing.id,
      body: { name: formName, default_address: formAddress, landmark: formLandmark },
    });
  };

  const openEdit = (c: Customer) => {
    setEditing(c);
    setFormName(c.name);
    setFormAddress(c.default_address);
    setFormLandmark(c.landmark);
    setNameError('');
    setEditOpen(true);
  };

  const openDelete = (id: number) => {
    const customer = customers.find((c) => c.id === id);
    if (customer && customer.total_orders > 0) {
      toast.push({
        type: 'error',
        title: t('admin.customers.cannotDeleteWithOrders'),
      });
      return;
    }
    setDeletingId(id);
    setDeleteOpen(true);
  };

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

  const { customers = [], total = 0 } = customersQuery.data ?? {};
  const isLoading = customersQuery.isPending;
  const isEmpty = !isLoading && customers.length === 0;
  const page = Math.max(1, Math.floor(offset / limit) + 1);
  const pageCount = Math.max(1, Math.ceil(total / limit));

  return (
    <div className="page-container py-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-2xl font-heading font-bold">{t('admin.customers.title')}</h1>
          <p className="text-sm text-muted-foreground">{t('admin.customers.subtitle')}</p>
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
                  placeholder={t('admin.customers.search')}
                  className="w-full pl-9"
                />
              </div>
            </div>
          </div>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('admin.customers.name')}</TableHead>
                  <TableHead>{t('admin.customers.phone')}</TableHead>
                  <TableHead>{t('admin.customers.address')}</TableHead>
                  <TableHead>{t('admin.customers.landmark')}</TableHead>
                  <TableHead className="text-right">{t('admin.customers.totalOrders')}</TableHead>
                  <TableHead className="text-right">{t('admin.customers.totalSpent')}</TableHead>
                  <TableHead>{t('admin.customers.lastSeen')}</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  [...Array(5)].map((_, i) => (
                    <TableRow key={i} className="animate-pulse">
                      <TableCell><Skeleton className="h-4 w-24" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-20" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-32" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-24" /></TableCell>
                      <TableCell className="text-right"><Skeleton className="h-4 w-8" /></TableCell>
                      <TableCell className="text-right"><Skeleton className="h-4 w-16" /></TableCell>
                      <TableCell><Skeleton className="h-4 w-24" /></TableCell>
                      <TableCell className="text-right"><Skeleton className="h-4 w-10" /><Skeleton className="h-4 w-10" /></TableCell>
                    </TableRow>
                  ))
                ) : (
                  <>
                    {customers.map((c) => (
                      <TableRow key={c.id} className="hover:bg-stone-50/50">
                        <TableCell className="text-zinc-900">
                          <Link to={`/admin/customers/${c.id}`} className="font-medium hover:underline">
                            {c.name}
                          </Link>
                        </TableCell>
                        <TableCell className="text-xs text-zinc-600 flex items-center gap-2">
                          <Phone size={12} className="shrink-0" /> {c.whatsapp_number}
                        </TableCell>
                        <TableCell className="text-xs text-zinc-600">{c.default_address || '—'}</TableCell>
                        <TableCell className="text-xs text-zinc-600">{c.landmark || '—'}</TableCell>
                        <TableCell className="text-xs text-right font-mono text-zinc-900">
                          {c.total_orders}
                        </TableCell>
                        <TableCell className="text-xs text-right font-mono text-zinc-900">
                          {money(c.total_spent)}
                        </TableCell>
                        <TableCell className="text-xs text-zinc-500">{formatDate(c.last_seen_at)}</TableCell>
                        <TableCell className="text-right">
                          <div className="flex items-center justify-end gap-1">
                            <button
                              type="button"
                              onClick={() => openEdit(c)}
                              className="p-1.5 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-900 rounded transition-colors"
                              title={t('admin.customers.editCustomer')}
                            >
                              <Edit3 size={14} />
                            </button>
                            <button
                              type="button"
                              onClick={() => openDelete(c.id)}
                              className="p-1.5 text-zinc-400 hover:bg-red-50 hover:text-red-600 rounded transition-colors"
                              title={t('admin.customers.deleteCustomer')}
                            >
                              <Delete size={14} />
                            </button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                    {isEmpty && (
                      <TableRow>
                        <TableCell className="px-4 py-8 text-center text-zinc-500" colSpan={8}>
                          {t('admin.customers.noCustomers')}
                        </TableCell>
                      </TableRow>
                    )}
                  </>
                )}
              </TableBody>
            </Table>
          </div>
          <div className="px-4 pt-4 border-t border-stone-100 flex items-center justify-between">
            <div className="text-xs text-zinc-500">
              Showing {customers.length} of {total}
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={page === 1 || isLoading}
                onClick={() => setOffset(Math.max(0, offset - limit))}
              >
                <ChevronLeft size={14} /> Prev
              </Button>
              <span className="text-xs text-zinc-600 font-medium">
                Page {page} of {pageCount}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={offset + limit >= total || isLoading}
                onClick={() => setOffset(offset + limit)}
              >
                Next <ChevronRight size={14} />
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      <Dialog open={editOpen} onOpenChange={setEditOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editing ? t('admin.customers.editCustomer') : 'New Customer'}</DialogTitle>
            <DialogDescription>{t('admin.customers.saveChanges')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSave} className="space-y-4">
            <div className="space-y-2">
              <label htmlFor="cm-name" className="text-xs font-semibold text-zinc-600">
                {t('admin.customers.name')}
              </label>
              <Input
                id="cm-name"
                value={formName}
                onChange={(e) => setFormName(e.target.value)}
                placeholder={t('admin.customers.name')}
                className={nameError ? 'border-red-500' : ''}
              />
              {nameError && <p className="text-xs text-destructive">{nameError}</p>}
            </div>
            <div className="space-y-2">
              <label htmlFor="cm-address" className="text-xs font-semibold text-zinc-600">
                {t('admin.customers.address')}
              </label>
              <Input
                id="cm-address"
                value={formAddress}
                onChange={(e) => setFormAddress(e.target.value)}
                placeholder={t('admin.customers.address')}
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="cm-landmark" className="text-xs font-semibold text-zinc-600">
                {t('admin.customers.landmark')}
              </label>
              <Input
                id="cm-landmark"
                value={formLandmark}
                onChange={(e) => setFormLandmark(e.target.value)}
                placeholder={t('admin.customers.landmark')}
              />
            </div>
            <DialogFooter>
              <button
                type="button"
                onClick={() => {
                  setEditOpen(false);
                  setEditing(null);
                  setNameError('');
                }}
                className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium hover:bg-accent hover:text-accent-foreground transition-colors"
              >
                {t('admin.customers.cancel')}
              </button>
              <button type="submit" className="rounded-md bg-brand-600 px-4 py-2 text-sm font-medium text-white hover:bg-brand-700 transition-colors">
                {t('admin.customers.saveChanges')}
              </button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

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
