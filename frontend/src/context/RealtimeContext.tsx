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
  /** Subscribe to every incoming event. Returns an unsubscribe function. */
  subscribe: (cb: (ev: RealtimeEvent) => void) => () => void;
}

export const RealtimeContext = createContext<RealtimeState>({ live: false, lastEvent: null, lastSeq: 0, reconnect: () => {}, subscribe: () => () => {} });
export const useRealtime = () => useContext(RealtimeContext);
