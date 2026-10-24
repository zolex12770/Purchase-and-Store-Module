/**
 * Where taxpayer details come from.
 *
 * Automatic lookup goes through a documented, authenticated API that the company subscribes to;
 * the key stays in backend/.env and is read on the server only:
 *   CLEARTAX  ClearTax (Clear) GST API, "Get Taxpayer Profile" (providers/cleartax.ts)
 *   SANDBOX   Sandbox.co.in GST Public API, "Search GSTIN", served via GST Suvidha Providers
 *             (providers/sandbox.ts)
 * Both return the GSTN "Search Taxpayer" record, read by providers/gstn-payload.ts.
 *
 * Without a configured provider the source is the official portal used BY A PERSON
 * (OFFICIAL_PORTAL): the portal answers only behind a CAPTCHA, ClearTax's free search page has no
 * public API, and this application does not get around a CAPTCHA, a login or a rate limit, nor
 * scrape a page against its terms. runLookup() bounds every call with a timeout, shares one
 * request between identical lookups in flight, and turns every failure into an outcome, so a
 * provider that hangs or breaks never takes the application down.
 */
import { logger } from '../../core/logger.js';
import type { GstinProvider, LookupOutcome } from './taxpayer.js';
import { cleartaxProvider } from './providers/cleartax.js';
import { sandboxProvider } from './providers/sandbox.js';

export * from './taxpayer.js';

export const OFFICIAL_PORTAL_URL = 'https://services.gst.gov.in/services/searchtp/';

/** The official portal, read by a person (no automatic fetch). */
export const officialPortalProvider: GstinProvider = {
  code: 'OFFICIAL_PORTAL',
  name: 'Official GST portal (checked by a person)',
  automated: false,
  readiness: () => ({ ready: true, missing: [] }),
  async lookup() {
    return {
      kind: 'MANUAL_ONLY',
      message: 'Automatic lookup is not set up on this server. Open the official GST portal, type this GSTIN and the CAPTCHA there, then enter the details you see into "Save Record".',
    };
  },
};

const PROVIDERS: Record<string, GstinProvider> = {
  [officialPortalProvider.code]: officialPortalProvider,
  [cleartaxProvider.code]: cleartaxProvider,
  [sandboxProvider.code]: sandboxProvider,
};

/**
 * The configured provider (GST_API_PROVIDER in backend/.env). No provider, a name without a
 * connector, or a provider whose settings are incomplete falls back to the portal and says what is
 * missing, never to fake data. GST_API_PROVIDER=OFFICIAL_PORTAL chooses the manual way on purpose.
 */
export function configuredProvider(): { provider: GstinProvider; note: string | null } {
  const wanted = (process.env.GST_API_PROVIDER ?? '').trim().toUpperCase();
  if (!wanted) {
    return {
      provider: officialPortalProvider,
      note: 'No GSTIN data provider account is connected to this server, so taxpayer details cannot be fetched automatically. An administrator must connect a ClearTax GST API or Sandbox GST API account (GST_API_PROVIDER and its keys in backend/.env).',
    };
  }
  const provider = PROVIDERS[wanted];
  if (!provider) {
    return {
      provider: officialPortalProvider,
      note: `GST_API_PROVIDER names "${wanted}", which this build has no connector for (it has ${Object.keys(PROVIDERS).join(', ')}); the official portal is used instead.`,
    };
  }
  const { ready, missing } = provider.readiness();
  if (!ready) {
    return {
      provider: officialPortalProvider,
      note: `${provider.name} is chosen (GST_API_PROVIDER=${provider.code}) but ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set in backend/.env, so automatic lookup is off and the official portal is used instead.`,
    };
  }
  return { provider, note: null };
}

const inFlight = new Map<string, Promise<LookupOutcome>>();

/**
 * Runs one lookup with a time limit; never throws, never logs the provider's payload. Identical
 * lookups that arrive while one is running (a double click, two users) share its answer.
 */
export function runLookup(provider: GstinProvider, gstin: string, timeoutMs = lookupTimeoutMs()): Promise<LookupOutcome> {
  const key = `${provider.code}:${gstin}`;
  const running = inFlight.get(key);
  if (running) return running;
  const started = Date.now();
  const p = lookupOnce(provider, gstin, timeoutMs).finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  void p.then((o) => {
    if (provider.automated) {
      logger.info('GSTIN provider lookup', {
        provider: provider.code, outcome: o.kind === 'ERROR' ? o.code : o.kind, ms: Date.now() - started,
        reference: o.kind === 'FOUND' ? o.reference : undefined,
      });
    }
  });
  return p;
}

function lookupTimeoutMs(): number {
  const v = Number(process.env.GST_API_TIMEOUT_MS);
  return Number.isFinite(v) && v >= 1000 && v <= 60_000 ? v : 15_000;
}

async function lookupOnce(provider: GstinProvider, gstin: string, timeoutMs: number): Promise<LookupOutcome> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<LookupOutcome>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ kind: 'ERROR', code: 'TIMEOUT', message: `${provider.name} did not answer within ${Math.round(timeoutMs / 1000)} seconds. Try again, or check the official portal.` });
    }, timeoutMs);
  });
  try {
    return await Promise.race([provider.lookup(gstin, controller.signal), timeout]);
  } catch (err) {
    // Only the error's name and message: a provider error can carry the request it failed on.
    logger.warn('GSTIN provider lookup failed', { provider: provider.code, error: err instanceof Error ? `${err.name}: ${err.message}` : 'unknown' });
    return { kind: 'ERROR', code: 'SOURCE_UNAVAILABLE', message: `${provider.name} could not be reached. Nothing was changed; try again, or check the official portal.` };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
