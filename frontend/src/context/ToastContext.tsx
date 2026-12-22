import { createContext, useContext } from 'react';
import type { Toast } from '../types';

export type ToastInput = Omit<Toast, 'id'> & { action?: { label: string; to: string } | { label: string; onClick: () => void }; duration?: number };
export const ToastContext = createContext<{ toasts: Toast[]; push: (t: ToastInput) => void; dismiss: (id: string) => void }>(null!);
export const useToast = () => useContext(ToastContext);
