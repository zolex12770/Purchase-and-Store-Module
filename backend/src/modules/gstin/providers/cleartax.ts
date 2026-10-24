/**
 * ClearTax (Clear) GST API: "Get Taxpayer Profile".
 *   https://docs.cleartax.in/cleartax-docs/gst-api-1/gst-api-reference/taxpayer-information
 *
 *   GET {base}/gst/api/v0.2/taxable_entities/{taxable_entity_id}/gstin_verification?gstin=...
 *       header x-cleartax-auth-token
 *   GET {base}/integration/v1/authz/token          (Generate Access Token API)
 *       header x-clear-client-secret  ->  { access_token, valid_till }
 *
 * Needs a Clear workspace with the GST product: a workspace administrator creates an "API client"
 * (Settings > Integrations > API Clients) and gets its client secret; taxable_entity_id is the id
 * of the company's own GSTIN in that workspace. backend/.env:
 *   GST_API_PROVIDER=CLEARTAX
 *   CLEARTAX_TAXABLE_ENTITY_ID=...
 *   CLEARTAX_CLIENT_SECRET=...        (or CLEARTAX_AUTH_TOKEN=... for a never-expiring token)
 *   CLEARTAX_BASE_URL=https://api.clear.in   (default; https://api-sandbox.clear.in for testing)
 */
import type { GstinProvider, LookupOutcome } from '../taxpayer.js';
import { providerRequest, providerMessage, TokenCache, type ProviderResponse } from './http.js';
import { readGstnPayload } from './gstn-payload.js';

const NAME = 'ClearTax GST API';
const DEFAULT_BASE = 'https://api.clear.in';
const tokens = new TokenCache();

function settings() {
  const env = (k: string) => (process.env[k] ?? '').trim();
  return {
    base: (env('CLEARTAX_BASE_URL') || DEFAULT_BASE).replace(/\/+$/, ''),
    entityId: env('CLEARTAX_TAXABLE_ENTITY_ID'),
    clientSecret: env('CLEARTAX_CLIENT_SECRET'),
    staticToken: env('CLEARTAX_AUTH_TOKEN'),
  };
}
type Settings = ReturnType<typeof settings>;

const fail = (code: Extract<LookupOutcome, { kind: 'ERROR' }>['code'], message: string): LookupOutcome => ({ kind: 'ERROR', code, message });

function token(s: Settings, signal: AbortSignal, force = false) {
  if (s.staticToken) return Promise.resolve({ ok: true as const, token: s.staticToken });
  return tokens.get(`${s.base}\n${s.clientSecret}`, async () => {
    const r = await providerRequest(`${s.base}/integration/v1/authz/token`, { method: 'GET', headers: { 'x-clear-client-secret': s.clientSecret } }, signal);
    const msg = providerMessage(r.json);
    if (r.status === 200) {
      const j = (r.json ?? {}) as { access_token?: unknown; valid_till?: unknown };
      if (typeof j.access_token !== 'string' || !j.access_token) {
        return { ok: false, outcome: fail('AUTH_FAILED', `${NAME} did not issue an access token.`) };
      }
      const till = Date.parse(String(j.valid_till ?? ''));
      // A token without an expiry ("Never Expires") is still re-issued twice a day at most.
      return { ok: true, token: j.access_token, validUntil: Number.isFinite(till) ? till - 60_000 : Date.now() + 12 * 3600_000 };
    }
    if (r.status === 401) {
      return { ok: false, outcome: fail('AUTH_FAILED', `${NAME} refused the client secret${msg ? ` (${msg})` : ''}. Check CLEARTAX_CLIENT_SECRET and the API client's allowed IP addresses in ClearTax.`) };
    }
    if (r.status === 429) {
      return { ok: false, outcome: fail('RATE_LIMITED', `${NAME} will not issue another access token today (its limit is 288 a day per client secret). Try again after 05:30 IST.`) };
    }
    return { ok: false, outcome: fail('SOURCE_UNAVAILABLE', `${NAME} could not issue an access token (HTTP ${r.status}). Try again later.`) };
  }, force);
}

function classify(r: ProviderResponse, gstin: string, s: Settings): LookupOutcome {
  const msg = providerMessage(r.json);
  if (r.status === 200) {
    const body = r.json as Record<string, unknown> | null;
    if (body && body.success === false) return fail('INVALID_REQUEST', `${NAME} refused the request${msg ? `: ${msg}` : ''}.`);
    const n = readGstnPayload(gstin, body, NAME);
    if (!n.ok) return fail(n.code, n.message);
    return {
      kind: 'FOUND', details: n.details, provided: n.provided, missingFields: n.missingFields, notes: n.notes,
      fetchedAt: new Date().toISOString(), reference: null, raw: n.raw, testData: /sandbox/i.test(new URL(s.base).hostname),
    };
  }
  if (r.status === 400) return fail('INVALID_REQUEST', `${NAME} refused the GSTIN${msg ? `: ${msg}` : ''}.`);
  if (r.status === 401 || r.status === 403) {
    return fail('AUTH_FAILED', `${NAME} refused the access token (HTTP ${r.status})${msg ? `: ${msg}` : ''}. The API client must include the GST product, and CLEARTAX_TAXABLE_ENTITY_ID must be your GSTIN's taxable entity id in ClearTax.`);
  }
  if (r.status === 404) return { kind: 'NOT_FOUND', message: `${NAME} has no taxpayer record for ${gstin}${msg ? ` (${msg})` : ''}.` };
  if (r.status === 429) return fail('RATE_LIMITED', `${NAME} is limiting requests right now. Wait a minute and search again.`);
  if (r.status === 504) return fail('TIMEOUT', `${NAME} timed out waiting for the GST system. Try again.`);
  return fail('SOURCE_UNAVAILABLE', `${NAME} is not available right now (HTTP ${r.status}). Try again later, or check the official portal.`);
}

export const cleartaxProvider: GstinProvider = {
  code: 'CLEARTAX',
  name: NAME,
  automated: true,
  readiness() {
    const s = settings();
    const missing = [
      ...(s.entityId ? [] : ['CLEARTAX_TAXABLE_ENTITY_ID']),
      ...(s.clientSecret || s.staticToken ? [] : ['CLEARTAX_CLIENT_SECRET (or CLEARTAX_AUTH_TOKEN)']),
    ];
    return { ready: missing.length === 0, missing };
  },
  async lookup(gstin, signal) {
    const s = settings();
    const url = `${s.base}/gst/api/v0.2/taxable_entities/${encodeURIComponent(s.entityId)}/gstin_verification?gstin=${encodeURIComponent(gstin)}`;
    let t = await token(s, signal);
    if (!t.ok) return t.outcome;
    let r = await providerRequest(url, { method: 'GET', headers: { 'x-cleartax-auth-token': t.token } }, signal);
    if ((r.status === 401 || r.status === 403) && !s.staticToken) {
      // The cached token may have been revoked by a newer one: one fresh token, one retry.
      tokens.clear();
      t = await token(s, signal, true);
      if (!t.ok) return t.outcome;
      r = await providerRequest(url, { method: 'GET', headers: { 'x-cleartax-auth-token': t.token } }, signal);
    }
    return classify(r, gstin, s);
  },
};

/** Tests only: forget the cached access token. */
export function clearCleartaxToken(): void { tokens.clear(); }
