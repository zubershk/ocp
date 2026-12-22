import { useEffect, useMemo, useState } from 'react';
import { apiGet } from '../services/api';
import {
  SiteSettingsContext,
  SETTINGS_DEFAULTS,
  FAMILY_PACKS_DEFAULTS,
  applyCSSVars,
  applySEO,
  type SiteSettingsResponse,
  type MenuCategory,
  type PublicOffer,
  type PublicBanner,
  type FamilyPacksConfig,
} from './SiteSettingsContext';

export function SiteSettingsProvider({ children }: { children: React.ReactNode }) {
  const [settings, setSettings] = useState<SiteSettingsResponse>(SETTINGS_DEFAULTS);
  const [categories, setCategories] = useState<MenuCategory[]>([]);
  const [offers, setOffers] = useState<PublicOffer[]>([]);
  const [banners, setBanners] = useState<PublicBanner[]>([]);
  const [familyPacks, setFamilyPacks] = useState<FamilyPacksConfig>(FAMILY_PACKS_DEFAULTS);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const [settingsRes, categoriesRes, offersRes, bannersRes, packsRes] = await Promise.all([
          apiGet<{ settings: SiteSettingsResponse }>('/api/site-settings').catch(() => null),
          apiGet<{ categories: MenuCategory[] }>('/api/menu-categories').catch(() => ({ categories: [] })),
          apiGet<{ offers: PublicOffer[] }>('/api/offers').catch(() => ({ offers: [] })),
          apiGet<{ banners: PublicBanner[] }>('/api/banners').catch(() => ({ banners: [] })),
          apiGet<{ family_packs: FamilyPacksConfig }>('/api/family-packs').catch(() => null),
        ]);
        if (!cancelled) {
          const unwrapped = settingsRes?.settings ?? settingsRes;
          if (unwrapped && typeof unwrapped === 'object' && 'brand' in (unwrapped as object)) {
            const s = unwrapped as SiteSettingsResponse;
            setSettings(s);
            applyCSSVars(s.brand ?? {});
            applySEO(s.seo ?? {}, s.brand ?? {});
          }
          setCategories(categoriesRes.categories ?? []);
          setOffers(offersRes.offers ?? []);
          setBanners(bannersRes.banners ?? []);
          if (packsRes?.family_packs) setFamilyPacks(packsRes.family_packs);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => { cancelled = true; };
  }, []);

  const value = useMemo(() => ({
    settings,
    categories,
    offers,
    banners,
    familyPacks,
    loading,
  }), [settings, categories, offers, banners, familyPacks, loading]);

  return (
    <SiteSettingsContext.Provider value={value}>
      {children}
    </SiteSettingsContext.Provider>
  );
}
