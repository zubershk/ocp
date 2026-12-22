import { useEffect, useMemo, useState } from 'react';
import { apiGet } from '../services/api';
import { RestaurantContext, FALLBACK, type Outlet, type RestaurantConfig } from './RestaurantContext';

export function RestaurantProvider({ children }: { children: React.ReactNode }) {
  const [config, setConfig] = useState<RestaurantConfig | null>(null);
  const [outlets, setOutlets] = useState<Outlet[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const [cfgRes, outRes] = await Promise.all([
          apiGet<{ config: RestaurantConfig | null }>('/api/config').catch(() => ({ config: null })),
          apiGet<{ outlets: Outlet[] }>('/api/outlets').catch(() => ({ outlets: [] })),
        ]);
        if (!cancelled) {
          setConfig(cfgRes.config);
          setOutlets(outRes.outlets ?? []);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => { cancelled = true; };
  }, []);

  const value = useMemo(() => ({
    config: config ?? FALLBACK,
    outlets: outlets.length > 0 ? outlets : [],
    loading,
  }), [config, outlets, loading]);

  return (
    <RestaurantContext.Provider value={value}>
      {children}
    </RestaurantContext.Provider>
  );
}
