import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { format } from 'date-fns';
import { useQuery } from '@tanstack/react-query';
import {
  Calendar,
  DollarSign,
  Download,
  FileText,
  Printer,
  RefreshCw,
  ShoppingCart,
} from 'lucide-react';
import { useAnalytics, type AnalyticsRange, type AnalyticsParams } from '../hooks/useAnalytics';
import { adminFetch, getAdminKey } from '../services/api';
import { useTranslation } from '../context/i18n/useTranslation';
import { Card, CardContent } from '@/components/shadcn/card';
import { Skeleton } from '@/components/shadcn/skeleton';
import { Badge } from '@/components/shadcn/badge';
import { Button } from '@/components/shadcn/button';
import { Input } from '@/components/shadcn/input';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/shadcn/table';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/shadcn/select';
import { cn } from '@/lib/utils';

interface Outlet { id: number; name: string }

function formatINR(n: number) {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(n);
}

function exportCSV(filename: string, rows: Record<string, unknown>[]) {
  if (!rows.length) return;
  const headers = Object.keys(rows[0]);
  const csv = [headers.join(','), ...rows.map(r => headers.map(h => `"${String(r[h] ?? '').replace(/"/g, '""')}"`).join(','))].join('\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type Column = {
  key: string;
  label: string;
  align?: 'right';
  format?: (value: unknown) => string;
};

function ReportTable({
  title,
  rows,
  columns,
  exportFilename,
}: {
  title: string;
  rows: Record<string, unknown>[];
  columns: Column[];
  exportFilename: string;
}) {
  const { t } = useTranslation();
  return (
    <Card className="report-card">
      <CardContent className="p-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-3">
          <h2 className="font-semibold">{title}</h2>
          <Button
            variant="outline"
            size="sm"
            onClick={() => exportCSV(exportFilename, rows)}
            disabled={!rows.length}
          >
            <Download className="w-3 h-3 mr-1" /> {t('reports.exportCSV')}
          </Button>
        </div>
        <div className="overflow-x-auto">
          <Table aria-label={title}>
            <TableCaption className="sr-only">{title}</TableCaption>
            <TableHeader>
              <TableRow>
                {columns.map(c => (
                  <TableHead key={c.key} className={cn(c.align === 'right' ? 'text-right' : '')}>
                    {c.label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length ? (
                rows.map((r, i) => (
                  <TableRow key={i}>
                    {columns.map(c => (
                      <TableCell key={c.key} className={cn(c.align === 'right' ? 'text-right' : '')}>
                        {c.format ? c.format(r[c.key]) : String(r[c.key] ?? '')}
                      </TableCell>
                    ))}
                  </TableRow>
                ))
              ) : (
                <TableRow>
                  <TableCell colSpan={columns.length} className="text-sm text-muted-foreground text-center py-4">
                    {t('reports.noData')}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  );
}

export default function AdminReports() {
  const authed = getAdminKey().length > 0;
  const { t } = useTranslation();
  const [range, setRange] = useState<AnalyticsRange>('7d');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [outletId, setOutletId] = useState('');
  const [source, setSource] = useState<'all' | 'pos' | 'website' | 'whatsapp'>('all');
  const [breakdownDim, setBreakdownDim] = useState<'outlet' | 'source'>('outlet');
  const [printView, setPrinterView] = useState(false);
  // Stable per mount: keeps the range useMemo pure.
  const [now] = useState(() => new Date());

  // Auto-print shortly after opening the print view.
  useEffect(() => {
    if (!printView) return;
    const timer = setTimeout(() => window.print(), 250);
    return () => clearTimeout(timer);
  }, [printView]);

  const params = useMemo<AnalyticsParams>(() => {
    let from: string | undefined, to: string | undefined;
    if (range === 'custom') {
      from = fromDate || undefined;
      to = toDate || undefined;
    } else {
      const toStr = format(now, 'yyyy-MM-dd');
      if (range === '7d') from = format(new Date(now.getTime() - 6 * 86400000), 'yyyy-MM-dd');
      else if (range === '30d') from = format(new Date(now.getTime() - 29 * 86400000), 'yyyy-MM-dd');
      else if (range === '90d') from = format(new Date(now.getTime() - 89 * 86400000), 'yyyy-MM-dd');
      to = toStr;
    }
    return { range, from, to, outletId: outletId || undefined, source: source === 'all' ? undefined : source };
  }, [range, fromDate, toDate, outletId, source, now]);

  const { data, isLoading, isError, error, refetch, isFetching } = useAnalytics(params);

  const outletsQ = useQuery({
    queryKey: ['admin-outlets'],
    queryFn: () => adminFetch<{ outlets: Outlet[] }>('/admin/outlets').then(r => r.outlets),
    enabled: authed,
  });

  if (!authed) {
    return (
      <div className="max-w-2xl mx-auto mt-12">
        <Card>
          <CardContent className="p-8 text-center">
            <FileText aria-hidden="true" className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
            <h2 className="text-xl font-semibold mb-2">Sign in to view reports</h2>
            <p className="text-sm text-muted-foreground mb-4">Enter your admin key on the Orders page first.</p>
            <Link to="/admin" className="text-primary underline focus-visible:ring-2 rounded">
              Go to Orders →
            </Link>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="space-y-6" aria-busy="true" aria-live="polite" aria-label="Loading reports">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <Skeleton className="h-[110px]" />
          <Skeleton className="h-[110px]" />
          <Skeleton className="h-[110px]" />
          <Skeleton className="h-[110px]" />
        </div>
        <Skeleton className="h-[320px]" />
        <div className="grid lg:grid-cols-2 gap-6">
          <Skeleton className="h-[220px]" />
          <Skeleton className="h-[220px]" />
        </div>
        <Skeleton className="h-[260px]" />
      </div>
    );
  }

  if (isError) {
    return (
      <div className="max-w-2xl mx-auto mt-12" role="alert" aria-live="assertive">
        <Card>
          <CardContent className="p-8 text-center">
            <p className="text-destructive font-medium">Failed to load reports</p>
            <p className="text-sm text-muted-foreground mt-2">
              {(error as Error)?.message ? 'Unable to load reports. Please try again.' : 'Unknown error'}
            </p>
            <Button onClick={() => refetch()} className="mt-4 min-h-[44px]">
              {t('reports.retry')}
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!data || !data.by_day.length) {
    return (
      <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
        <div className="flex items-center gap-3">
          <FileText aria-hidden="true" className="w-6 h-6" />
          <h1 className="text-2xl font-bold">{t('reports.title')}</h1>
        </div>
        <Card>
          <CardContent className="p-12 text-center text-sm text-muted-foreground">
            {t('reports.noData')}
          </CardContent>
        </Card>
      </div>
    );
  }

  const byStatus = data.by_status;
  const totalOrders = Object.values(byStatus).reduce((a, b) => a + b, 0);
  const totalRevenue = data.by_day.reduce((a, d) => a + d.revenue, 0);
  const aov = totalOrders ? Math.round(totalRevenue / totalOrders) : 0;
  const cancelRate = totalOrders ? ((byStatus['cancelled'] ?? 0) / totalOrders) * 100 : 0;

  const dayRows = data.by_day.map(d => ({
    date: d.day,
    label: format(new Date(d.day), 'MMM d, yyyy'),
    orders: d.orders,
    revenue: d.revenue,
    aov: d.orders ? Math.round(d.revenue / d.orders) : 0,
  }));

  const breakdownRows =
    (breakdownDim === 'outlet' ? data.outlet_breakdown : data.source_breakdown) ?? [];
  const breakdownTotal = breakdownRows.reduce((a, b) => a + b.revenue, 0);
  const breakdownWithShare = breakdownRows.map(b => ({
    ...b,
    share: breakdownTotal ? Math.round((b.revenue / breakdownTotal) * 100) : 0,
  }));

  const statusRows = Object.entries(byStatus)
    .sort((a, b) => b[1] - a[1])
    .map(([status, count]) => ({
      status: `${status.charAt(0).toUpperCase()}${status.slice(1)}`,
      count,
      pct: totalOrders ? Math.round((count / totalOrders) * 100) : 0,
    }));

  const rangeLabel =
    range === 'custom' ? t('reports.customRange') : range === '7d' ? t('reports.range7d') : range === '30d' ? t('reports.range30d') : t('reports.range90d');

  return (
    <>
      <style>{`
        @media print {
          .no-print { display: none !important; }
          @page { margin: 12mm; }
          .report-card { break-inside: avoid; }
          body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
        }
      `}</style>
      <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
        {!printView && (
          <>
            <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end sm:justify-between">
              <div className="flex items-center gap-3 min-w-0">
                <FileText aria-hidden="true" className="w-6 h-6 shrink-0" />
                <h1 className="text-2xl font-bold truncate">{t('reports.title')}</h1>
                <p className="text-sm text-muted-foreground truncate">{t('reports.subtitle')}</p>
              </div>
              <div className="flex flex-wrap gap-2 items-center min-w-0 w-full sm:w-auto">
                <div className="flex items-center gap-2 min-w-0">
                  <Select
                    value={range}
                    onValueChange={v => setRange(v as AnalyticsRange)}
                  >
                    <SelectTrigger className="w-[150px] shrink-0">
                      <SelectValue placeholder={t('reports.dateRange')} />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="7d">{t('reports.range7d')}</SelectItem>
                      <SelectItem value="30d">{t('reports.range30d')}</SelectItem>
                      <SelectItem value="90d">{t('reports.range90d')}</SelectItem>
                      <SelectItem value="custom">{t('reports.customRange')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                {range === 'custom' && (
                  <>
                    <span className="text-xs text-muted-foreground shrink-0">{t('reports.from')}</span>
                    <Input
                      type="date"
                      value={fromDate}
                      onChange={e => setFromDate(e.target.value)}
                      className="h-10 min-h-[44px] text-sm w-[140px] shrink-0"
                    />
                    <span className="text-xs text-muted-foreground shrink-0">{t('reports.to')}</span>
                    <Input
                      type="date"
                      value={toDate}
                      onChange={e => setToDate(e.target.value)}
                      className="h-10 min-h-[44px] text-sm w-[140px] shrink-0"
                    />
                  </>
                )}
                <div className="flex items-center gap-2 min-w-0">
                  <Select value={outletId} onValueChange={v => setOutletId(v)} disabled={outletsQ.isLoading}>
                    <SelectTrigger className="w-[170px] shrink-0">
                      <SelectValue placeholder={outletsQ.isLoading ? 'Loading…' : t('reports.outlet')} />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="">{t('common.all')}</SelectItem>
                      {outletsQ.data?.map(o => (
                        <SelectItem key={o.id} value={String(o.id)}>
                          {o.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex items-center gap-2 min-w-0">
                  <Select value={source} onValueChange={v => setSource(v as 'all' | 'pos' | 'website' | 'whatsapp')}>
                    <SelectTrigger className="w-[140px] shrink-0">
                      <SelectValue placeholder={t('reports.source')} />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">{t('common.all')}</SelectItem>
                      <SelectItem value="pos">POS</SelectItem>
                      <SelectItem value="website">Website</SelectItem>
                      <SelectItem value="whatsapp">WhatsApp</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <Button variant="outline" onClick={() => refetch()} disabled={isFetching} className="min-h-[44px] no-print">
                  <RefreshCw className={cn('w-4 h-4 mr-1', isFetching && 'animate-spin')} />
                  {t('reports.apply')}
                </Button>
                <Button variant="outline" onClick={() => setPrinterView(true)} className="min-h-[44px] no-print">
                  <Printer className="w-4 h-4 mr-1" /> {t('reports.printView')}
                </Button>
              </div>
            </div>
            <div className="flex flex-wrap gap-2 text-xs text-muted-foreground items-center">
              <Calendar aria-hidden="true" className="w-3 h-3" />
              <span>{rangeLabel}</span>
              {range === 'custom' && fromDate && toDate && (
                <> • {format(new Date(fromDate), 'PPP')} → {format(new Date(toDate), 'PPP')}</>
              )}
              <span>• {dayRows.length} days</span>
              {isFetching && <span className="ml-2 animate-pulse">Updating…</span>}
            </div>
          </>
        )}
        {printView && (
          <div className="flex justify-end gap-2 no-print mb-4">
            <Button onClick={() => window.print()}>
              <Printer className="w-3 h-3 mr-1" /> {t('reports.printView')}
            </Button>
            <Button variant="outline" onClick={() => setPrinterView(false)}>
              {t('common.close')}
            </Button>
          </div>
        )}

        {/* Summary cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <Card>
            <CardContent className="p-5">
              <div className="flex justify-between items-start min-w-0">
                <div className="min-w-0">
                  <p className="text-sm text-muted-foreground">{t('reports.totalRevenue')}</p>
                  <p className="text-2xl font-bold mt-1 tabular-nums truncate" title={formatINR(totalRevenue)}>
                    {formatINR(totalRevenue)}
                  </p>
                </div>
                <ShoppingCart className="w-5 h-5 text-muted-foreground shrink-0" />
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-5">
              <div className="flex justify-between items-start min-w-0">
                <div className="min-w-0">
                  <p className="text-sm text-muted-foreground">{t('reports.totalOrders')}</p>
                  <p className="text-2xl font-bold mt-1 tabular-nums">{totalOrders}</p>
                </div>
                <Calendar className="w-5 h-5 text-muted-foreground shrink-0" />
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-5">
              <div className="flex justify-between items-start min-w-0">
                <div className="min-w-0">
                  <p className="text-sm text-muted-foreground">{t('reports.avgOrderValue')}</p>
                  <p className="text-2xl font-bold mt-1 tabular-nums truncate" title={formatINR(aov)}>
                    {formatINR(aov)}
                  </p>
                </div>
                <DollarSign className="w-5 h-5 text-muted-foreground shrink-0" />
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-5">
              <div className="flex justify-between items-start min-w-0">
                <div className="min-w-0">
                  <p className="text-sm text-muted-foreground">{t('reports.cancelRate')}</p>
                  <p className="text-2xl font-bold mt-1 tabular-nums">{cancelRate.toFixed(1)}%</p>
                </div>
                <Badge variant={cancelRate > 30 ? 'destructive' : 'secondary'} className="shrink-0">
                  {cancelRate.toFixed(1)}%
                </Badge>
              </div>
            </CardContent>
          </Card>
        </div>

        {/* Table 1: Sales by day */}
        <ReportTable
          title={t('reports.salesByDay')}
          rows={dayRows as unknown as Record<string, unknown>[]}
          columns={[
            { key: 'label', label: t('reports.date') },
            { key: 'orders', label: t('reports.orders'), align: 'right' },
            { key: 'revenue', label: t('reports.revenue'), align: 'right', format: v => formatINR(Number(v)) },
            { key: 'aov', label: t('reports.aov'), align: 'right', format: v => formatINR(Number(v)) },
          ]}
          exportFilename={`reports-sales-by-day-${range}.csv`}
        />

        {/* Tables 2 & 3 side by side */}
        <div className="flex items-center gap-2 mb-3">
          <span className="text-xs text-muted-foreground shrink-0">{t('reports.breakdownBy')}</span>
          <Button
            variant={breakdownDim === 'outlet' ? 'default' : 'outline'}
            size="sm"
            onClick={() => setBreakdownDim('outlet')}
          >
            {t('reports.outlet')}
          </Button>
          <Button
            variant={breakdownDim === 'source' ? 'default' : 'outline'}
            size="sm"
            onClick={() => setBreakdownDim('source')}
          >
            {t('reports.source')}
          </Button>
        </div>
        <div className="grid lg:grid-cols-2 gap-6">
          <ReportTable
            title={`${t('reports.breakdownBy')} ${t(breakdownDim === 'outlet' ? 'reports.outlet' : 'reports.source')}`}
            rows={breakdownWithShare as unknown as Record<string, unknown>[]}
            columns={[
              { key: 'name', label: t('reports.name') },
              { key: 'orders', label: t('reports.orders'), align: 'right' },
              { key: 'revenue', label: t('reports.revenue'), align: 'right', format: v => formatINR(Number(v)) },
              { key: 'share', label: t('reports.share'), align: 'right', format: v => `${Number(v)}%` },
            ]}
            exportFilename={`reports-breakdown-${breakdownDim}-${range}.csv`}
          />
          <ReportTable
            title={t('reports.topItems')}
            rows={data.top_items as unknown as Record<string, unknown>[]}
            columns={[
              { key: 'name', label: t('reports.name') },
              { key: 'quantity', label: t('reports.qty'), align: 'right' },
              { key: 'revenue', label: t('reports.revenue'), align: 'right', format: v => formatINR(Number(v)) },
            ]}
            exportFilename={`reports-top-items-${range}.csv`}
          />
        </div>

        {/* Table 4: Order status */}
        <ReportTable
          title={t('reports.orderStatus')}
          rows={statusRows as unknown as Record<string, unknown>[]}
          columns={[
            { key: 'status', label: t('reports.status') },
            { key: 'count', label: t('reports.count'), align: 'right' },
            { key: 'pct', label: t('reports.pct'), align: 'right', format: v => `${Number(v)}%` },
          ]}
          exportFilename={`reports-order-status-${range}.csv`}
        />
      </div>
    </>
  );
}
