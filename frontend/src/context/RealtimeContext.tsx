import { createContext, useContext } from 'react';

export interface RealtimeEvent {
  type: string;
  at: string;
  data?: Record<string, unknown>;
}

export interface RealtimeState {
  live: boolean;
  lastEvent: RealtimeEvent | null;
  lastSeq: number;
  reconnect: () => void;
}

export const RealtimeContext = createContext<RealtimeState>({ live: false, lastEvent: null, lastSeq: 0, reconnect: () => {} });
export const useRealtime = () => useContext(RealtimeContext);
