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
 * environment (sample data only, never saved here as a real record), "key_live_..." for real,
 * billed lookups. backend/.env:
 *   GST_API_PROVIDER=SANDBOX
 *   SANDBOX_API_KEY=...
 *   SANDBOX_API_SECRET=...
 *   SANDBOX_BASE_URL=https://api.sandbox.co.in   (default; https://test-api.sandbox.co.in for test keys)
 */
import type { GstinProvider, LookupOutcome } from '../taxpayer.js';
import { providerRequest, providerMessage, TokenCache, type ProviderResponse } from './http.js';
import { readGstnPayload } from './gstn-payload.js';

const NAME = 'Sandbox GST API';
const DEFAULT_BASE = 'https://api.sandbox.co.in';
const tokens = new TokenCache();

function settings() {
  const env = (k: string) => (process.env[k] ?? '').trim();
  return {
    base: (env('SANDBOX_BASE_URL') || DEFAULT_BASE).replace(/\/+$/, ''),
    apiKey: env('SANDBOX_API_KEY'),
    apiSecret: env('SANDBOX_API_SECRET'),
  };
}
type Settings = ReturnType<typeof settings>;

const fail = (code: Extract<LookupOutcome, { kind: 'ERROR' }>['code'], message: string): LookupOutcome => ({ kind: 'ERROR', code, message });
const isTestEnvironment = (s: Settings) => s.apiKey.startsWith('key_test') || new URL(s.base).hostname === 'test-api.sandbox.co.in';

/** The token's own expiry (a JWT "exp"), less a minute; 23 hours when it cannot be read. */
function expiryOf(token: string): number {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp?: unknown };
    if (typeof payload.exp === 'number' && payload.exp * 1000 > Date.now() + 120_000) return payload.exp * 1000 - 60_000;
  } catch { /* not a JWT we can read */ }
  return Date.now() + 23 * 3600_000;
}

function token(s: Settings, signal: AbortSignal, force = false) {
  return tokens.get(`${s.base}\n${s.apiKey}\n${s.apiSecret}`, async () => {
    const r = await providerRequest(`${s.base}/authenticate`, {
      method: 'POST', headers: { 'x-api-key': s.apiKey, 'x-api-secret': s.apiSecret, 'x-api-version': '1.0' },
    }, signal);
    if (r.status === 200) {
      const j = (r.json ?? {}) as { data?: { access_token?: unknown }; access_token?: unknown };
      const t = j.data?.access_token ?? j.access_token;
      if (typeof t !== 'string' || !t) return { ok: false, outcome: fail('AUTH_FAILED', `${NAME} did not issue an access token.`) };
      return { ok: true, token: t, validUntil: expiryOf(t) };
    }
    if (r.status === 401 || r.status === 403) {
      return { ok: false, outcome: fail('AUTH_FAILED', `${NAME} refused the API key or secret (HTTP ${r.status}). Check SANDBOX_API_KEY and SANDBOX_API_SECRET.`) };
    }
    if (r.status === 429) return { ok: false, outcome: fail('RATE_LIMITED', `${NAME} is limiting requests right now. Wait a minute and search again.`) };
    return { ok: false, outcome: fail('SOURCE_UNAVAILABLE', `${NAME} could not sign in (HTTP ${r.status}). Try again later.`) };
  }, force);
}

function classify(r: ProviderResponse, gstin: string, s: Settings): LookupOutcome {
  const msg = providerMessage(r.json);
  const body = (r.json ?? {}) as { data?: { status_cd?: unknown; data?: unknown; error?: { error_cd?: unknown; message?: unknown } }; transaction_id?: unknown };
  if (r.status === 200) {
    const inner = body.data;
    if (inner && String(inner.status_cd) === '1') {
      const n = readGstnPayload(gstin, inner.data, NAME);
      if (!n.ok) return fail(n.code, n.message);
      return {
        kind: 'FOUND', details: n.details, provided: n.provided, missingFields: n.missingFields, notes: n.notes,
        fetchedAt: new Date().toISOString(), reference: typeof body.transaction_id === 'string' ? body.transaction_id : null,
        raw: n.raw, testData: isTestEnvironment(s),
      };
    }
    if (inner && String(inner.status_cd) === '0') {
      const code = String(inner.error?.error_cd ?? '');
      if (code === 'FO8000') return { kind: 'NOT_FOUND', message: `The GST system has no taxpayer registered as ${gstin} (${NAME}: ${String(inner.error?.message ?? 'No records found')}).` };
      return fail('SOURCE_UNAVAILABLE', `${NAME} could not complete the search${code ? ` (${code}${msg ? `: ${msg}` : ''})` : msg ? `: ${msg}` : ''}. Try again, or check the official portal.`);
    }
    return fail('INCOMPLETE_RESPONSE', `${NAME} answered without a result for ${gstin}, so there is nothing to show.`);
  }
  if (r.status === 400 || r.status === 422) return fail('INVALID_REQUEST', `${NAME} refused the GSTIN${msg ? `: ${msg}` : ''}.`);
  if (r.status === 401) return fail('AUTH_FAILED', `${NAME} refused the API key (HTTP 401). Check SANDBOX_API_KEY and SANDBOX_API_SECRET.`);
  if (r.status === 403) {
    return fail('AUTH_FAILED', `${NAME} refused the search (HTTP 403)${msg ? `: ${msg}` : ''}. Its documented reasons: an invalid or expired token, missing permission, no wallet credits, or the usage quota is used up.`);
  }
  if (r.status === 404) return { kind: 'NOT_FOUND', message: `${NAME} has no taxpayer record for ${gstin}${msg ? ` (${msg})` : ''}.` };
  if (r.status === 429) return fail('RATE_LIMITED', `${NAME} is limiting requests right now. Wait a minute and search again.`);
  if (r.status === 503) return fail('SOURCE_UNAVAILABLE', `The GST system is not available right now (${NAME}, HTTP 503). Try again later, or check the official portal.`);
  if (r.status === 504) return fail('TIMEOUT', `${NAME} timed out waiting for the GST system. Try again.`);
  return fail('SOURCE_UNAVAILABLE', `${NAME} is not available right now (HTTP ${r.status}). Try again later, or check the official portal.`);
}

export const sandboxProvider: GstinProvider = {
  code: 'SANDBOX',
  name: NAME,
  automated: true,
  readiness() {
    const s = settings();
    const missing = [...(s.apiKey ? [] : ['SANDBOX_API_KEY']), ...(s.apiSecret ? [] : ['SANDBOX_API_SECRET'])];
    return { ready: missing.length === 0, missing };
  },
  async lookup(gstin, signal) {
    const s = settings();
    const search = (t: string) => providerRequest(`${s.base}/gst/compliance/public/gstin/search`, {
      method: 'POST', headers: { authorization: t, 'x-api-key': s.apiKey, 'x-api-version': '1.0.0' }, body: { gstin },
    }, signal);
    let t = await token(s, signal);
    if (!t.ok) return t.outcome;
    let r = await search(t.token);
    if (r.status === 403) {
      // An expired token is one of the documented 403 reasons: one fresh token, one retry.
      tokens.clear();
      t = await token(s, signal, true);
      if (!t.ok) return t.outcome;
      r = await search(t.token);
    }
    return classify(r, gstin, s);
  },
};

/** Tests only: forget the cached access token. */
export function clearSandboxToken(): void { tokens.clear(); }
