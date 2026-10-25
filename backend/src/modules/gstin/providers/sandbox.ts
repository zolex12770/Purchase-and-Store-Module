/**
 * Sandbox.co.in GST Public API: "Search GSTIN" (the GSTN Search Taxpayer record, served through
 * GSTN-authorised GST Suvidha Providers).
 *   https://developer.sandbox.co.in/api-reference/gst/compliance/endpoints/public/search_gstin
 *
 *   POST {base}/authenticate                      headers x-api-key, x-api-secret
 *        -> { data: { access_token } }  (valid 24 hours; sent as-is, not as "Bearer")
 *   POST {base}/gst/compliance/public/gstin/search  headers authorization, x-api-key; body { gstin }
 *        -> { data: { status_cd: "1", data: { ...GSTN record } } }
 *        -> { data: { status_cd: "0", error: { error_cd: "FO8000", message: "No records found" } } }
 * The x-accept-cache header is never sent, so every search reaches the GST system (no cached answer).
 *
 * Keys come from console.sandbox.co.in (Settings > API Keys): "key_test_..." for the free test
 * environment (sample data only, never saved here as a real record), "key_live_..." for real
 * lookups (the free 14-day trial includes live keys; plans are monthly). Sandbox's GST overview says
 * its GST APIs need ASP onboarding with its GSP partner (Quicko); whether that covers this public
 * search is not stated — confirm with help@sandbox.co.in before go-live. backend/.env (read when it
 * changes, see provider-settings.ts):
 *   GST_API_PROVIDER=SANDBOX
 *   SANDBOX_API_KEY=...
 *   SANDBOX_API_SECRET=...
 *   SANDBOX_BASE_URL=https://api.sandbox.co.in   (default; https://test-api.sandbox.co.in for test keys)
 */
import type { GstinProvider, LookupOutcome } from '../taxpayer.js';
import { providerSetting } from '../provider-settings.js';
import {
  providerRequest, providerMessage, maskSent, failedCheck, hasUnsendableCharacter, UNSENDABLE, safeBaseUrl,
  TokenCache, signInTimeoutMs, isTimeout, type ProviderResponse, type TokenMode,
} from './http.js';
import { readGstnPayload } from './gstn-payload.js';

const NAME = 'Sandbox GST API';
const DEFAULT_BASE = 'https://api.sandbox.co.in';
const tokens = new TokenCache();

function settings() {
  return {
    base: (providerSetting('SANDBOX_BASE_URL') || DEFAULT_BASE).replace(/\/+$/, ''),
    apiKey: providerSetting('SANDBOX_API_KEY'),
    apiSecret: providerSetting('SANDBOX_API_SECRET'),
  };
}
type Settings = ReturnType<typeof settings>;
const cacheKey = (s: Settings) => `${s.base}\n${s.apiKey}\n${s.apiSecret}`;

const fail = (code: Extract<LookupOutcome, { kind: 'ERROR' }>['code'], message: string): LookupOutcome => ({ kind: 'ERROR', code, message });
const isTestEnvironment = (s: Settings) => s.apiKey.startsWith('key_test') || (safeBaseUrl(s.base) && new URL(s.base).hostname === 'test-api.sandbox.co.in');

/** The token's own expiry (a JWT "exp"), less a minute; 23 hours when it cannot be read. */
function expiryOf(token: string): number {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp?: unknown };
    if (typeof payload.exp === 'number' && payload.exp * 1000 > Date.now() + 120_000) return payload.exp * 1000 - 60_000;
  } catch { /* not a JWT we can read */ }
  return Date.now() + 23 * 3600_000;
}

function token(s: Settings, mode: TokenMode = 'cached') {
  return tokens.get(cacheKey(s), async () => {
    // Its own time limit, not the first caller's: other searches may be waiting for this token.
    const limit = signInTimeoutMs();
    let r: ProviderResponse;
    try {
      r = await providerRequest(`${s.base}/authenticate`, {
        method: 'POST', headers: { 'x-api-key': s.apiKey, 'x-api-secret': s.apiSecret, 'x-api-version': '1.0' },
      }, AbortSignal.timeout(limit));
    } catch (err) {
      if (isTimeout(err)) return { ok: false, outcome: fail('TIMEOUT', `${NAME} did not answer the sign-in step within ${Math.round(limit / 1000)} seconds. Try again.`) };
      throw err;
    }
    const msg = providerMessage(r.json, [s.apiKey, s.apiSecret]);
    if (r.status === 200) {
      const j = (r.json ?? {}) as { data?: { access_token?: unknown }; access_token?: unknown };
      const t = j.data?.access_token ?? j.access_token;
      if (typeof t !== 'string' || !t) return { ok: false, outcome: fail('AUTH_FAILED', `${NAME} did not issue an access token.`) };
      return { ok: true, token: t, validUntil: expiryOf(t) };
    }
    if (r.status === 401 || r.status === 403) {
      return { ok: false, outcome: fail('AUTH_FAILED', `${NAME} refused the API key or secret (HTTP ${r.status})${msg ? `: ${msg}` : ''}. Check SANDBOX_API_KEY and SANDBOX_API_SECRET.`) };
    }
    if (r.status === 429) return { ok: false, outcome: fail('RATE_LIMITED', `${NAME} is limiting requests right now. Wait a minute and search again.`) };
    return { ok: false, outcome: fail('SOURCE_UNAVAILABLE', `${NAME} could not sign in (HTTP ${r.status}). Try again later.`) };
  }, mode);
}

function classify(r: ProviderResponse, gstin: string, s: Settings, sent: string[]): LookupOutcome {
  const msg = providerMessage(r.json, sent);
  const body = (r.json ?? {}) as { data?: { status_cd?: unknown; data?: unknown; error?: { error_cd?: unknown; message?: unknown } }; transaction_id?: unknown };
  // Sandbox asks for its request id on every support question; every answer carries one. Kept to the
  // register's column size (120), so an odd answer can never make the save fail.
  const requestId = typeof body.transaction_id === 'string' && body.transaction_id.trim() ? body.transaction_id.trim().slice(0, 120) : null;
  const ref = requestId ? ` Sandbox request id: ${requestId}.` : '';
  if (r.status === 200) {
    const inner = body.data;
    if (inner && String(inner.status_cd) === '1') {
      const n = readGstnPayload(gstin, inner.data, NAME);
      if (!n.ok) return fail(n.code, n.message);
      return {
        kind: 'FOUND', details: n.details, provided: n.provided, missingFields: n.missingFields, notes: n.notes,
        fetchedAt: new Date().toISOString(), reference: requestId, raw: n.raw, testData: isTestEnvironment(s),
      };
    }
    if (inner && String(inner.status_cd) === '0') {
      const code = String(inner.error?.error_cd ?? '').slice(0, 40);
      if (code === 'FO8000') {
        const said = typeof inner.error?.message === 'string' && inner.error.message.trim()
          ? maskSent(inner.error.message.replace(/\s+/g, ' ').trim(), sent).slice(0, 200)
          : 'No records found';
        return { kind: 'NOT_FOUND', message: `The GST system has no taxpayer registered as ${gstin} (${NAME}: ${said}).${ref}` };
      }
      return fail('SOURCE_UNAVAILABLE', `${NAME} could not complete the search${code ? ` (${code}${msg ? `: ${msg}` : ''})` : msg ? `: ${msg}` : ''}. Try again, or check the official portal.${ref}`);
    }
    return fail('INCOMPLETE_RESPONSE', `${NAME} answered without a result for ${gstin}, so there is nothing to show.${ref}`);
  }
  if (r.status === 400 || r.status === 422) return fail('INVALID_REQUEST', `${NAME} refused the GSTIN${msg ? `: ${msg}` : ''}.${ref}`);
  if (r.status === 401) return fail('AUTH_FAILED', `${NAME} refused the API key (HTTP 401). Check SANDBOX_API_KEY and SANDBOX_API_SECRET.${ref}`);
  if (r.status === 403) {
    return fail('AUTH_FAILED', `${NAME} refused the search (HTTP 403)${msg ? `: ${msg}` : ''}. Its documented reasons: an invalid or expired token, missing permission, the plan's monthly quota or the free trial (1,000 calls or 14 days) used up, or access revoked.${ref}`);
  }
  if (r.status === 404) {
    // Sandbox documents 404 as "invalid endpoint url": the settings are wrong, the GSTIN is not judged.
    return fail('PROVIDER_MISCONFIGURED', `${NAME} answered HTTP 404 to the search (its documented meaning: invalid endpoint address). This does not mean ${gstin} is unregistered: check SANDBOX_BASE_URL.${ref}`);
  }
  if (r.status === 429) return fail('RATE_LIMITED', `${NAME} is limiting requests right now. Wait a minute and search again.${ref}`);
  if (r.status === 503) return fail('SOURCE_UNAVAILABLE', `The GST system is not available right now (${NAME}, HTTP 503). Try again later, or check the official portal.${ref}`);
  if (r.status === 504) return fail('TIMEOUT', `${NAME} timed out waiting for the GST system. Try again.${ref}`);
  return fail('SOURCE_UNAVAILABLE', `${NAME} is not available right now (HTTP ${r.status}). Try again later, or check the official portal.${ref}`);
}

export const sandboxProvider: GstinProvider = {
  code: 'SANDBOX',
  name: NAME,
  automated: true,
  readiness() {
    const s = settings();
    const missing = [
      ...(s.apiKey ? [] : ['SANDBOX_API_KEY']),
      ...(s.apiSecret ? [] : ['SANDBOX_API_SECRET']),
      // Credentials go only to an https address (plain http is allowed only to this machine, for tests).
      ...(safeBaseUrl(s.base) ? [] : ['SANDBOX_BASE_URL (must be an https:// address)']),
      ...(['SANDBOX_API_KEY', 'SANDBOX_API_SECRET'] as const)
        .filter((k) => hasUnsendableCharacter(providerSetting(k)))
        .map((k) => `${k} (${UNSENDABLE})`),
    ];
    return { ready: missing.length === 0, missing };
  },
  async lookup(gstin, signal) {
    const s = settings();
    const search = (t: string) => providerRequest(`${s.base}/gst/compliance/public/gstin/search`, {
      method: 'POST', headers: { authorization: t, 'x-api-key': s.apiKey, 'x-api-version': '1.0.0' }, body: { gstin },
    }, signal);
    let t = await token(s);
    if (!t.ok) return t.outcome;
    let used = t.token;
    let r = await search(used);
    // An expired or replaced token is one of the documented 403 reasons. If another search has already
    // replaced it, use that one; otherwise one new token and one retry, at most once in ten minutes
    // (a lasting 403 — quota, permission — is reported, not retried on every search).
    if (r.status === 403) {
      const newer = tokens.current(cacheKey(s));
      if (newer && newer !== used) {
        used = newer;
        r = await search(used);
      } else if (tokens.mayForce()) {
        t = await token(s, 'force');
        if (!t.ok) return t.outcome;
        used = t.token;
        r = await search(used);
      } else {
        // Another search is re-issuing right now: wait for its token, and report its failure as that
        // search does (the first refusal would wrongly blame the plan or the keys).
        const shared = await token(s, 'join');
        if (!shared.ok) return shared.outcome;
        if (shared.token !== used) {
          used = shared.token;
          r = await search(used);
        }
      }
    }
    return classify(r, gstin, s, [s.apiKey, s.apiSecret, used]);
  },
  environment: () => (isTestEnvironment(settings()) ? 'TEST' : 'LIVE'),
  async checkConnection() {
    const s = settings();
    // A real sign-in now (not the token held from earlier): it proves the key and secret work today.
    const t = await token(s, 'fresh');
    if (!t.ok) return failedCheck(t.outcome);
    return isTestEnvironment(s)
      ? { ok: true, environment: 'TEST', message: `${NAME} accepted the TEST key: searches return sample data only and cannot be saved. Use a live key (key_live_...) for real lookups.` }
      : { ok: true, environment: 'LIVE', message: `${NAME} accepted the live API key and secret and issued a new access token just now. The first search checks the plan's access to GSTIN search.` };
  },
};

/** Tests only: forget the cached access token (and the re-issue throttle). */
export function clearSandboxToken(): void { tokens.clear(); }
