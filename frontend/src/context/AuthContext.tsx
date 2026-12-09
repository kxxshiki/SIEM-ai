import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import axios from "axios";
import { api, AUTH_REQUEST_TIMEOUT_MS, TOKEN_KEY } from "@/lib/api";
import { clearQueryCache, seedQueryCache } from "@/lib/queryCache";
import { adminOverviewKey } from "@/lib/adminDashboard";
import { discardUploadQueue } from "@/lib/uploadQueue";
import type { LoginResponse, User } from "@/types";

const USER_KEY = "siem_user"; // username and role only; the server still checks every request

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  showWelcome: boolean;
  loginWithToken: (res: LoginResponse) => void;
  updateUsername: (res: LoginResponse) => void;
  dismissWelcome: () => void;
  refreshUser: () => Promise<boolean>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

function readCachedUser(): User | null {
  try {
    if (!localStorage.getItem(TOKEN_KEY)) return null;
    const raw = localStorage.getItem(USER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { username?: unknown; role?: unknown };
    if (typeof parsed.username === "string" && typeof parsed.role === "string") {
      return { username: parsed.username, role: parsed.role } as User;
    }
  } catch {
    /* ignore a damaged cache */
  }
  return null;
}

function remember(u: { username: string; role: string }): void {
  try {
    localStorage.setItem(USER_KEY, JSON.stringify({ username: u.username, role: u.role }));
  } catch {
    /* storage unavailable */
  }
}

function forget(): void {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(readCachedUser);
  const [showWelcome, setShowWelcome] = useState(false);
  const sessionRevision = useRef(0);
  const [loading, setLoading] = useState<boolean>(
    () => localStorage.getItem(TOKEN_KEY) !== null && readCachedUser() === null
  );

  // Verify the saved session in the background. The page does not wait for this.
  useEffect(() => {
    if (!localStorage.getItem(TOKEN_KEY)) {
      setLoading(false);
      return;
    }
    let mounted = true;
    const revision = sessionRevision.current;
    const isCurrent = () => mounted && revision === sessionRevision.current;
    api
      .get<User>("/auth/me", { timeout: AUTH_REQUEST_TIMEOUT_MS })
      .then((res) => {
        if (!isCurrent()) return;
        setUser(res.data);
        remember(res.data);
      })
      .catch((err) => {
        if (!isCurrent()) return;
        const status = axios.isAxiosError(err) ? err.response?.status : undefined;
        if (status === 401 || status === 403) {
          forget();
          clearQueryCache();
          setUser(null);
        }
        // Network or server error: keep the session and try again on the next request.
      })
      .finally(() => { if (isCurrent()) setLoading(false); });
    return () => { mounted = false; };
  }, []);

  const loginWithToken = useCallback((res: LoginResponse) => {
    sessionRevision.current += 1;
    setLoading(false);
    clearQueryCache();
    if (res.role === "admin" && res.dashboard_overview) {
      const key = adminOverviewKey();
      seedQueryCache(key, { key, value: res.dashboard_overview });
    }
    localStorage.setItem(TOKEN_KEY, res.access_token);
    remember(res);
    setUser({ username: res.username, role: res.role, email: res.email, full_name: res.full_name });
    setShowWelcome(res.role !== "admin");
  }, []);

  const updateUsername = useCallback((res: LoginResponse) => {
    sessionRevision.current += 1;
    setLoading(false);
    localStorage.setItem(TOKEN_KEY, res.access_token);
    remember(res);
    setUser((current) => ({
      ...current, username: res.username, role: res.role,
      email: res.email ?? current?.email, full_name: res.full_name === undefined ? current?.full_name : res.full_name,
    }));
  }, []);

  const dismissWelcome = useCallback(() => setShowWelcome(false), []);

  const refreshUser = useCallback(async () => {
    const revision = sessionRevision.current;
    try {
      const { data } = await api.get<User>("/auth/me", { timeout: AUTH_REQUEST_TIMEOUT_MS });
      if (revision !== sessionRevision.current) return false;
      setUser(data);
      remember(data);
      return true;
    } catch {
      return false;
    }
  }, []);

  const logout = useCallback(() => {
    discardUploadQueue();
    sessionRevision.current += 1;
    setLoading(false);
    const token = localStorage.getItem(TOKEN_KEY);
    forget();
    clearQueryCache();
    setUser(null);
    setShowWelcome(false);
    if (token) {
      // Best effort. The server invalidates ALL tokens of this user.
      api
        .post("/auth/logout", null, { headers: { Authorization: `Bearer ${token}` } })
        .catch(() => undefined);
    }
  }, []);

  const value = useMemo(
    () => ({ user, loading, showWelcome, loginWithToken, updateUsername, dismissWelcome, refreshUser, logout }),
    [user, loading, showWelcome, loginWithToken, updateUsername, dismissWelcome, refreshUser, logout]
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>");
  return ctx;
}
