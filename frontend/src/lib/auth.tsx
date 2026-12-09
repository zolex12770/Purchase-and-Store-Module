/**
 * Authentication context (SRS §5, §18).
 *
 * `can()` drives permission-aware UI. It is a CONVENIENCE, not a security
 * boundary — every route it guards is re-checked server-side, so hiding a button
 * here only improves ergonomics; it never grants or withholds actual access.
 */
import { createContext, useContext, useState, useEffect, useCallback, useMemo, type ReactNode } from 'react';
import {
  api, setAccessToken, setUnauthenticatedHandler, setPasswordChangeRequiredHandler, resetRefreshState, refreshSession, ApiError,
  setTwoFactorEnrollmentRequiredHandler,
} from './api';

export interface CurrentUser {
  id: number;
  employeeId: string;
  employeeName: string;
  designation: string;
  email: string | null;
  mobileNo?: string | null;
  department?: string | null;
  departmentId?: number | null;
  lastLoginAt?: string | null;
  roles: string[];
  permissions: string[];
  mustChangePassword: boolean;
  /** p2-auth: the account signs in with an authenticator code as well. */
  twoFactorEnabled?: boolean;
  /** p2-auth: the role requires two-factor authentication and the account has not enrolled yet. */
  twoFactorEnrollmentRequired?: boolean;
}

/** p2-auth: the password was right and the account uses two-factor authentication. */
export interface TwoFactorChallenge {
  twoFactorRequired: true;
  challengeToken: string;
  methods: string[];
  expiresAt: string;
}

export function isTwoFactorChallenge(v: unknown): v is TwoFactorChallenge {
  return typeof v === 'object' && v !== null && (v as { twoFactorRequired?: unknown }).twoFactorRequired === true;
}

interface AuthState {
  user: CurrentUser | null;
  loading: boolean;
  /** Resolves to the signed-in user, or to the second step when the account uses two-factor authentication. */
  signIn: (employeeId: string, password: string) => Promise<CurrentUser | TwoFactorChallenge>;
  /** p2-auth: completes a two-factor sign-in with an authenticator code or a recovery code. */
  completeTwoFactor: (challengeToken: string, input: { code?: string; recoveryCode?: string }) => Promise<{ user: CurrentUser; recoveryCodesLeft?: number }>;
  signOut: () => Promise<void>;
  refreshUser: () => Promise<void>;
  /**
   * Ends every session (the server revokes them all). With `continueAs` — the
   * signed-in Employee ID — it then signs straight back in with the new password
   * (an account with two-factor authentication gets `onTwoFactor` with the next step).
   */
  changePassword: (
    currentPassword: string, newPassword: string,
    options?: { continueAs?: string; onTwoFactor?: (challenge: TwoFactorChallenge) => void },
  ) => Promise<string>;
  can: (...permissions: string[]) => boolean;
  canAny: (...permissions: string[]) => boolean;
  isSuperAdmin: boolean;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<CurrentUser | null>(null);
  const [loading, setLoading] = useState(true);

  const loadUser = useCallback(async () => {
    try {
      const me = await api.get<CurrentUser>('/auth/me');
      setUser(me);
    } catch {
      setUser(null);
    }
  }, []);

  // On boot, restore a session from the httpOnly refresh cookie.
  //
  // This goes through the SHARED `refreshSession()` rather than its own fetch, so
  // that React StrictMode's double-invoked effect and any queries firing at the
  // same moment all coalesce onto one network call. The server rotates the refresh
  // token, so a second concurrent call would present an already-revoked one.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const outcome = await refreshSession();
        if (!cancelled && outcome.ok && outcome.user) {
          setUser(outcome.user as CurrentUser);
        }
      } catch {
        /* no session — land on the public routes */
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // A hard 401 anywhere clears local state so the UI cannot pretend to be signed in.
  useEffect(() => {
    setUnauthenticatedHandler(() => setUser(null));
    return () => setUnauthenticatedHandler(null);
  }, []);

  // A 403 PASSWORD_CHANGE_REQUIRED anywhere means this account owes a password
  // change the session did not know about; marking it so puts the change-password
  // screen up (App.tsx RequireAuth) in place of the screen that was refused.
  useEffect(() => {
    setPasswordChangeRequiredHandler(() => setUser((u) => (u && !u.mustChangePassword ? { ...u, mustChangePassword: true } : u)));
    return () => setPasswordChangeRequiredHandler(null);
  }, []);

  // p2-auth: a 403 TWO_FACTOR_ENROLLMENT_REQUIRED means the role now requires two-factor
  // authentication; the sign-in screen's enrolment step takes over (App.tsx RequireAuth).
  useEffect(() => {
    setTwoFactorEnrollmentRequiredHandler(() => setUser((u) => (u && !u.twoFactorEnrollmentRequired ? { ...u, twoFactorEnrollmentRequired: true } : u)));
    return () => setTwoFactorEnrollmentRequiredHandler(null);
  }, []);

  const signIn = useCallback(async (employeeId: string, password: string): Promise<CurrentUser | TwoFactorChallenge> => {
    const res = await api.post<{ accessToken: string; user: CurrentUser } | TwoFactorChallenge>('/auth/login', {
      employeeId,
      password,
    });
    // p2-auth: the password alone opens no session for an account with two-factor authentication.
    if (isTwoFactorChallenge(res)) return res;
    setAccessToken(res.accessToken);
    // A fresh sign-in re-arms token refresh after any previous failure.
    resetRefreshState();
    setUser(res.user);
    return res.user;
  }, []);

  const completeTwoFactor = useCallback(async (challengeToken: string, input: { code?: string; recoveryCode?: string }) => {
    const res = await api.post<{ accessToken: string; user: CurrentUser; recoveryCodesLeft?: number }>('/auth/login/2fa', {
      challengeToken, ...input,
    });
    setAccessToken(res.accessToken);
    resetRefreshState();
    setUser(res.user);
    return { user: res.user, recoveryCodesLeft: res.recoveryCodesLeft };
  }, []);

  const signOut = useCallback(async () => {
    try {
      await api.post('/auth/logout');
    } catch {
      /* sign out locally even if the server call fails */
    }
    setAccessToken(null);
    setUser(null);
  }, []);

  const changePassword = useCallback(async (
    currentPassword: string, newPassword: string,
    options: { continueAs?: string; onTwoFactor?: (challenge: TwoFactorChallenge) => void } = {},
  ) => {
    const res = await api.post<{ message: string }>('/auth/change-password', {
      currentPassword,
      newPassword,
    });
    // The server revokes every session on a password change, so sign out locally.
    setAccessToken(null);
    if (options.continueAs) {
      // A user who had to change their password continues into the application
      // on a new session rather than being sent back to the sign-in form. The
      // signed-in user stays in place meanwhile, so that screen does not flash.
      try {
        const next = await signIn(options.continueAs, newPassword);
        if (isTwoFactorChallenge(next)) {
          // p2-auth: the new session needs the authenticator code too.
          setUser(null);
          options.onTwoFactor?.(next);
        }
        return res.message;
      } catch {
        /* the password is changed regardless — they sign in with it themselves */
      }
    }
    setUser(null);
    return res.message;
  }, [signIn]);

  const permissionSet = useMemo(() => new Set(user?.permissions ?? []), [user]);

  const can = useCallback(
    (...permissions: string[]) => permissions.every((p) => permissionSet.has(p)),
    [permissionSet],
  );
  const canAny = useCallback(
    (...permissions: string[]) => permissions.some((p) => permissionSet.has(p)),
    [permissionSet],
  );

  const value = useMemo<AuthState>(
    () => ({
      user,
      loading,
      signIn,
      completeTwoFactor,
      signOut,
      refreshUser: loadUser,
      changePassword,
      can,
      canAny,
      isSuperAdmin: (user?.roles ?? []).includes('SUPER_ADMIN'),
    }),
    [user, loading, signIn, completeTwoFactor, signOut, loadUser, changePassword, can, canAny],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>.');
  return ctx;
}

export { ApiError };
