/**
 * One HTTP call to a taxpayer-data provider. Never logs headers or bodies (they carry the
 * provider's secret or token and the taxpayer's data); the caller decides what the status means.
 */
import crypto from 'node:crypto';
import type { ConnectionCheck, LookupOutcome } from '../taxpayer.js';
import { providerSetting } from '../provider-settings.js';

export type TokenResult = { ok: true; token: string } | { ok: false; outcome: LookupOutcome };

/** A failed sign-in step as a connection check (its error code and message, unchanged). */
export function failedCheck(outcome: LookupOutcome): ConnectionCheck {
  return outcome.kind === 'ERROR'
    ? { ok: false, code: outcome.code, message: outcome.message }
    : { ok: false, code: 'SOURCE_UNAVAILABLE', message: 'The provider gave an unexpected answer to the sign-in step.' };
}
type IssuedToken = { ok: true; token: string; validUntil: number } | { ok: false; outcome: LookupOutcome };

/** A token request has its own time limit: one search's time limit never cancels a token another search waits for. */
export const TOKEN_TIMEOUT_MS = 15_000;

/** The time a lookup may take (GST_API_TIMEOUT_MS, 1000-60000; 15000 when not set or out of range). */
export function lookupTimeoutMs(): number {
  const v = Number(providerSetting('GST_API_TIMEOUT_MS') || NaN);
  return Number.isFinite(v) && v >= 1000 && v <= 60_000 ? v : 15_000;
}
/** A sign-in's own limit: never shorter than the lookup's, so a longer GST_API_TIMEOUT_MS holds for it too. */
export const signInTimeoutMs = (): number => Math.max(TOKEN_TIMEOUT_MS, lookupTimeoutMs());
/** Whether a request failed because its time limit ran out (reported as TIMEOUT, not as "could not be reached"). */
export const isTimeout = (err: unknown): boolean => err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
/** At most one forced re-issue in this window, so a lasting misconfiguration cannot use up a daily token limit. */
const FORCE_WINDOW_MS = 10 * 60_000;

/**
 * How a token is wanted:
 *   cached  the held token if it is still valid, else a new one (a search)
 *   join    the same, except that a sign-in already running is waited for even when a token is
 *           held (a search whose token was just refused, waiting for another search's new one)
 *   force   a new one because the held token was just refused (a search's retry; throttled)
 *   fresh   a new one to prove the credentials work now (an administrator's "Check connection")
 */
export type TokenMode = 'cached' | 'join' | 'force' | 'fresh';

/**
 * A provider's access token, reused until shortly before it expires (forever, for a token without
 * an expiry) and fetched once even when several lookups need it at the same moment. ClearTax revokes
 * the previous token whenever a new one is issued, and caps issuing at 288 a day, so a token is
 * never fetched per lookup, and a forced re-issue (after a refusal) happens at most once per window.
 * Requests in flight are kept per credential set, so settings changed while a request runs (the
 * settings file is read when it changes) never receive the old credentials' token or verdict.
 */
export class TokenCache {
  private cached: { token: string; validUntil: number; key: string } | null = null;
  private pending = new Map<string, { promise: Promise<TokenResult>; mode: TokenMode }>();
  private lastForced = 0;

  private keyOf(settings: string): string {
    return crypto.createHash('sha256').update(settings).digest('hex');
  }

  /** `settings` identifies the credentials (hashed, never stored): new settings, new token. */
  get(settings: string, issue: () => Promise<IssuedToken>, mode: TokenMode = 'cached'): Promise<TokenResult> {
    const key = this.keyOf(settings);
    const held = this.cached && this.cached.key === key && this.cached.validUntil > Date.now() ? this.cached.token : null;
    // A sign-in already running for these credentials is shared: its token will be the newest
    // (ClearTax revokes the held one as soon as a new one is issued). Except that a search holding a
    // valid token keeps using it while an administrator's check signs in: the check may be slow or
    // fail, and neither says anything about the held token (a refusal of it is retried by the search).
    const running = this.pending.get(key);
    if (running && !(mode === 'cached' && held && running.mode === 'fresh')) return running.promise;
    if ((mode === 'cached' || mode === 'join') && held) return Promise.resolve({ ok: true, token: held });
    if (mode === 'force') this.lastForced = Date.now();
    // A forced issue replaces a token the provider has just refused: when it fails, with an answer or
    // without one (time limit, connection reset), nothing valid is held, and the next search signs in
    // afresh instead of reusing the refused token. A failed check proves nothing about the held token,
    // which is kept: issuing nothing, the provider revoked nothing.
    const dropRefused = () => { if (mode === 'force' && this.cached?.key === key) this.cached = null; };
    const promise = issue().then((r): TokenResult => {
      if (!r.ok) {
        dropRefused();
        return r;
      }
      this.cached = { token: r.token, validUntil: r.validUntil, key };
      return { ok: true, token: r.token };
    }, (err: unknown) => {
      dropRefused();
      throw err;
    }).finally(() => { this.pending.delete(key); });
    this.pending.set(key, { promise, mode });
    return promise;
  }

  /** Whether a forced re-issue is allowed now (one per FORCE_WINDOW_MS). */
  mayForce(): boolean {
    return Date.now() - this.lastForced >= FORCE_WINDOW_MS;
  }

  /** Whether an unexpired token for these settings is held (a refusal of it means it was revoked). */
  holdsValid(settings: string): boolean {
    return Boolean(this.cached && this.cached.key === this.keyOf(settings) && this.cached.validUntil > Date.now());
  }

  /** The held token for these settings (valid or not), to tell whether another search has replaced it. */
  current(settings: string): string | null {
    return this.cached && this.cached.key === this.keyOf(settings) ? this.cached.token : null;
  }

  clear(): void {
    this.cached = null;
    this.pending.clear();
    this.lastForced = 0;
  }
}

export interface ProviderResponse {
  status: number;
  /** The parsed JSON body, or null when the body was empty or not JSON. */
  json: unknown;
}

/**
 * A setting value with a character that cannot be sent in a header: a line break or another control
 * character, or anything outside printable ASCII (a curly quote or a dash pasted from a document, an
 * invisible zero-width space). Keys, secrets, tokens and entity ids are plain ASCII.
 */
export const hasUnsendableCharacter = (v: string): boolean => /[^\x20-\x7e]/.test(v);
/** How the settings screen names such a value. */
export const UNSENDABLE = 'contains a character that cannot be sent: a line break, a curly quote, or another invisible or non-ASCII character';

export async function providerRequest(
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: unknown },
  signal: AbortSignal,
): Promise<ProviderResponse> {
  // Checked here so that fetch never rejects a header with an error message that quotes its value.
  for (const [name, value] of Object.entries(init.headers)) {
    if (hasUnsendableCharacter(value)) throw new Error(`The ${name} header value ${UNSENDABLE}; check that setting in the settings file.`);
  }
  const res = await fetch(url, {
    method: init.method,
    headers: { accept: 'application/json', ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...init.headers },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal,
    redirect: 'error',
  });
  const text = await res.text();
  let json: unknown = null;
  if (text.trim()) {
    try { json = JSON.parse(text); } catch { json = null; }
  }
  return { status: res.status, json };
}

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : undefined);
/** The first entry of an error list sent as an array or as a keyed object ({ err_1: {...} }). */
const firstError = (v: unknown): Obj | undefined => (Array.isArray(v) ? asObj(v[0]) : asObj(v) ? asObj(Object.values(v as Obj)[0]) : undefined);

/** Whether a body is a provider error rather than an answer (ClearTax sends some errors with HTTP 200). */
export function isErrorBody(json: unknown): boolean {
  const o = asObj(json);
  if (!o) return false;
  return Boolean(firstError(asObj(o.errorResponse)?.errors) || firstError(o.errors) || o.success === false);
}

/** Text with any of the values we sent (secret, key, token) masked, in case a provider quotes them back. */
export function maskSent(text: string, sent: readonly string[] = []): string {
  let out = text;
  for (const value of sent) {
    if (value && value.length >= 6) out = out.split(value).join('[hidden]');
  }
  return out;
}

/**
 * A short, safe message from a provider's error body (never the whole body). Shown to users, so any
 * credential we sent (`sent`) is masked even if the provider's text repeats it.
 */
export function providerMessage(json: unknown, sent: readonly string[] = []): string {
  const o = asObj(json);
  if (!o) return '';
  const listed = firstError(asObj(o.errorResponse)?.errors) ?? firstError(o.errors);
  const nested = asObj(asObj(o.data)?.error);
  const candidates = [
    listed?.error_message, listed?.message, nested?.message, o.message, asObj(o.error)?.message, o.error,
  ];
  const found = candidates.find((v) => typeof v === 'string' && v.trim());
  return found ? maskSent(String(found).replace(/\s+/g, ' ').trim(), sent).slice(0, 200) : '';
}

/** A provider base address we may send credentials to: https, or plain http only to this machine (tests). */
export function safeBaseUrl(v: string): boolean {
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname));
  } catch {
    return false;
  }
}
