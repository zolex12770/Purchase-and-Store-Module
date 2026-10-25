/**
 * ClearTax (Clear) GST API: "Get Taxpayer Profile".
 *   https://docs.cleartax.in/cleartax-docs/gst-api-1/gst-api-reference/taxpayer-information
 *
 *   GET {base}/gst/api/v0.2/taxable_entities/{taxable_entity_id}/gstin_verification?gstin=...
 *       header x-cleartax-auth-token
 *   GET {base}/integration/v1/authz/token          (Generate Access Token API)
 *       header x-clear-client-secret  ->  { access_token, valid_till }   (valid_till null: never expires)
 *
 * Needs a Clear workspace with an active GST product licence. This endpoint belongs to ClearTax's
 * "GST 1.0" API family, which ClearTax's docs call unsupported after 30-11-2022 while still publishing
 * this page: get ClearTax's written confirmation that it is enabled for the workspace before go-live.
 *   - A workspace administrator creates an API client USED ONLY BY THIS ERP (Settings > Integrations >
 *     API Clients, product GST): every token issued from a client secret revokes the previous one and
 *     issuing is capped at 288 a day, so a secret shared with another system makes them revoke each
 *     other's tokens. For a "Never expires" client, set its token as CLEARTAX_AUTH_TOKEN instead.
 *   - taxable_entity_id is the UUID of the company's own GSTIN in that workspace (in the ClearTax GST
 *     module it is the part of the address after /gstr/), not the business (PAN) id.
 * backend/.env (read when it changes, see provider-settings.ts):
 *   GST_API_PROVIDER=CLEARTAX
 *   CLEARTAX_TAXABLE_ENTITY_ID=...
 *   CLEARTAX_CLIENT_SECRET=...        (or CLEARTAX_AUTH_TOKEN=... for a never-expiring token)
 *   CLEARTAX_BASE_URL=https://api.clear.in   (default; https://api-sandbox.clear.in for testing)
 */
import type { GstinProvider, LookupOutcome } from '../taxpayer.js';
import { logger } from '../../../core/logger.js';
import { providerSetting } from '../provider-settings.js';
import {
  providerRequest, providerMessage, isErrorBody, failedCheck, hasUnsendableCharacter, UNSENDABLE, safeBaseUrl,
  TokenCache, signInTimeoutMs, isTimeout, type ProviderResponse, type TokenMode,
} from './http.js';
import { readGstnPayload } from './gstn-payload.js';

const NAME = 'ClearTax GST API';
const DEFAULT_BASE = 'https://api.clear.in';
const tokens = new TokenCache();

function settings() {
  return {
    base: (providerSetting('CLEARTAX_BASE_URL') || DEFAULT_BASE).replace(/\/+$/, ''),
    entityId: providerSetting('CLEARTAX_TAXABLE_ENTITY_ID'),
    clientSecret: providerSetting('CLEARTAX_CLIENT_SECRET'),
    staticToken: providerSetting('CLEARTAX_AUTH_TOKEN'),
  };
}
type Settings = ReturnType<typeof settings>;
const isTestEnvironment = (s: Settings) => safeBaseUrl(s.base) && /sandbox/i.test(new URL(s.base).hostname);
const cacheKey = (s: Settings) => `${s.base}\n${s.clientSecret}`;

const fail = (code: Extract<LookupOutcome, { kind: 'ERROR' }>['code'], message: string): LookupOutcome => ({ kind: 'ERROR', code, message });

function token(s: Settings, mode: TokenMode = 'cached') {
  if (s.staticToken) return Promise.resolve({ ok: true as const, token: s.staticToken });
  return tokens.get(cacheKey(s), async () => {
    // Its own time limit, not the first caller's: other searches may be waiting for this token.
    const limit = signInTimeoutMs();
    let r: ProviderResponse;
    try {
      r = await providerRequest(`${s.base}/integration/v1/authz/token`, { method: 'GET', headers: { 'x-clear-client-secret': s.clientSecret } }, AbortSignal.timeout(limit));
    } catch (err) {
      if (isTimeout(err)) return { ok: false, outcome: fail('TIMEOUT', `${NAME} did not answer the sign-in step within ${Math.round(limit / 1000)} seconds. Try again.`) };
      throw err;
    }
    const msg = providerMessage(r.json, [s.clientSecret]);
    if (r.status === 200) {
      const j = (r.json ?? {}) as { access_token?: unknown; valid_till?: unknown };
      if (typeof j.access_token !== 'string' || !j.access_token) {
        return { ok: false, outcome: fail('AUTH_FAILED', `${NAME} did not issue an access token.`) };
      }
      const till = Date.parse(String(j.valid_till ?? ''));
      // valid_till null = a "Never expires" client: kept until it is refused, never re-issued on a timer.
      return { ok: true, token: j.access_token, validUntil: Number.isFinite(till) ? till - 60_000 : Number.POSITIVE_INFINITY };
    }
    if (r.status === 401) {
      return { ok: false, outcome: fail('AUTH_FAILED', `${NAME} refused the client secret${msg ? ` (${msg})` : ''}. Check CLEARTAX_CLIENT_SECRET and the API client's allowed IP addresses in ClearTax.`) };
    }
    if (r.status === 429) {
      return { ok: false, outcome: fail('RATE_LIMITED', `${NAME} will not issue another access token today (its limit is 288 a day per client secret). Try again after 05:30 IST.`) };
    }
    return { ok: false, outcome: fail('SOURCE_UNAVAILABLE', `${NAME} could not issue an access token (HTTP ${r.status}). Try again later.`) };
  }, mode);
}

function classify(r: ProviderResponse, gstin: string, s: Settings, sent: string[]): LookupOutcome {
  const msg = providerMessage(r.json, sent);
  if (r.status === 200) {
    // ClearTax sends some errors with HTTP 200 ("errorResponse.errors" or "success: false"): its words, not a guess.
    if (isErrorBody(r.json)) return fail('INVALID_REQUEST', `${NAME} refused the request${msg ? `: ${msg}` : ''}.`);
    const n = readGstnPayload(gstin, r.json, NAME);
    if (!n.ok) return fail(n.code, n.message);
    return {
      kind: 'FOUND', details: n.details, provided: n.provided, missingFields: n.missingFields, notes: n.notes,
      fetchedAt: new Date().toISOString(), reference: null, raw: n.raw, testData: isTestEnvironment(s),
    };
  }
  if (r.status === 400) return fail('INVALID_REQUEST', `${NAME} refused the GSTIN${msg ? `: ${msg}` : ''}.`);
  if (r.status === 401 || r.status === 403) {
    return fail('AUTH_FAILED', `${NAME} refused the access token (HTTP ${r.status})${msg ? `: ${msg}` : ''}. The API client must include the GST product, and CLEARTAX_TAXABLE_ENTITY_ID must be your GSTIN's taxable entity id in ClearTax.`);
  }
  if (r.status === 404) {
    // Not documented for this endpoint: it points at the settings (entity id, address), never at the GSTIN.
    return fail('PROVIDER_MISCONFIGURED', `${NAME} answered HTTP 404 to the profile request${msg ? ` (${msg})` : ''}. This does not mean ${gstin} is unregistered: check CLEARTAX_TAXABLE_ENTITY_ID (the id of your own GSTIN in your Clear workspace) and CLEARTAX_BASE_URL.`);
  }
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
      // Credentials go only to an https address (plain http is allowed only to this machine, for tests).
      ...(safeBaseUrl(s.base) ? [] : ['CLEARTAX_BASE_URL (must be an https:// address)']),
      ...(['CLEARTAX_TAXABLE_ENTITY_ID', 'CLEARTAX_CLIENT_SECRET', 'CLEARTAX_AUTH_TOKEN'] as const)
        .filter((k) => hasUnsendableCharacter(providerSetting(k)))
        .map((k) => `${k} (${UNSENDABLE})`),
    ];
    return { ready: missing.length === 0, missing };
  },
  async lookup(gstin, signal) {
    const s = settings();
    const url = `${s.base}/gst/api/v0.2/taxable_entities/${encodeURIComponent(s.entityId)}/gstin_verification?gstin=${encodeURIComponent(gstin)}`;
    const profile = (t: string) => providerRequest(url, { method: 'GET', headers: { 'x-cleartax-auth-token': t } }, signal);
    let t = await token(s);
    if (!t.ok) return t.outcome;
    let used = t.token;
    let r = await profile(used);
    // A 401 on a token we hold means it was revoked (by a newer token from the same secret). If
    // another search has already replaced it, use that one; otherwise one new token and one retry,
    // at most once in ten minutes. A 403 (or a repeat) is reported, not retried, so a lasting
    // misconfiguration cannot use up the 288-a-day token limit.
    if (r.status === 401 && !s.staticToken) {
      const newer = tokens.current(cacheKey(s));
      if (newer && newer !== used) {
        used = newer;
        r = await profile(used);
      } else if (tokens.mayForce()) {
        if (tokens.holdsValid(cacheKey(s))) {
          logger.warn('ClearTax access token was refused before its expiry: it was probably revoked by a newer token. Another system may be using this API client secret; give this ERP its own API client.', { provider: 'CLEARTAX' });
        }
        t = await token(s, 'force');
        if (!t.ok) return t.outcome;
        used = t.token;
        r = await profile(used);
      } else {
        // Another search is re-issuing right now (or just did): wait for its token, and report its
        // failure as that search does (the first refusal would wrongly blame the settings).
        const shared = await token(s, 'join');
        if (!shared.ok) return shared.outcome;
        if (shared.token !== used) {
          used = shared.token;
          r = await profile(used);
        }
      }
    }
    return classify(r, gstin, s, [s.clientSecret, s.staticToken, used]);
  },
  environment: () => (isTestEnvironment(settings()) ? 'TEST' : 'LIVE'),
  async checkConnection() {
    const s = settings();
    const environment = isTestEnvironment(s) ? 'TEST' : 'LIVE';
    if (s.staticToken) {
      return { ok: true, environment, message: `A fixed access token is set (CLEARTAX_AUTH_TOKEN). ${NAME} has no call that checks it without a lookup, so the first search checks it.` };
    }
    // A real sign-in now (not the token held from earlier): it proves the secret works today. The
    // new token replaces the held one, which is fine — this ERP uses the newest.
    const t = await token(s, 'fresh');
    if (!t.ok) return failedCheck(t.outcome);
    return { ok: true, environment, message: `${NAME} accepted the client secret and issued a new access token just now. The taxable entity id is checked by the first search.` };
  },
};

/** Tests only: forget the cached access token (and the re-issue throttle). */
export function clearCleartaxToken(): void { tokens.clear(); }
