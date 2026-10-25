/**
 * LIVE provider verification: one real lookup through the configured provider (ClearTax or
 * Sandbox), the only test that is evidence the automatic lookup works for real.
 *
 * Skipped unless all of these are set (it never runs by accident, and never in CI):
 *   GSTIN_LIVE_TEST=1
 *   GSTIN_LIVE_TEST_GSTIN=<a real, registered GSTIN to look up>
 *   GST_API_PROVIDER=CLEARTAX|SANDBOX and that provider's settings (see providers/*.ts), as
 *   environment variables, or GST_PROVIDER_SETTINGS_FILE=<the file holding them, e.g. backend/.env>.
 *   Under test, a settings file is read only when it is named this way (provider-settings.ts).
 * It opens no database and saves nothing; the lookup itself may be billed by the provider. With
 * ClearTax, the token this test is issued revokes the one the running backend holds (the backend
 * is issued a new one on its next search).
 *   npx vitest run src/tests/gstin-live-provider.test.ts
 */
import { describe, it, expect } from 'vitest';
process.env.LOG_LEVEL = 'silent';
import { configuredProvider, runLookup } from '../modules/gstin/provider.js';
import { validateGstin } from '../modules/gstin/gstin.js';

const enabled = process.env.GSTIN_LIVE_TEST === '1';
const gstin = validateGstin(process.env.GSTIN_LIVE_TEST_GSTIN ?? '');

describe.skipIf(!enabled)('LIVE: the configured GSTIN provider', () => {
  it('fetches the real taxpayer record of GSTIN_LIVE_TEST_GSTIN', async () => {
    expect(gstin.valid, 'GSTIN_LIVE_TEST_GSTIN must be a well-formed GSTIN').toBe(true);
    if (!gstin.valid) return;
    const { provider, note } = configuredProvider();
    expect(provider.automated, note ?? 'GST_API_PROVIDER names no automated provider').toBe(true);
    const out = await runLookup(provider, gstin.gstin, 30_000);
    // The outcome is printed so the run is a record of what the provider actually returned.
    console.log(JSON.stringify({
      provider: provider.code, kind: out.kind,
      ...(out.kind === 'FOUND'
        ? { testData: out.testData, reference: out.reference, fetchedAt: out.fetchedAt, provided: out.provided, missingFields: out.missingFields, legalName: out.details.legalName, status: out.details.statusText }
        : { message: out.message, code: out.kind === 'ERROR' ? out.code : undefined }),
    }, null, 2));
    expect(out.kind).toBe('FOUND');
    if (out.kind !== 'FOUND') return;
    expect(out.testData, 'a test environment returns sample data, not a live record').toBe(false);
    expect(out.details.legalName).toBeTruthy();
    expect(out.details.statusText).toBeTruthy();
  });
});

describe.skipIf(enabled)('LIVE: the configured GSTIN provider', () => {
  it('LIVE PROVIDER NOT VERIFIED (set GSTIN_LIVE_TEST=1, GSTIN_LIVE_TEST_GSTIN and the provider settings to run it)', () => {
    expect(enabled).toBe(false);
  });
});
