import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiGet } from '../services/api';
import { CrustContext, type CrustOption } from './CrustContext';

export function CrustProvider({ children }: { children: ReactNode }) {
  const { data, isLoading } = useQuery<CrustOption[]>({
    queryKey: ['crusts'],
    queryFn: async () => {
      // Use apiGet so apiBaseUrl + tenant context are applied. A raw relative
      // fetch breaks in split-origin (Vite API base URL) deployments and can
      // silently drop crust surcharges from displayed prices.
      try {
        const d = await apiGet<{ crusts?: CrustOption[] }>('/api/crusts');
        return d.crusts ?? [];
      } catch {
        return [];
      }
    },
    staleTime: 5 * 60 * 1000,
  });

  const crusts = data ?? [];
  const getCrustExtra = (slug: string, size: string): number => {
    const c = crusts.find(x => x.slug === slug);
    if (!c) return 0;
    if (size === 'regular') return c.regular;
    if (size === 'medium') return c.medium;
    return c.large;
  };
  const defaultCrust = crusts.length > 0 ? crusts[0].slug : 'tossed';

  return (
    <CrustContext.Provider value={{ crusts, loading: isLoading, getCrustExtra, defaultCrust }}>
      {children}
    </CrustContext.Provider>
  );
}
