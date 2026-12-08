import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { adminFetch, getAdminKey } from '../services/api';
import { useToast } from '../context/ToastContext';
import PosAuthGate from '../components/pos/PosAuthGate';

interface KdsOrderItem {
  name: string;
  size?: string;
  crust?: string;
  quantity: number;
}

interface KdsOrder {
  id: number;
  order_number: string;
  status: string;
  order_type: string;
  customer_name: string;
  created_at: string;
  items?: KdsOrderItem[];
}

const NEXT_STATUS: Record<string, { to: string; label: string }> = {
  placed: { to: 'confirmed', label: 'Confirm' },
  confirmed: { to: 'preparing', label: 'Start preparing' },
  preparing: { to: 'ready', label: 'Mark ready' },
};

const COLUMNS: { id: string; label: string; statuses: string[] }[] = [
  { id: 'new', label: 'New', statuses: ['placed'] },
  { id: 'confirmed', label: 'Confirmed', statuses: ['confirmed'] },
  { id: 'preparing', label: 'Preparing', statuses: ['preparing'] },
  { id: 'ready', label: 'Ready', statuses: ['ready'] },
];

/** Kitchen Display System (Phase 3): station board over the live order queue. */
export default function Kds() {
  const [authed, setAuthed] = useState(() => {
    try {
      return getAdminKey().length > 0;
    } catch {
      return false;
    }
  });
  const queryClient = useQueryClient();
  const toast = useToast();
  const advanceMut = useMutation({
    mutationFn: ({ id, status }: { id: number; status: string }) =>
      adminFetch(`/admin/orders/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['kds-orders'] }),
    onError: (e: Error) => toast.push({ type: 'error', title: 'Status update failed', message: e.message }),
  });
  const query = useQuery({
    queryKey: ['kds-orders'],
    queryFn: async () => {
      const data = await adminFetch<KdsOrder[] | { orders: KdsOrder[] }>('/admin/orders?limit=100');
      return Array.isArray(data) ? data : (data.orders ?? []);
    },
    refetchInterval: 10_000,
  });

  if (!authed) return <PosAuthGate onAuthed={() => setAuthed(true)} />;

  const orders = query.data ?? [];
  const inColumn = (statuses: string[]) => orders.filter((o) => statuses.includes(o.status));

  return (
    <main className="min-h-screen bg-stone-950 p-4 text-white">
      <header className="mb-4 flex items-center justify-between">
        <h1 className="text-xl font-bold">Kitchen Display</h1>
        <span className="text-sm text-stone-400" role="status">
          {query.isError ? 'Connection error — retrying…' : query.isFetching ? 'Updating…' : 'Live'}
        </span>
      </header>
      {query.isError && (
        <div className="mb-4 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200" role="alert">
          Could not load orders. Check the admin key and connection, then retry.
          <button type="button" onClick={() => query.refetch()} className="ml-3 font-semibold underline">
            Retry
          </button>
        </div>
      )}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        {COLUMNS.map((col) => (
          <section key={col.id} aria-label={col.label} className="rounded-2xl bg-stone-900 p-3">
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-stone-300">
              {col.label} ({inColumn(col.statuses).length})
            </h2>
            <div className="space-y-3">
              {inColumn(col.statuses).map((o) => (
                <article key={o.id} className="rounded-xl bg-stone-800 p-3">
                  <div className="flex items-baseline justify-between gap-2">
                    <p className="font-bold">#{o.order_number}</p>
                    <p className="text-xs uppercase text-stone-400">{o.order_type}</p>
                  </div>
                  <p className="mt-1 text-sm text-stone-300">{o.customer_name}</p>
                  <ul className="mt-2 space-y-1 text-sm">
                    {(o.items ?? []).map((item, i) => (
                      <li key={i}>
                        {item.quantity} × {item.name}
                        {item.size ? ` (${item.size})` : ''}
                        {item.crust ? ` · ${item.crust}` : ''}
                      </li>
                    ))}
                  </ul>
                  <p className="mt-2 text-xs text-stone-500">
                    {new Date(o.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </p>
                  {NEXT_STATUS[o.status] && (
                    <button
                      type="button"
                      disabled={advanceMut.isPending}
                      onClick={() => advanceMut.mutate({ id: o.id, status: NEXT_STATUS[o.status].to })}
                      className="mt-3 min-h-11 w-full rounded-lg bg-orange-600 px-3 py-2 text-sm font-semibold text-white transition-colors hover:bg-orange-500 disabled:opacity-50"
                    >
                      {NEXT_STATUS[o.status].label}
                    </button>
                  )}
                </article>
              ))}
              {inColumn(col.statuses).length === 0 && (
                <p className="py-6 text-center text-sm text-stone-500">No orders</p>
              )}
            </div>
          </section>
        ))}
      </div>
    </main>
  );
}
