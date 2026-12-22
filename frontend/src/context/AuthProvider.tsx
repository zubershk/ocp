import { useEffect, useState, type ReactNode } from 'react';
import { getCustomerToken, getStoredCustomer, fetchMe, logout as doLogout, type Customer } from '../services/authService';
import { AuthContext } from './AuthContext';

export function AuthProvider({ children }: { children: ReactNode }) {
  const [customer, setCustomerState] = useState<Customer | null>(() => getStoredCustomer());
  const [token, setToken] = useState<string>(() => getCustomerToken());
  const [loading, setLoading] = useState<boolean>(() => !!getCustomerToken());

  const refresh = async () => {
    const t = getCustomerToken();
    if (!t) { setCustomerState(null); setToken(''); setLoading(false); return; }
    try {
      const c = await fetchMe();
      setCustomerState(c);
      setToken(t);
    } catch {
      // token invalid — clear
      try { localStorage.removeItem('ocp_customer_token'); localStorage.removeItem('ocp_customer'); } catch {}
      setCustomerState(null);
      setToken('');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    // Validate the stored token in the background. No state is set
    // synchronously here: `loading` starts as !!token and is cleared once the
    // check settles (it is already false when there is no token).
    const t = getCustomerToken();
    let cancelled = false;
    if (t) {
      fetchMe()
        .then((c) => { if (!cancelled) { setCustomerState(c); setToken(t); } })
        .catch(() => {
          // token invalid — clear
          try { localStorage.removeItem('ocp_customer_token'); localStorage.removeItem('ocp_customer'); } catch { /* ignore */ }
          if (!cancelled) { setCustomerState(null); setToken(''); }
        })
        .finally(() => { if (!cancelled) setLoading(false); });
    }
    // listen for storage changes (login in another tab)
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'ocp_customer_token' || e.key === 'ocp_customer') {
        setToken(getCustomerToken());
        setCustomerState(getStoredCustomer());
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      cancelled = true;
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setCustomer = (c: Customer | null, t?: string) => {
    setCustomerState(c);
    if (t !== undefined) setToken(t);
  };

  const logout = async () => {
    await doLogout();
    setCustomerState(null);
    setToken('');
  };

  return <AuthContext.Provider value={{ customer, token, loading, refresh, logout, setCustomer }}>{children}</AuthContext.Provider>;
}
