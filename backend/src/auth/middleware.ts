/**
 * Authentication & authorisation middleware (SRS §18, §25).
 *
 * THIS is where access control is enforced. The frontend hides what a user cannot
 * do purely for ergonomics; every route below re-checks the permission server-side,
 * so a hand-crafted request from a logged-in Viewer is rejected exactly like one
 * from a stranger.
 */
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { verifyAccessToken, safeEqual, type AccessTokenPayload } from './tokens.js';
import { openString, sessionKeyAad } from './totp.js';
import {
  AuthenticationError, AuthorizationError, PasswordChangeRequiredError, TwoFactorEnrollmentRequiredError,
} from '../core/errors.js';
import { query } from '../db/index.js';
import { runWithActor } from '../core/actor-context.js';
import { OMNIPOTENT_ROLES, PERMISSION_CODES } from './permissions.js';
import { loadPermissionBreakdown } from './effective-permissions.js'; // p2-rbac
import { getAuthPolicy, rolesRequireTwoFactor } from './policy.js';

export interface AuthUser {
  id: number;
  employeeId: string;
  employeeName: string;
  roles: string[];
  permissions: Set<string>;
  mustChangePassword: boolean;
  isSuperAdmin: boolean;
  /** p2-auth: the user_sessions row this access token is bound to. */
  sessionId?: number;
  /** p2-auth: the account's role requires two-factor authentication and it has not enrolled. */
  twoFactorEnrollmentRequired?: boolean;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

function toAuthUser(payload: AccessTokenPayload): AuthUser {
  const roles = payload.roles ?? [];
  const isSuperAdmin = roles.some((r) => OMNIPOTENT_ROLES.has(r));
  return {
    id: payload.sub,
    employeeId: payload.employeeId,
    employeeName: payload.name,
    roles,
    // A super admin holds every permission that exists, including ones added after
    // their token was issued.
    permissions: new Set(isSuperAdmin ? PERMISSION_CODES : payload.permissions ?? []),
    mustChangePassword: Boolean(payload.mustChangePassword),
    isSuperAdmin,
  };
}

function extractToken(req: Request): string | null {
  const header = req.get('authorization');
  if (header && header.toLowerCase().startsWith('bearer ')) {
    return header.slice(7).trim();
  }
  const cookie = (req.cookies as Record<string, string> | undefined)?.zolex_access;
  return cookie ?? null;
}

/* ── Live account state ─────────────────────────────────────────────────────── *
 * An access token is valid for hours and carries the roles and permissions the
 * user held when it was issued. Trusting it alone meant that a user who was
 * deactivated, had a role removed, or had their password reset by an
 * administrator kept full API access with their old rights until the token
 * expired (up to ACCESS_TOKEN_TTL — 8 hours by default), even though their
 * refresh sessions were revoked on the spot.
 *
 * So every authenticated request also checks the account as it is NOW: still
 * active, password not changed since the token was issued, whether a password
 * change is owed, and the roles and permissions currently granted. The answer
 * is cached per user for a few seconds so a busy screen costs one small lookup,
 * not one per request, and the routes that change an account call
 * `invalidateAuthState` so those changes apply immediately rather than after
 * the cache window.                                                           */

interface LiveAuthState {
  active: boolean;
  /** When the password last changed (ms since epoch), or null if never recorded. */
  passwordChangedAt: number | null;
  /** The account must replace its password before it may use anything but the auth routes. */
  mustChangePassword: boolean;
  /** p2-auth: the role requires two-factor authentication and the account has not enrolled. */
  twoFactorEnrollmentRequired: boolean;
  roles: string[];
  permissions: string[];
  loadedAt: number;
}

const LIVE_AUTH_TTL_MS = 15_000;
/** A token issued within this margin of a password change is still honoured (iat has 1 s resolution). */
const PASSWORD_CHANGE_SKEW_MS = 2_000;
const liveAuth = new Map<number, LiveAuthState>();

/* ── p2-auth: session binding ───────────────────────────────────────────────── *
 * Every access token names the user_sessions row it was issued for (`sid`), and
 * is honoured only while that session is live: not revoked (sign-out, password
 * change or reset, an administrator's "revoke sessions", deactivation) and not
 * expired. A token signed with a leaked AUTH_SECRET but naming no live session
 * is refused, so forged tokens stop working even before the secret is rotated
 * (audit SEC-01/SEC-02). A refresh rotates the refresh token on the same row, so
 * the sid survives it and other tabs' access tokens stay valid.
 * The answer is cached per session as briefly as the account state above, and
 * `invalidateAuthState(userId)` drops that user's sessions from the cache.      */

interface SessionState {
  userId: number;
  live: boolean;
  /** The session's access key (the token's sk); null for a session opened before keys existed. */
  key: string | null;
  loadedAt: number;
}

const sessionStates = new Map<number, SessionState>();
const MAX_CACHED_SESSIONS = 5_000;

/** A positive integer id from a token claim (a number, or its canonical decimal string), else null. */
export function positiveIntegerId(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value)) {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

/** Forget one session's cached state (it was revoked or rotated away). */
export function invalidateSession(sessionId: number | string | null | undefined): void {
  if (sessionId === null || sessionId === undefined) return;
  sessionStates.delete(Number(sessionId));
}

async function loadSessionState(sessionId: number): Promise<SessionState> {
  const cached = sessionStates.get(sessionId);
  if (cached && Date.now() - cached.loadedAt < LIVE_AUTH_TTL_MS) return cached;
  const rows = await query<{ user_id: string | number; live: boolean; access_key_enc: string | null }>(
    'SELECT user_id, (revoked_at IS NULL AND expires_at > now()) AS live, access_key_enc FROM user_sessions WHERE id = $1',
    [sessionId],
  );
  const row = rows[0];
  const state: SessionState = {
    userId: row ? Number(row.user_id) : 0,
    live: Boolean(row?.live),
    key: row ? openString(row.access_key_enc, sessionKeyAad(row.user_id)) : null,
    loadedAt: Date.now(),
  };
  // Bounded: forged tokens naming made-up session ids must not grow the cache without limit.
  if (sessionStates.size >= MAX_CACHED_SESSIONS) {
    const now = Date.now();
    for (const [sid, s] of sessionStates) if (now - s.loadedAt >= LIVE_AUTH_TTL_MS) sessionStates.delete(sid);
    if (sessionStates.size >= MAX_CACHED_SESSIONS) sessionStates.clear();
  }
  sessionStates.set(sessionId, state);
  return state;
}

/** Forget the cached state for one user — or everyone, when a role's permissions change. */
export function invalidateAuthState(userId?: number): void {
  if (userId === undefined) {
    liveAuth.clear();
    sessionStates.clear(); // p2-auth
    return;
  }
  liveAuth.delete(Number(userId));
  // p2-auth: a revoke, reset or sign-out for this user applies to the very next request.
  for (const [sid, s] of sessionStates) if (s.userId === Number(userId)) sessionStates.delete(sid);
}

async function loadLiveAuthState(userId: number): Promise<LiveAuthState> {
  const cached = liveAuth.get(userId);
  if (cached && Date.now() - cached.loadedAt < LIVE_AUTH_TTL_MS) return cached;

  const rows = await query<{
    is_active: boolean; password_changed_at: string | Date | null; must_change_password: boolean; two_factor_enabled: boolean;
  }>(
    `SELECT u.is_active, u.password_changed_at, u.must_change_password,
            COALESCE((SELECT tf.enabled FROM user_two_factor tf WHERE tf.user_id = u.id), FALSE) AS two_factor_enabled
       FROM users u WHERE u.id = $1 AND u.deleted_at IS NULL`,
    [userId],
  );
  const row = rows[0];
  const active = Boolean(row?.is_active);
  const { roles, permissions } = active ? await loadUserPermissions(userId) : { roles: [], permissions: [] };
  const policy = active ? await getAuthPolicy() : null;
  const state: LiveAuthState = {
    active,
    passwordChangedAt: row?.password_changed_at ? new Date(row.password_changed_at).getTime() : null,
    mustChangePassword: Boolean(row?.must_change_password),
    twoFactorEnrollmentRequired: Boolean(policy && !row?.two_factor_enabled && rolesRequireTwoFactor(policy, roles)),
    roles,
    permissions,
    loadedAt: Date.now(),
  };
  liveAuth.set(userId, state);
  return state;
}

/** Rejects the request unless a valid access token for a still-active account is present. */
export const requireAuth: RequestHandler = (req, _res, next) => {
  const token = extractToken(req);
  if (!token) {
    next(AuthenticationError('Please sign in to continue.'));
    return;
  }
  let payload: AccessTokenPayload & { iat?: number };
  try {
    payload = verifyAccessToken(token);
  } catch (err) {
    next(err);
    return;
  }
  // p2-auth: a token must name a real account and a live session. A non-numeric sub used to
  // reach `WHERE id = NaN` and answer 500; it is an invalid token, so 401.
  const userId = positiveIntegerId(payload.sub);
  if (userId === null) {
    next(AuthenticationError('Invalid session token.'));
    return;
  }
  const sessionId = positiveIntegerId((payload as { sid?: unknown }).sid);
  if (sessionId === null) {
    // Every token issued before session binding lacks a sid: the client's refresh replaces it.
    next(AuthenticationError('Your session has expired. Please sign in again.'));
    return;
  }
  const sessionKey = (payload as { sk?: unknown }).sk;
  loadSessionState(sessionId)
    .then(async (session) => {
      // The session's access key: a sid can be guessed, the key cannot.
      if (typeof sessionKey !== 'string' || !session.key || !safeEqual(sessionKey, session.key)) {
        next(AuthenticationError('Your session has expired. Please sign in again.'));
        return;
      }
      if (!session.live || session.userId !== userId) {
        // Say why when the account itself explains it (deactivated, password changed).
        if (session.userId === userId) {
          const why = await loadLiveAuthState(userId);
          if (!why.active) {
            next(AuthenticationError('This account is no longer active.'));
            return;
          }
          if (
            why.passwordChangedAt !== null && typeof payload.iat === 'number' &&
            payload.iat * 1000 + PASSWORD_CHANGE_SKEW_MS < why.passwordChangedAt
          ) {
            next(AuthenticationError('Your password was changed. Please sign in again.'));
            return;
          }
        }
        next(AuthenticationError('Your session has ended. Please sign in again.'));
        return;
      }
      const state = await loadLiveAuthState(userId);
      if (!state.active) {
        next(AuthenticationError('This account is no longer active.'));
        return;
      }
      if (
        state.passwordChangedAt !== null && typeof payload.iat === 'number' &&
        payload.iat * 1000 + PASSWORD_CHANGE_SKEW_MS < state.passwordChangedAt
      ) {
        next(AuthenticationError('Your password was changed. Please sign in again.'));
        return;
      }
      // Rights come from the database, not from the token, so a grant or a
      // removal made by an administrator is in force on the very next request.
      // So does the password-change obligation: a token minted before it was set
      // (or cleared) must not decide it.
      req.user = toAuthUser({
        ...payload, roles: state.roles, permissions: state.permissions, mustChangePassword: state.mustChangePassword,
      });
      // p2-auth
      req.user.sessionId = sessionId;
      req.user.twoFactorEnrollmentRequired = state.twoFactorEnrollmentRequired;
      // Document History (migration 069): the rest of the request acts as this user.
      const user = req.user;
      runWithActor({ userId: user.id, name: user.employeeName, source: 'ERP' }, () => next());
    })
    .catch(next);
};

/**
 * Populates `req.user` when a token is present, but never rejects. It checks only the
 * signature, so nothing may grant access on it (no route uses it); a token naming no
 * session or no valid account is ignored (p2-auth).
 */
export const optionalAuth: RequestHandler = (req, _res, next) => {
  const token = extractToken(req);
  if (token) {
    try {
      const payload = verifyAccessToken(token);
      const sid = positiveIntegerId((payload as { sid?: unknown }).sid);
      if (positiveIntegerId(payload.sub) !== null && sid !== null) {
        req.user = toAuthUser(payload);
        req.user.sessionId = sid;
      }
    } catch {
      /* anonymous */
    }
  }
  next();
};

/**
 * What a user who owes a password change may still do: see who they are, change
 * the password, and renew or end the session.
 */
const PASSWORD_CHANGE_PATHS = new Set([
  '/api/v1/auth/me', '/api/v1/auth/change-password', '/api/v1/auth/refresh', '/api/v1/auth/logout',
]);

/**
 * A user who must change their password — a bootstrap account, or anyone an
 * administrator has just set a password for — may reach only the auth routes
 * above until they do (SRS §6, R-07); everything else answers 403
 * PASSWORD_CHANGE_REQUIRED. It reads the LIVE flag `requireAuth` loaded, so the
 * block starts on the account's next request and lifts as soon as the change
 * succeeds (change-password calls `invalidateAuthState`).
 *
 * This used to be a no-op while sign-in reported mustChangePassword:false, so
 * production recorded 33 sign-ins as "password rotation required" that still
 * got full sessions. Applied globally after `requireAuth` so no module can
 * forget it; the path check fails closed for anything not listed.
 */
export const blockIfPasswordChangeRequired: RequestHandler = (req, _res, next) => {
  if (!req.user?.mustChangePassword) {
    // p2-auth: an account whose role requires two-factor authentication reaches only the auth
    // routes and its own enrolment until it enrols (TWO_FACTOR_ENROLLMENT_REQUIRED elsewhere).
    if (req.user?.twoFactorEnrollmentRequired) {
      const p = req.originalUrl.split('?')[0]!.replace(/\/+$/, '');
      if (PASSWORD_CHANGE_PATHS.has(p) || TWO_FACTOR_ENROLLMENT_PATHS.has(p)) next();
      else next(TwoFactorEnrollmentRequiredError());
      return;
    }
    next();
    return;
  }
  const path = req.originalUrl.split('?')[0]!.replace(/\/+$/, '');
  if (PASSWORD_CHANGE_PATHS.has(path)) {
    next();
    return;
  }
  next(PasswordChangeRequiredError());
};

/** p2-auth: what an account that must enrol in two-factor authentication may reach besides the auth routes. */
const TWO_FACTOR_ENROLLMENT_PATHS = new Set([
  '/api/v1/me/2fa/status', '/api/v1/me/2fa/setup', '/api/v1/me/2fa/verify-setup',
]);

/** Requires ALL of the given permission codes. */
export function requirePermission(...codes: string[]): RequestHandler {
  return (req, _res, next) => {
    const user = req.user;
    if (!user) {
      next(AuthenticationError());
      return;
    }
    const missing = codes.filter((c) => !user.permissions.has(c));
    if (missing.length > 0) {
      next(AuthorizationError(`You do not have permission to perform this action (${missing.join(', ')}).`));
      return;
    }
    next();
  };
}

/** Requires AT LEAST ONE of the given permission codes. */
export function requireAnyPermission(...codes: string[]): RequestHandler {
  return (req, _res, next) => {
    const user = req.user;
    if (!user) {
      next(AuthenticationError());
      return;
    }
    if (!codes.some((c) => user.permissions.has(c))) {
      next(AuthorizationError('You do not have permission to view this information.'));
      return;
    }
    next();
  };
}

export function requireSuperAdmin(): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) return next(AuthenticationError());
    if (!req.user.isSuperAdmin) return next(AuthorizationError('Super Admin access is required.'));
    next();
  };
}

export function hasPermission(req: Request, code: string): boolean {
  return req.user?.permissions.has(code) ?? false;
}

/** Throws unless the user holds `code`. For guards inside a service/handler body. */
export function assertPermission(req: Request, code: string): void {
  if (!hasPermission(req, code)) {
    throw AuthorizationError(`You do not have permission to perform this action (${code}).`);
  }
}

/* ── Live permission resolution ─────────────────────────────────────────────── */

/**
 * Reads a user's effective permissions from the database.
 * Used when issuing a token and by `/auth/me`, so a permission revoked by an
 * administrator takes effect at the next refresh rather than at token expiry.
 *
 * p2-rbac: the effective set is (the active roles' permissions ∪ GRANT overrides) − DENY
 * overrides (auth/effective-permissions.ts, migration 056) — the same computation the
 * User-wise Rights & Access screens show. A Super Admin still holds everything. When the
 * overrides cannot be read the lookup throws, so the request fails closed.
 */
export async function loadUserPermissions(userId: number): Promise<{ roles: string[]; permissions: string[] }> {
  const b = await loadPermissionBreakdown(Number(userId));
  const roles = b.activeRoleCodes;
  if (roles.some((r) => OMNIPOTENT_ROLES.has(r))) {
    return { roles, permissions: [...PERMISSION_CODES] };
  }
  return { roles, permissions: [...b.effective].sort() };
}
