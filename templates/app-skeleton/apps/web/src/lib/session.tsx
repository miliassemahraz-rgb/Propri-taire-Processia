'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { api, setCsrfToken } from './api';

export interface Me {
  id: string;
  email: string;
  displayName: string;
  kind: 'internal' | 'external';
  roles: string[];
  stage: 'totp_enrol' | 'totp_verify' | 'full';
  csrfToken: string;
  permissions: string[];
}

export type SessionState =
  | { status: 'loading' }
  | { status: 'anonymous' }
  | { status: 'partial'; me: Me }
  | { status: 'ready'; me: Me };

interface SessionContextValue {
  state: SessionState;
  refresh: () => Promise<SessionState>;
  logout: () => Promise<void>;
  can: (action: string) => boolean;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SessionState>({ status: 'loading' });

  const refresh = useCallback(async (): Promise<SessionState> => {
    let next: SessionState;
    try {
      const me = await api<Me>('/auth/me');
      setCsrfToken(me.csrfToken);
      next = me.stage === 'full' ? { status: 'ready', me } : { status: 'partial', me };
    } catch {
      next = { status: 'anonymous' };
    }
    setState(next);
    return next;
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const logout = useCallback(async () => {
    try {
      await api('/auth/logout', { method: 'POST' });
    } finally {
      setCsrfToken('');
      setState({ status: 'anonymous' });
    }
  }, []);

  const value = useMemo<SessionContextValue>(
    () => ({
      state,
      refresh,
      logout,
      can: (action) => state.status === 'ready' && state.me.permissions.includes(action),
    }),
    [state, refresh, logout],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const context = useContext(SessionContext);
  if (context === null) throw new Error('useSession doit être utilisé sous SessionProvider.');
  return context;
}
