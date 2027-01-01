import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { adminApi, onUnauthorized } from './api';
import type { AdminUser } from './types';

interface AuthContextValue {
  admin: AdminUser | null;
  loading: boolean;
  setAdmin: (user: AdminUser | null) => void;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [admin, setAdmin] = useState<AdminUser | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    adminApi
      .me()
      .then((user) => {
        if (!cancelled) setAdmin(user);
      })
      .catch(() => {
        if (!cancelled) setAdmin(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    onUnauthorized(() => setAdmin(null));
    return () => {
      cancelled = true;
      onUnauthorized(null);
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      setAdmin(await adminApi.me());
    } catch {
      // A 401 here is already handled by the global unauthorized listener.
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      await adminApi.logout();
    } catch {
      // Even if the request fails, drop local auth state.
    }
    setAdmin(null);
  }, []);

  const value = useMemo(
    () => ({ admin, loading, setAdmin, refresh, logout }),
    [admin, loading, refresh, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
