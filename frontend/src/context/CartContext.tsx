import { createContext, useContext } from 'react';
import type { CartItem, ComboSelectionItem, MenuItem } from '../types';

export type CartContextType = {
  items: CartItem[];
  addItem: (item: MenuItem, size: 'regular'|'medium'|'large', crust: string, qty: number) => void;
  /** Adds a combo line billed at the combo price (not the sum of its parts). */
  addCombo: (combo: { slug: string; name: string; image: string; price: number }, selection: ComboSelectionItem[], qty: number) => void;
  updateQty: (id: string, qty: number) => void;
  removeItem: (id: string) => void;
  clear: () => void;
  count: number;
  subtotal: number;
  /** Server-validated promo code shared between Cart and Checkout. */
  couponCode: string;
  couponDiscount: number;
  setCoupon: (code: string, discount: number, subtotalAtApply: number) => void;
  clearCoupon: () => void;
};

export const CartContext = createContext<CartContextType>(null!);
export const useCart = () => useContext(CartContext);
