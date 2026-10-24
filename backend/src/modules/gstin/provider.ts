/**
 * Where taxpayer details come from.
 *
 * Neither the GST portal's taxpayer search (services.gst.gov.in/services/searchtp) nor ClearTax's
 * search offers an open API: the portal answers only behind a CAPTCHA, and this application
 * does not get around a CAPTCHA, a login or a rate limit, nor scrape a page against its terms.
 * So the one provider today is the official portal used BY A PERSON: the screen opens the
 * portal, the user reads the result there and saves it through the structured form (source
 * OFFICIAL_PORTAL, with who saved it and when).
 *
 * An approved API (a GST Suvidha Provider, or a paid service the company subscribes to) plugs in
 * as another GstinProvider: its key stays in backend/.env, is read on the server only, and
 * nothing in the screen or the table changes. runLookup() bounds every call with a timeout and
 * turns every failure into an outcome, so a provider that hangs or breaks never takes the
 * application down.
 */
import { logger } from '../../core/logger.js';

/** The fields a provider may return; anything it does not return is listed in `missingFields`. */
export interface TaxpayerDetails {
  legalName: string;
  tradeName: string;
  registrationDate: string | null;
  constitutionOfBusiness: string;
  status: string;
  taxpayerType: string;
  cancellationDate: string | null;
  aadhaarAuthenticated: 'YES' | 'NO' | 'NOT_AVAILABLE';
  ekycVerified: 'YES' | 'NO' | 'NOT_AVAILABLE';
  natureOfBusiness: string[];
  additionalTradeNames: string[];
  stateJurisdiction: { state?: string; division?: string; range?: string; unitGhatak?: string };
  centralJurisdiction: { authority?: string; zone?: string; commissionerate?: string; division?: string; range?: string };
  principalAddress: Record<string, string>;
  additionalAddresses: Record<string, string>[];
  loaLopFrom: string | null;
  loaLopTo: string | null;
}

export type LookupOutcome =
  | { kind: 'FOUND'; details: Partial<TaxpayerDetails>; missingFields: string[] }
  | { kind: 'NOT_FOUND'; message: string }
  /** No automatic source: the user verifies on the official portal and saves manually. */
  | { kind: 'MANUAL_ONLY'; message: string }
  | { kind: 'ERROR'; code: 'TIMEOUT' | 'RATE_LIMITED' | 'SOURCE_UNAVAILABLE' | 'INCOMPLETE_RESPONSE'; message: string };

export interface GstinProvider {
  /** Stored as the record's source_provider. */
  readonly code: string;
  readonly name: string;
  /** True only for a provider that fetches details without a person. */
  readonly automated: boolean;
  lookup(gstin: string, signal: AbortSignal): Promise<LookupOutcome>;
}

export const OFFICIAL_PORTAL_URL = 'https://services.gst.gov.in/services/searchtp/';

/** The official portal, read by a person (no automatic fetch). */
export const officialPortalProvider: GstinProvider = {
  code: 'OFFICIAL_PORTAL',
  name: 'Official GST portal (checked by a person)',
  automated: false,
  async lookup() {
    return {
      kind: 'MANUAL_ONLY',
      message: 'Automatic lookup is not set up. Open the official GST portal, type this GSTIN and the CAPTCHA there, then enter the details you see into "Save Record".',
    };
  },
};

const PROVIDERS: Record<string, GstinProvider> = { [officialPortalProvider.code]: officialPortalProvider };

/**
 * The configured provider (GST_API_PROVIDER in backend/.env; default OFFICIAL_PORTAL). A name
 * without a connector in this build falls back to the portal and says so, never to fake data.
 */
export function configuredProvider(): { provider: GstinProvider; note: string | null } {
  const wanted = (process.env.GST_API_PROVIDER ?? '').trim().toUpperCase() || officialPortalProvider.code;
  const provider = PROVIDERS[wanted];
  if (provider) return { provider, note: null };
  return {
    provider: officialPortalProvider,
    note: `GST_API_PROVIDER names "${wanted}", which this build has no connector for; the official portal is used instead.`,
  };
}

/** Runs one lookup with a time limit; never throws, never logs the provider's payload. */
export async function runLookup(provider: GstinProvider, gstin: string, timeoutMs = 15_000): Promise<LookupOutcome> {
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
    return { kind: 'ERROR', code: 'SOURCE_UNAVAILABLE', message: `${provider.name} could not be reached. Nothing was changed; check the official portal.` };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
