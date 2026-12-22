import { createContext, useContext } from 'react';

export interface CrustOption {
  slug: string;
  name: string;
  description: string;
  regular: number;
  medium: number;
  large: number;
}

export type CrustContextType = {
  crusts: CrustOption[];
  loading: boolean;
  getCrustExtra: (slug: string, size: string) => number;
  /** First active crust slug — safe default when the classic base is off. */
  defaultCrust: string;
};

export const CrustContext = createContext<CrustContextType>({ crusts: [], loading: true, getCrustExtra: () => 0, defaultCrust: 'tossed' });
export const useCrusts = () => useContext(CrustContext);
