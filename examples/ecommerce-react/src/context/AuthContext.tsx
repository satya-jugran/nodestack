import React, { createContext, useContext, useEffect, useState } from 'react';
import { client } from '../lib/nodestack';
import { User } from '../lib/types';

export const STORE_MANAGER_EMAIL = (import.meta.env.VITE_STORE_MANAGER_EMAIL || 'manager@nodestack.dev').toLowerCase();
export const STORE_MANAGER_PASSWORD = import.meta.env.VITE_STORE_MANAGER_PASSWORD || 'StoreManagerSecret2026!';
export const DEMO_CUSTOMER_EMAIL = 'alex.vance@nodestack.dev';
export const DEMO_CUSTOMER_PASSWORD = 'DemoPassword123!';

interface AuthContextType {
  user: User | null;
  isAuthenticated: boolean;
  isStoreManager: boolean;
  isLoading: boolean;
  login: (identity: string, password: string) => Promise<void>;
  register: (email: string, password: string, name: string) => Promise<void>;
  demoLogin: () => Promise<void>;
  managerDemoLogin: () => Promise<void>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

function normalizeUser(raw: any): User | null {
  if (!raw || !raw.id) return null;
  return {
    ...raw,
    displayName: raw.displayName ?? raw.name ?? null,
    name: raw.displayName || raw.name || raw.email || '',
  };
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(
    normalizeUser(client.authStore.model)
  );
  const [isLoading, setIsLoading] = useState<boolean>(false);

  useEffect(() => {
    // Sync React state with NodeStack AuthStore
    const unbind = client.authStore.onChange((_token, model) => {
      setUser(normalizeUser(model));
    });

    // Hydrate fresh profile & effective IAM scopes on mount so role changes take effect immediately
    if (client.authStore.isValid) {
      client.auth
        .me()
        .then((me) => setUser(normalizeUser(me)))
        .catch(() => {
          // Leave existing state or clear if revoked
        });
    }

    return () => {
      unbind();
    };
  }, []);

  const login = async (identity: string, password: string) => {
    setIsLoading(true);
    try {
      const res = await client.auth.login(identity, password);
      setUser(normalizeUser(res.user));
    } finally {
      setIsLoading(false);
    }
  };

  const register = async (email: string, password: string, name: string) => {
    setIsLoading(true);
    try {
      const res = await client.auth.register({
        email,
        password,
        displayName: name,
      });
      setUser(normalizeUser(res.user));
    } finally {
      setIsLoading(false);
    }
  };

  const demoLogin = async () => {
    setIsLoading(true);
    const demoEmail = 'alex.vance@nodestack.dev';
    const demoPass = 'DemoPassword123!';
    const demoName = 'Alex Vance';

    try {
      try {
        const res = await client.auth.login(demoEmail, demoPass);
        setUser(normalizeUser(res.user));
        return;
      } catch {
        // Fall through to self-registration if not yet seeded
      }

      try {
        const res = await client.auth.register({
          email: demoEmail,
          password: demoPass,
          displayName: demoName,
        });
        setUser(normalizeUser(res.user));
      } catch (err: any) {
        console.warn('Demo user register notice:', err?.message || err);
        const res = await client.auth.login(demoEmail, demoPass);
        setUser(normalizeUser(res.user));
      }
    } finally {
      setIsLoading(false);
    }
  };

  const managerDemoLogin = async () => {
    setIsLoading(true);
    try {
      const res = await client.auth.login(STORE_MANAGER_EMAIL, STORE_MANAGER_PASSWORD);
      setUser(normalizeUser(res.user));
    } finally {
      setIsLoading(false);
    }
  };

  const logout = () => {
    client.auth.logout().catch(() => {
      client.authStore.clear();
    });
    setUser(null);
    try {
      localStorage.removeItem('nodestack_ecommerce_cart');
      localStorage.removeItem('nodestack_ecommerce_coupon');
      localStorage.removeItem('nodestack_session_orders');
    } catch {}
  };

  const isStoreManager = Boolean(
    user &&
      Array.isArray(user.scopes) &&
      (user.scopes.includes('collection:manager_order_insights:list') ||
        user.scopes.includes('collection:products:update') ||
        user.scopes.includes('app:admin'))
  );

  return (
    <AuthContext.Provider
      value={{
        user,
        isAuthenticated: !!user && client.authStore.isValid,
        isStoreManager,
        isLoading,
        login,
        register,
        demoLogin,
        managerDemoLogin,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
