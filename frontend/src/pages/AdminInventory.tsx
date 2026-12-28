import { useState, useMemo, useCallback } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Search, Download, Minus, Plus, TrendingDown, Package } from 'lucide-react';
import { adminFetch, getAdminKey } from '../services/api';
import { updateItemStock } from '../services/menuService';
import { useToast } from '../context/ToastContext';
import { Card } from '@/components/shadcn/card';
import { Button } from '@/components/shadcn/button';
import { Input } from '@/components/shadcn/input';
import { Badge } from '@/components/shadcn/badge';
import { Skeleton } from '@/components/shadcn/skeleton';
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/shadcn/table';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/shadcn/dialog';
import { useTranslation } from '../context/i18n/useTranslation';

const DEFAULT_THRESHOLD = 5;

interface AdminMenuItem {
  id: number;
  name: string;
  category_id?: number;
  price?: number;
  available?: boolean;
  stock_quantity?: number;
}

interface AdminMenuResponse { items: AdminMenuItem[]; }

type AdjustMode = 'increase' | 'decrease' | 'set';

function stockStatus(stock: number | undefined, threshold: number): 'in-stock' | 'low-stock' | 'out-of-stock' {
  const qty = stock ?? 0;
  if (qty === 0) return 'out-of-stock';
  if (qty <= threshold) return 'low-stock';
  return 'in-stock';
}

function StockBadge({ stock, threshold }: { stock: number | undefined; threshold: number }) {
  const { t } = useTranslation();
  const status = stockStatus(stock, threshold);
  const label = status === 'in-stock' ? t('inventory.inStock')
    : status === 'low-stock' ? t('inventory.lowStock')
    : t('inventory.outOfStock');
  const base = status === 'out-of-stock' ? 'bg-red-50 border border-red-200 text-red-700'
    : status === 'low-stock' ? 'bg-amber-50 border border-amber-200 text-amber-700'
    : 'bg-emerald-50 border border-emerald-200 text-emerald-700';
  const variant = status === 'out-of-stock' ? 'destructive'
    : status === 'low-stock' ? 'secondary'
    : 'default';
  return (
    <Badge variant={variant} className={base}>
      {label}
    </Badge>
  );
}

export default function AdminInventory() {
  const { t } = useTranslation();
  const [authed] = useState(() => getAdminKey().length > 0);
  const qc = useQueryClient();
  const toast = useToast();
  const [search, setSearch] = useState('');
  const [lowStockOnly, setLowStockOnly] = useState(false);
  const [threshold, setThreshold] = useState(DEFAULT_THRESHOLD);
  const [adjusting, setAdjusting] = useState<AdminMenuItem | null>(null);
  const [adjustMode, setAdjustMode] = useState<AdjustMode>('set');
  const [adjustValue, setAdjustValue] = useState('');

  const menuQuery = useQuery<AdminMenuResponse, Error>({
    queryKey: ['admin-inventory'],
    queryFn: () => adminFetch<AdminMenuResponse>('/admin/menu'),
    enabled: authed,
  });

  const adjustMut = useMutation({
    mutationFn: ({ id, stockQuantity }: { id: number; stockQuantity: number }) =>
      updateItemStock(id, stockQuantity),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-inventory'] });
      setAdjusting(null);
      setAdjustValue('');
      toast.push({ type: 'success', title: t('inventory.stockUpdated') });
    },
    onError: (e: Error) => {
      toast.push({ type: 'error', title: t('inventory.stockUpdateFailed') });
      console.error(e);
    },
  });

  const items: AdminMenuItem[] = menuQuery.data?.items ?? [];

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((it) => {
      const matchesThreshold = !lowStockOnly || it.stock_quantity !== undefined && it.stock_quantity <= threshold;
      const matchesSearch = !q || it.name.toLowerCase().includes(q);
      return matchesThreshold && matchesSearch;
    });
  }, [items, search, lowStockOnly, threshold]); // eslint-disable-line react-hooks/exhaustive-deps

  const lowStockCount = items.filter((it) => it.stock_quantity !== undefined && it.stock_quantity <= threshold).length;
  const outOfStockCount = items.filter((it) => it.stock_quantity === 0).length;

  const previewQty = useCallback(() => {
    if (!adjusting) return 0;
    if (adjustValue === '') return adjusting.stock_quantity ?? 0;
    const current = adjusting.stock_quantity ?? 0;
    const delta = Number(adjustValue);
    if (Number.isNaN(delta)) return current;
    if (adjustMode === 'increase') return current + delta;
    if (adjustMode === 'decrease') return Math.max(0, current - delta);
    return Math.max(0, delta);
  }, [adjusting, adjustValue, adjustMode]);

  const isAdjustValid = () => {
    if (!adjusting) return false;
    const v = Number(adjustValue);
    if (adjustValue === '' || Number.isNaN(v)) return false;
    if (adjustMode === 'set' && v < 0) return false;
    return true;
  };

  const handleAdjustSubmit = () => {
    if (!adjusting) return;
    const target = previewQty();
    adjustMut.mutate({ id: adjusting.id, stockQuantity: target });
  };

  const exportCsv = () => {
    const rows = [
      ['id', 'name', 'category', 'stock_quantity', 'status', 'price'],
      ...filtered.map((it) => [
        it.id,
        it.name,
        it.category_id ?? '',
        it.stock_quantity ?? 0,
        stockStatus(it.stock_quantity, threshold),
        it.price ?? 0,
      ]),
    ];
    const csv = rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = 'inventory-report.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  };

  if (!authed) {
    return (
      <div className="max-w-md mx-auto px-4 py-16 text-center">
        <Card className="p-8">
          <Package size={32} className="mx-auto text-orange-600" />
          <h1 className="font-bold mt-3">{t('inventory.title')}</h1>
          <p className="text-sm text-zinc-500 mt-1">{t('inventory.failedToLoad')}</p>
        </Card>
      </div>
    );
  }

  return (
    <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2"><Package size={20} className="text-orange-600" /> {t('inventory.title')}</h1>
          <p className="text-sm text-zinc-500 mt-1">{t('inventory.subtitle')}</p>
        </div>
        <Button onClick={exportCsv} className="inline-flex items-center gap-2">
          <Download size={16} /> {t('inventory.export')}
        </Button>
      </div>

      {/* Stats */}
      <div className="mt-4 grid grid-cols-1 sm:grid-cols-3 gap-3">
        <Card className="p-4">
          <div className="text-[11px] tracking-normal font-semibold text-zinc-500">{t('inventory.stock')}</div>
          <div className="text-2xl font-bold">{items.length}</div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] tracking-normal font-semibold text-zinc-500">{t('inventory.lowStock')}</div>
          <div className="text-2xl font-bold text-amber-700">{lowStockCount}</div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] tracking-normal font-semibold text-zinc-500">{t('inventory.outOfStock')}</div>
          <div className="text-2xl font-bold text-red-700">{outOfStockCount}</div>
        </Card>
      </div>

      {menuQuery.isLoading ? (
        <div className="mt-6 flex flex-col items-center gap-2">
          {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="w-48 h-8 rounded-xl" />)}
          <Skeleton className="w-64 h-8 rounded-xl mt-3" />
        </div>
      ) : menuQuery.isError ? (
        <Card className="mt-6 p-6 text-center border border-red-200 bg-red-50">
          <p className="text-sm text-red-800">{menuQuery.error?.message ?? t('inventory.failedToLoad')}</p>
          <Button variant="outline" size="sm" onClick={() => { qc.invalidateQueries({ queryKey: ['admin-inventory'] }); }} mt-3>
            {t('common.retry') ?? 'Retry'}
          </Button>
        </Card>
      ) : filtered.length === 0 ? (
        <Card className="mt-6 py-12 text-center px-4">
          <TrendingDown size={24} className="mx-auto text-zinc-300" />
          <p className="font-semibold mt-2">{t('inventory.noItems')}</p>
        </Card>
      ) : (
        <>
          {/* Filters */}
          <div className="mt-4 bg-white border rounded-2xl p-3 flex flex-col lg:flex-row gap-3 lg:items-center justify-between">
            <div className="flex flex-wrap items-center gap-2">
              <label className="text-xs font-semibold text-zinc-500">{t('inventory.threshold')}</label>
              <Input type="number" min="0" value={threshold} onChange={(e) => setThreshold(Number(e.target.value) || 0)} className="w-20 px-3 py-2.5 text-sm" />
              <label className="inline-flex items-center gap-1.5 text-xs font-medium cursor-pointer select-none">
                <input type="checkbox" checked={lowStockOnly} onChange={(e) => setLowStockOnly(e.target.checked)} />
                {t('inventory.lowStockOnly')}
              </label>
            </div>
            <div className="relative flex-1 min-w-0 lg:w-80">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
              <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t('inventory.search')} className="pl-9 pr-3 py-2.5 bg-zinc-50 focus:bg-white text-sm w-full" />
            </div>
            <Button variant="outline" size="sm" onClick={exportCsv} title={t('inventory.export')}>
              <Download size={14} /> {t('inventory.export')}
            </Button>
          </div>

          {/* Table */}
          <div className="mt-6 overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/50">
                  <TableHead className="px-4 py-3 text-left">{t('common.name') ?? 'Item'}</TableHead>
                  <TableHead className="px-4 py-3 text-left hidden sm:table-cell">Category</TableHead>
                  <TableHead className="px-4 py-3 text-right">{t('inventory.stock')}</TableHead>
                  <TableHead className="px-4 py-3 text-center">Status</TableHead>
                  <TableHead className="px-4 py-3 text-right">Price</TableHead>
                  <TableHead className="px-4 py-3 text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((it) => (
                  <TableRow key={it.id}>
                    <TableCell className="px-4 py-3">
                      <div className="font-medium">{it.name}</div>
                      <div className="text-xs text-muted-foreground font-mono">#{it.id}</div>
                    </TableCell>
                    <TableCell className="px-4 py-3 hidden sm:table-cell text-sm text-muted-foreground">
                      {it.category_id ?? '—'}
                    </TableCell>
                    <TableCell className="px-4 py-3 text-right font-mono font-medium">
                      {it.stock_quantity ?? 0}
                    </TableCell>
                    <TableCell className="px-4 py-3 text-center">
                      <StockBadge stock={it.stock_quantity} threshold={threshold} />
                    </TableCell>
                    <TableCell className="px-4 py-3 text-right text-sm">
                      {it.price != null ? `₹${it.price}` : '—'}
                    </TableCell>
                    <TableCell className="px-4 py-3 text-right">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setAdjusting(it);
                          setAdjustMode('set');
                          setAdjustValue(String(it.stock_quantity ?? 0));
                        }}
                        className="w-24"
                      >
                        {t('inventory.adjustStock')}
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </>
      )}

      {/* Adjustment modal */}
      <Dialog open={adjusting !== null} onOpenChange={open => { if (!open) setAdjusting(null); }}>
        <DialogContent className="sm:max-w-md max-h-[90dvh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
          <DialogHeader>
            <DialogTitle>{adjusting ? `${t('inventory.adjustStock')} — ${adjusting.name}` : ''}</DialogTitle>
          </DialogHeader>
          <div className="py-4 space-y-4">
            <div className="grid sm:grid-cols-2 gap-4">
              <div className="sm:col-span-2">
                <label className="text-xs font-semibold">Mode</label>
                <div className="mt-1 flex gap-2">
                  <button
                    onClick={() => setAdjustMode('increase')}
                    className={`flex-1 py-2 rounded-xl border text-xs font-medium transition-colors ${adjustMode === 'increase' ? 'bg-zinc-900 text-white border-zinc-900' : 'bg-white text-zinc-600 border-zinc-200 hover:bg-zinc-50'}`}
                  >
                    <Plus size={14} className="mr-1.5" /> {t('inventory.increase')}
                  </button>
                  <button
                    onClick={() => setAdjustMode('decrease')}
                    className={`flex-1 py-2 rounded-xl border text-xs font-medium transition-colors ${adjustMode === 'decrease' ? 'bg-zinc-900 text-white border-zinc-900' : 'bg-white text-zinc-600 border-zinc-200 hover:bg-zinc-50'}`}
                  >
                    <Minus size={14} className="mr-1.5" /> {t('inventory.decrease')}
                  </button>
                  <button
                    onClick={() => setAdjustMode('set')}
                    className={`flex-1 py-2 rounded-xl border text-xs font-medium transition-colors ${adjustMode === 'set' ? 'bg-zinc-900 text-white border-zinc-900' : 'bg-white text-zinc-600 border-zinc-200 hover:bg-zinc-50'}`}
                  >
                    {t('inventory.setTo')}
                  </button>
                </div>
              </div>
              <div className="sm:col-span-2">
                <label className="text-xs font-semibold">{adjustMode === 'set' ? t('inventory.newQuantity') : t('inventory.quantity')}</label>
                <Input
                  type="number"
                  min="0"
                  value={adjustValue}
                  onChange={(e) => setAdjustValue(e.target.value)}
                  placeholder="0"
                  className="mt-1"
                />
                <p className="text-[11px] text-zinc-500 mt-1">Result: {previewQty()}</p>
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setAdjusting(null)} disabled={adjustMut.isPending}>
              {t('common.cancel') ?? 'Cancel'}
            </Button>
            <Button type="button" onClick={handleAdjustSubmit} disabled={!isAdjustValid() || adjustMut.isPending} className="bg-orange-600 text-white hover:bg-orange-700">
              {t('inventory.update')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
