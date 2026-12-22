import { createContext, useContext } from 'react';
import type { Customer } from '../services/authService';

export type AuthContextType = {
  customer: Customer | null;
  token: string;
  loading: boolean;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
  setCustomer: (c: Customer | null, token?: string) => void;
};

export const AuthContext = createContext<AuthContextType>(null!);
export const useAuth = () => useContext(AuthContext);
