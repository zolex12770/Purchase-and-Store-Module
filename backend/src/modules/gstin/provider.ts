/**
 * Where taxpayer details come from.
 *
 * Automatic lookup goes through a documented, authenticated API that the company subscribes to;
 * the key stays in backend/.env, is read on the server only, and is picked up when the file
 * changes (provider-settings.ts), so adding it needs no restart:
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
import type { ConnectionCheck, GstinProvider, LookupOutcome, ProviderEnvironment } from './taxpayer.js';
import { providerSetting } from './provider-settings.js';
import { cleartaxProvider } from './providers/cleartax.js';
import { sandboxProvider } from './providers/sandbox.js';
import { lookupTimeoutMs } from './providers/http.js';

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
      message: 'Automatic lookup is not connected on this server. Open the official GST portal, type this GSTIN and the CAPTCHA there, then choose "Enter details manually" and type the details you see.',
    };
  },
};

const PROVIDERS: Record<string, GstinProvider> = {
  [officialPortalProvider.code]: officialPortalProvider,
  [cleartaxProvider.code]: cleartaxProvider,
  [sandboxProvider.code]: sandboxProvider,
};

/** Whether a saved record's source code is an automatic provider (its details are the provider's answer). */
export const isAutomatedSource = (code: string): boolean => PROVIDERS[code]?.automated === true;

/** Where automatic lookup stands: shown on the screen, and to administrators with what is missing. */
export interface ProviderStatus {
  /** A provider is configured and its settings are complete (searches fetch from it). */
  connected: boolean;
  provider: GstinProvider;
  /**
   * The provider GST_API_PROVIDER names (its code); 'UNKNOWN' when it names none of this build's, or
   * null when it is not set. The value itself is never repeated back: it comes from a file edited by
   * hand, and a mistyped line can put a key into it.
   */
  chosen: string | null;
  environment: ProviderEnvironment | null;
  /** Names of the settings still missing for the chosen provider (never values). */
  missing: string[];
  note: string | null;
}

/**
 * The configured provider (GST_API_PROVIDER, read from backend/.env when it changes — see
 * provider-settings.ts). No provider, a name without a connector, or a provider whose settings are
 * incomplete falls back to the portal and says what is missing, never to fake data.
 * GST_API_PROVIDER=OFFICIAL_PORTAL chooses the manual way on purpose.
 */
export function providerStatus(): ProviderStatus {
  const wanted = providerSetting('GST_API_PROVIDER').toUpperCase();
  const provider = wanted ? PROVIDERS[wanted] : undefined;
  const manual = (note: string | null, missing: string[] = []): ProviderStatus => ({
    connected: false, provider: officialPortalProvider, chosen: provider ? provider.code : wanted ? 'UNKNOWN' : null, environment: null, missing, note,
  });
  if (!wanted) {
    return manual('No GSTIN data provider account is connected to this server, so taxpayer details cannot be fetched automatically. An administrator must connect a ClearTax GST API or Sandbox GST API account (see "Connect automatic lookup" on this page).', ['GST_API_PROVIDER']);
  }
  if (!provider) {
    return manual(`GST_API_PROVIDER is set to a name this build has no connector for (it has ${Object.keys(PROVIDERS).join(', ')}), so the official portal is used instead. Check that line in the settings file.`, ['GST_API_PROVIDER (not a provider name this build knows)']);
  }
  if (!provider.automated) return manual(null);
  const { ready, missing } = provider.readiness();
  if (!ready) {
    return manual(`${provider.name} is chosen (GST_API_PROVIDER=${provider.code}) but ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set, so automatic lookup is off and the official portal is used instead.`, missing);
  }
  return { connected: true, provider, chosen: wanted, environment: provider.environment?.() ?? 'LIVE', missing: [], note: null };
}

export function configuredProvider(): { provider: GstinProvider; note: string | null } {
  const { provider, note } = providerStatus();
  return { provider, note };
}

export type VerificationState = 'CONNECTED' | 'NOT_CONNECTED' | 'CONNECTION_ERROR' | 'NOT_VERIFIED';

interface VerificationRecord {
  state: VerificationState;
  testedAt: string | null;
  message: string | null;
  error: string | null;
  configFingerprint: string;
}

let lastVerification: VerificationRecord = {
  state: 'NOT_CONNECTED',
  testedAt: null,
  message: null,
  error: null,
  configFingerprint: '',
};

function currentConfigFingerprint(s: ProviderStatus): string {
  return `${s.chosen ?? ''}:${s.missing.join(',')}:${s.environment ?? ''}`;
}

export function getProviderVerificationState(): {
  verificationState: VerificationState;
  lastTestedAt: string | null;
  lastMessage: string | null;
  lastError: string | null;
} {
  const s = providerStatus();
  if (!s.connected) {
    return {
      verificationState: 'NOT_CONNECTED',
      lastTestedAt: lastVerification.testedAt,
      lastMessage: s.note,
      lastError: null,
    };
  }
  const fp = currentConfigFingerprint(s);
  if (lastVerification.configFingerprint !== fp) {
    return {
      verificationState: 'NOT_VERIFIED',
      lastTestedAt: null,
      lastMessage: 'Provider configured but connection not yet tested.',
      lastError: null,
    };
  }
  return {
    verificationState: lastVerification.state,
    lastTestedAt: lastVerification.testedAt,
    lastMessage: lastVerification.message,
    lastError: lastVerification.error,
  };
}

export function recordVerificationResult(s: ProviderStatus, check: ConnectionCheck) {
  const fp = currentConfigFingerprint(s);
  const now = new Date().toISOString();
  if (check.ok) {
    lastVerification = {
      state: 'CONNECTED',
      testedAt: now,
      message: check.message,
      error: null,
      configFingerprint: fp,
    };
  } else {
    lastVerification = {
      state: 'CONNECTION_ERROR',
      testedAt: now,
      message: null,
      error: check.message,
      configFingerprint: fp,
    };
  }
}

/**
 * An administrator's "Check connection": the provider's sign-in step only (no lookup is spent),
 * within the lookup time limit; never throws, never logs a key or token.
 */
export async function checkProviderConnection(provider: GstinProvider): Promise<ConnectionCheck> {
  const s = providerStatus();
  if (!provider.checkConnection) {
    const res: ConnectionCheck = { ok: false, code: 'INVALID_REQUEST', message: 'No automated provider is configured, so there is no connection to check.' };
    recordVerificationResult(s, res);
    return res;
  }
  const timeoutMs = lookupTimeoutMs();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ConnectionCheck>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ ok: false, code: 'TIMEOUT', message: `${provider.name} did not answer the sign-in step within ${Math.round(timeoutMs / 1000)} seconds.` });
    }, timeoutMs);
  });
  let result: ConnectionCheck;
  try {
    result = await Promise.race([provider.checkConnection(controller.signal), timeout]);
  } catch (err) {
    logger.warn('GSTIN provider connection check failed', { provider: provider.code, error: err instanceof Error ? `${err.name}: ${err.message}` : 'unknown' });
    result = { ok: false, code: 'SOURCE_UNAVAILABLE', message: `${provider.name} could not be reached.` };
  } finally {
    if (timer) clearTimeout(timer);
  }
  recordVerificationResult(s, result);
  logger.info('GSTIN provider connection check', { provider: provider.code, ok: result.ok, ...(result.ok ? { environment: result.environment } : { code: result.code }) });
  return result;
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
