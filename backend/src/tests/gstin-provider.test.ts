/**
 * Automatic GSTIN lookup: the provider adapters (ClearTax, Sandbox), the GSTN record reader, and
 * the search -> review -> save -> reopen -> update -> export flow.
 *
 * FIXTURE TESTS. Every provider answer here is a sample response copied verbatim from the
 * providers' published API documentation (fixtures/gstin-provider-samples.json), served by a
 * local fake provider on 127.0.0.1. Nothing here calls ClearTax, Sandbox or the GST system, so
 * passing these tests is NOT evidence that a real provider call works: that is
 * gstin-live-provider.test.ts, which runs only with real credentials.
 *
 *   1. Reading the GSTN record: every returned field mapped, nothing invented for a field the
 *      source did not return, dates (DD/MM/YYYY, DD/Mon/YYYY), statuses, jurisdictions as
 *      returned, every place of business, a partial answer, an answer about another GSTIN.
 *   2. The adapters against the documented contracts: tokens issued once and reused, a revoked
 *      or expired token renewed once, no result, timeout, authentication failure, rate limit,
 *      source down, a malformed answer, a test environment marked as sample data.
 *   3. The routes: a live answer kept apart from the saved record; a save takes its source from
 *      the server's copy of the fetch; a repeat save updates the one row; values the provider did
 *      not return are kept; stale, foreign and test-environment fetches are refused; the export
 *      carries every stored field.
 *
 * The integration files share one database, so every GSTIN and user here is unique to the run.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import ExcelJS from 'exceljs';
import type { Express } from 'express';
process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

import { gstinCheckCharacter } from '../modules/gstin/gstin.js';
import { configuredProvider, runLookup, officialPortalProvider } from '../modules/gstin/provider.js';
import { readGstnPayload, readJurisdiction } from '../modules/gstin/providers/gstn-payload.js';
import { cleartaxProvider, clearCleartaxToken } from '../modules/gstin/providers/cleartax.js';
import { sandboxProvider, clearSandboxToken } from '../modules/gstin/providers/sandbox.js';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const SAMPLES = JSON.parse(fs.readFileSync(new URL('./fixtures/gstin-provider-samples.json', import.meta.url), 'utf8')) as {
  sandbox: Record<string, { http: number; body: Json }>;
  cleartax: Record<string, { http: number; body: Json }>;
};
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
/** A published Sandbox search answer, about `gstin` (the fake provider answers for what was asked). */
function sandboxAnswer(name: string, gstin?: string): Json {
  const body = clone(SAMPLES.sandbox[name]!.body);
  if (gstin && body.data?.data) body.data.data.gstin = gstin;
  return body;
}
const SEZ = () => clone(SAMPLES.sandbox['200 SEZ']!.body.data.data) as Json;
const CLEARTAX_PROFILE = () => clone(SAMPLES.cleartax['200 Get Taxpayer Profile']!.body) as Json;

// Run-unique, well-formed GSTINs (P-prefixed run tag, so they never meet the other GSTIN file's).
const RUN = (`P${Date.now().toString(36).toUpperCase().replace(/[^A-Z]/g, 'X')}`).slice(-5);
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
function makeGstin(state: string, n: number, type = 'C'): string {
  const pan = `${RUN.slice(0, 3)}${type}${LETTERS[n % 26]}${String(1000 + n).slice(-4)}${LETTERS[(n * 7) % 26]}`;
  const first14 = `${state}${pan}1Z`;
  return first14 + gstinCheckCharacter(first14);
}

/* ── The fake provider: the documented contracts of both providers, on 127.0.0.1 ───────────── */

interface Reply { status?: number; body?: unknown; raw?: string; delayMs?: number }
const fake = {
  port: 0,
  sandboxSecret: 'secret_live_fixture',
  clearSecret: 'clear-client-secret-fixture',
  clearEntity: 'entity-fixture',
  sandboxToken: '',
  clearToken: '',
  seq: 0,
  calls: { sandboxAuth: 0, sandboxSearch: 0, clearToken: 0, clearProfile: 0 },
  lastSearchHeaders: {} as http.IncomingHttpHeaders,
  /** Replies for a GSTIN, one per call (the last one repeats); default: the published sample. */
  replies: new Map<string, Reply[]>(),
  /** A reply for the next token request (Sandbox /authenticate or ClearTax authz/token). */
  tokenReply: null as Reply | null,
};
let server: http.Server;

function send(res: http.ServerResponse, r: Reply) {
  const go = () => {
    res.statusCode = r.status ?? 200;
    if (r.raw !== undefined) { res.setHeader('content-type', 'text/html'); res.end(r.raw); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(r.body ?? {}));
  };
  if (r.delayMs) setTimeout(go, r.delayMs); else go();
}
function nextReply(gstin: string): Reply | null {
  const list = fake.replies.get(gstin);
  if (!list?.length) return null;
  return list.length > 1 ? list.shift()! : list[0]!;
}

async function startFakeProvider() {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      // Sandbox: POST /authenticate
      if (req.method === 'POST' && url.pathname === '/authenticate') {
        fake.calls.sandboxAuth += 1;
        if (fake.tokenReply) { const r = fake.tokenReply; fake.tokenReply = null; return send(res, r); }
        if (req.headers['x-api-secret'] !== fake.sandboxSecret || !req.headers['x-api-key']) {
          return send(res, { status: 401, body: { code: 401, message: 'Unauthorized', timestamp: Date.now(), transaction_id: 'auth-fail' } });
        }
        fake.sandboxToken = `sbx-token-${++fake.seq}`;
        return send(res, { body: { code: 200, data: { access_token: fake.sandboxToken }, timestamp: Date.now(), transaction_id: `auth-${fake.seq}` } });
      }
      // Sandbox: POST /gst/compliance/public/gstin/search
      if (req.method === 'POST' && url.pathname === '/gst/compliance/public/gstin/search') {
        fake.calls.sandboxSearch += 1;
        fake.lastSearchHeaders = req.headers;
        if (req.headers.authorization !== fake.sandboxToken) return send(res, { status: 403, body: { code: 403, message: 'Forbidden' } });
        const gstin = String((JSON.parse(raw || '{}') as { gstin?: string }).gstin ?? '');
        const r = nextReply(gstin);
        if (r) return send(res, r);
        const body = sandboxAnswer('200 SEZ', gstin);
        body.transaction_id = `txn-${gstin}-${fake.calls.sandboxSearch}`;
        return send(res, { body });
      }
      // ClearTax: GET /clear/integration/v1/authz/token
      if (req.method === 'GET' && url.pathname === '/clear/integration/v1/authz/token') {
        fake.calls.clearToken += 1;
        if (fake.tokenReply) { const r = fake.tokenReply; fake.tokenReply = null; return send(res, r); }
        if (req.headers['x-clear-client-secret'] !== fake.clearSecret) {
          return send(res, { status: 401, body: { errors: [{ error_code: 'CLI-SEC-002', error_message: 'Invalid or inactive client secret.', error_source: 'CLEAR', error_id: null }] } });
        }
        fake.clearToken = `1.ct-${++fake.seq}`;
        return send(res, { body: { access_token: fake.clearToken, valid_till: new Date(Date.now() + 3600_000).toISOString() } });
      }
      // ClearTax: GET /clear/gst/api/v0.2/taxable_entities/{id}/gstin_verification?gstin=
      const m = /^\/clear\/gst\/api\/v0\.2\/taxable_entities\/([^/]+)\/gstin_verification$/.exec(url.pathname);
      if (req.method === 'GET' && m) {
        fake.calls.clearProfile += 1;
        if (req.headers['x-cleartax-auth-token'] !== fake.clearToken) return send(res, { status: 401, body: { message: 'Unauthorized' } });
        if (decodeURIComponent(m[1]!) !== fake.clearEntity) return send(res, { status: 403, body: { message: 'Forbidden' } });
        const gstin = url.searchParams.get('gstin') ?? '';
        const r = nextReply(gstin);
        if (r) return send(res, r);
        const body = CLEARTAX_PROFILE();
        body.gstin = gstin;
        return send(res, { body });
      }
      send(res, { status: 404, body: { message: 'no such route on the fake provider' } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.port = (server.address() as AddressInfo).port;
}

const PROVIDER_ENV = ['GST_API_PROVIDER', 'SANDBOX_BASE_URL', 'SANDBOX_API_KEY', 'SANDBOX_API_SECRET',
  'CLEARTAX_BASE_URL', 'CLEARTAX_TAXABLE_ENTITY_ID', 'CLEARTAX_CLIENT_SECRET', 'CLEARTAX_AUTH_TOKEN', 'GST_API_TIMEOUT_MS'];
function resetProviderEnv() {
  for (const k of PROVIDER_ENV) delete process.env[k];
  clearSandboxToken();
  clearCleartaxToken();
  fake.replies.clear();
  fake.tokenReply = null;
}
function useSandbox(key = 'key_live_fixture') {
  resetProviderEnv();
  Object.assign(process.env, {
    GST_API_PROVIDER: 'SANDBOX', SANDBOX_BASE_URL: `http://127.0.0.1:${fake.port}`, SANDBOX_API_KEY: key, SANDBOX_API_SECRET: fake.sandboxSecret,
  });
}
function useClearTax() {
  resetProviderEnv();
  Object.assign(process.env, {
    GST_API_PROVIDER: 'CLEARTAX', CLEARTAX_BASE_URL: `http://127.0.0.1:${fake.port}/clear`,
    CLEARTAX_TAXABLE_ENTITY_ID: fake.clearEntity, CLEARTAX_CLIENT_SECRET: fake.clearSecret,
  });
}

/* ── App and database (routes) ──────────────────────────────────────────────────────────────── */

let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

beforeAll(async () => {
  await startFakeProvider();
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  const { createApp } = await import('../app.js');
  ensureStorageDirs();
  await getDatabase();
  closeDb = closeDatabase;
  await runMigrations({ silent: true });
  await seedSystem();
  query = db.query as Q;
  app = createApp();
  const login = await request(app).post(api('/auth/login')).send({ employeeId: '10221', password: 'Admin@12345' });
  expect(login.status).toBe(200);
  adminToken = login.body.data.accessToken as string;
});

afterAll(async () => {
  resetProviderEnv();
  await new Promise((r) => server?.close(r));
  await closeDb?.();
});

/* ── 1. Reading the GSTN record (published samples) ─────────────────────────────────────────── */

describe('reading the GSTN Search Taxpayer record', () => {
  it('maps every field the SEZ sample returns, and names the ones it does not return', () => {
    const n = readGstnPayload('24AAACZ0629H1ZI', SEZ(), 'Sandbox GST API');
    expect(n.ok).toBe(true);
    if (!n.ok) return;
    expect(n.details).toMatchObject({
      legalName: 'ZYDUS INFRASTRUCTURE PRIVATE LIMITED',
      tradeName: 'ZYDUS INFRASTRUCTURE PVT LTD',
      registrationDate: '2017-07-01',
      constitutionOfBusiness: 'Private Limited Company',
      status: 'ACTIVE', statusText: 'Active',
      taxpayerType: 'SEZ Developer',
      cancellationDate: null, // returned empty: not cancelled
      natureOfBusiness: ['Service Provision', 'Recipient of Goods or Services', 'SEZ'],
      einvoiceStatus: 'YES',
      gstLastUpdated: '2021-12-10',
      additionalAddresses: [],
    });
    // Jurisdictions exactly as returned: no State/Division/Unit guessed from "Ghatak 5 (Ahmedabad)".
    expect(n.details.stateJurisdiction).toEqual({ text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005' });
    expect(n.details.centralJurisdiction).toEqual({ text: 'RANGE V', code: 'WT0405' });
    expect(n.details.principalAddress).toEqual({
      building: '1, Pharmaceutical Special Economic Zone', street: 'Sarkhej Bavla N H 8A', locality: 'Village Matoda',
      district: 'Ahmedabad', state: 'Gujarat', pincode: '382213', nature: 'Service Provision, Recipient of Goods or Services, SEZ',
    });
    // Not returned by the documented API, so not shown as known (no Yes/No, no list, no type).
    expect(n.missingFields).toEqual(expect.arrayContaining([
      'Whether Aadhaar Authenticated', 'Whether e-KYC Verified', 'Nature of Core Business Activity',
      'Dealing in Goods and Services', 'Additional Trade Names', 'Period of Validity (LoA/LoP)', 'Return Filing Frequency',
    ]));
    expect(n.missingFields).not.toContain('Legal Name of Business');
    expect(n.details).not.toHaveProperty('aadhaarAuthenticated');
    expect(n.details).not.toHaveProperty('goodsAndServices');
    expect(n.provided).toEqual(expect.arrayContaining(['cancellationDate', 'additionalAddresses', 'stateJurisdiction']));
  });

  it('reads a cancelled registration, its cancellation date and every additional place', () => {
    const cancelled = readGstnPayload('36AEOFS9999J1ZI', SAMPLES.sandbox['200 Cancelled GSTIN']!.body.data.data, 'S');
    expect(cancelled.ok && cancelled.details).toMatchObject({ status: 'CANCELLED', cancellationDate: '2023-06-26', registrationDate: '2021-11-18' });

    const many = SAMPLES.sandbox['200 Multiple additional addresses of business']!.body.data.data as Json;
    const n = readGstnPayload(many.gstin, many, 'S');
    expect(n.ok).toBe(true);
    if (!n.ok) return;
    expect(n.details.additionalAddresses).toHaveLength(many.adadr.length);
    expect(many.adadr.length).toBeGreaterThan(10);
    n.details.additionalAddresses!.forEach((a, i) => {
      expect(a.pincode ?? '').toBe(/^[1-9][0-9]{5}$/.test(String(many.adadr[i].addr.pncd)) ? String(many.adadr[i].addr.pncd) : '');
      expect(a.nature).toBe([many.adadr[i].ntr].flat().join(', '));
    });
  });

  it('reads the nature of a place given as a list, and a Provisional status', () => {
    const p = SAMPLES.sandbox['200 Success 2']!.body.data.data as Json;
    const n = readGstnPayload(p.gstin, p, 'S');
    expect(n.ok && n.details.status).toBe('PROVISIONAL');
    expect(n.ok && n.details.principalAddress?.nature).toBe('Wholesale Business');
    expect(n.ok && n.details.principalAddress).toMatchObject({ latitude: '74.2179', longitude: '27.0238' });
  });

  it('refuses an answer about another GSTIN (the published "Success 2" sample was asked for 29AFSPB9500E1ZY)', () => {
    const asked = SAMPLES.sandbox['200 Success 2']!;
    expect(asked.body.data.data.gstin).toBe('05ABNTY3290P8ZB');
    const n = readGstnPayload('29AFSPB9500E1ZY', asked.body.data.data, 'Sandbox GST API');
    expect(n).toEqual({ ok: false, code: 'MISMATCHED_RESPONSE', message: expect.stringMatching(/about 05ABNTY3290P8ZB, not 29AFSPB9500E1ZY/) });
  });

  it('reads ClearTax\'s profile: comma-separated nature, filing frequency, a DD/Mon/YYYY date, district', () => {
    const p = CLEARTAX_PROFILE();
    const n = readGstnPayload('29AAFCD5862R1ZR', p, 'ClearTax GST API');
    expect(n.ok).toBe(true);
    if (!n.ok) return;
    expect(n.details).toMatchObject({
      legalName: 'DEFMACRO SOFTWARE PRIVATE LIMITED', filingFrequency: 'MONTHLY', gstLastUpdated: '2020-09-21',
      stateJurisdiction: { text: 'LVO 015 A - BENGALURU', code: 'KA004' }, centralJurisdiction: { text: 'RANGE-ASD7', code: 'YV0701' },
    });
    expect(n.details.principalAddress).toMatchObject({ district: 'Bengaluru (Bangalore) Urban', floor: 'First Floor', pincode: '560068' });
    expect(n.details.additionalAddresses).toHaveLength(2);
    expect(n.details.additionalAddresses![0]!.nature).toBe('Office / Sale Office');
    expect(n.details).not.toHaveProperty('einvoiceStatus');
  });

  it('splits a labelled jurisdiction into its parts and keeps the text, ignoring labels it does not know', () => {
    const central = readJurisdiction('State - CBIC,Zone - PUNE,Commissionerate - PUNE-I,Division - DIVISION IV,Range - RANGE-I (Jurisdictional Office)', 'YV0701',
      { state: 'authority', zone: 'zone', commissionerate: 'commissionerate', division: 'division', range: 'range' });
    expect(central).toMatchObject({ authority: 'CBIC', zone: 'PUNE', commissionerate: 'PUNE-I', division: 'DIVISION IV', range: 'RANGE-I (Jurisdictional Office)', code: 'YV0701' });
    const state = readJurisdiction('State - Karnataka,Division - DGSTO-4, Bengaluru,LOCAL GST Office - LGSTO 015 - Bengaluru', '',
      { state: 'state', division: 'division', range: 'range', unit: 'unitGhatak' });
    expect(state).toEqual({ text: 'State - Karnataka,Division - DGSTO-4, Bengaluru,LOCAL GST Office - LGSTO 015 - Bengaluru', state: 'Karnataka', division: 'DGSTO-4, Bengaluru' });
  });

  it('handles a partial answer, an empty one, and values it cannot read without inventing any', () => {
    const g = '27AAPFU0939F1ZV';
    const partial = readGstnPayload(g, { gstin: g, lgnm: 'ONLY A NAME LTD' }, 'S');
    expect(partial.ok && partial.details).toEqual({ legalName: 'ONLY A NAME LTD' });
    expect(partial.ok && partial.missingFields).toEqual(expect.arrayContaining(['GSTIN/UIN Status', 'Principal Place of Business', 'Effective Date of Registration']));

    expect(readGstnPayload(g, { gstin: g }, 'S')).toMatchObject({ ok: false, code: 'INCOMPLETE_RESPONSE' });
    expect(readGstnPayload(g, { lgnm: 'NO GSTIN' }, 'S')).toMatchObject({ ok: false, code: 'INCOMPLETE_RESPONSE' });
    expect(readGstnPayload(g, 'not an object', 'S')).toMatchObject({ ok: false, code: 'INCOMPLETE_RESPONSE' });

    const odd = readGstnPayload(g, {
      gstin: g, lgnm: 'ODD LTD', sts: 'Under Review', rgdt: '31/02/2020', einvoiceStatus: 'NA',
      pradr: { addr: { st: 'Main Road', pncd: '1234' }, ntr: '' },
    }, 'S');
    expect(odd.ok).toBe(true);
    if (!odd.ok) return;
    expect(odd.details).toEqual({ legalName: 'ODD LTD', statusText: 'Under Review', principalAddress: { street: 'Main Road' } });
    expect(odd.notes.join(' ')).toMatch(/status "Under Review" is not one of the register's statuses/);
    expect(odd.notes.join(' ')).toMatch(/"31\/02\/2020" is not a date/);
    expect(odd.notes.join(' ')).toMatch(/PIN code "1234" is not 6 digits/);
    expect(odd.missingFields).toContain('e-Invoice Enabled'); // "NA" is not read as No
  });
});

/* ── 2. The adapters against the documented contracts ───────────────────────────────────────── */

describe('Sandbox GST API adapter (fake provider, published samples)', () => {
  const g = makeGstin('24', 1);
  beforeEach(() => useSandbox());

  it('searches with a token issued once, sends no cache header, and maps the answer', async () => {
    const before = { ...fake.calls };
    const first = await runLookup(sandboxProvider, g);
    expect(first.kind).toBe('FOUND');
    if (first.kind !== 'FOUND') return;
    expect(first.details.legalName).toBe('ZYDUS INFRASTRUCTURE PRIVATE LIMITED');
    expect(first.reference).toMatch(/^txn-/);
    expect(first.testData).toBe(false);
    expect(first.fetchedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(fake.lastSearchHeaders['x-accept-cache']).toBeUndefined(); // every search reaches the source
    expect(fake.lastSearchHeaders['x-api-key']).toBe('key_live_fixture');
    await runLookup(sandboxProvider, makeGstin('24', 2));
    expect(fake.calls.sandboxAuth - before.sandboxAuth).toBe(1);
    expect(fake.calls.sandboxSearch - before.sandboxSearch).toBe(2);
  });

  it('shares one provider request between identical lookups in flight', async () => {
    fake.replies.set(g, [{ body: sandboxAnswer('200 SEZ', g), delayMs: 300 }]);
    const before = fake.calls.sandboxSearch;
    const [a, b, c] = await Promise.all([runLookup(sandboxProvider, g), runLookup(sandboxProvider, g), runLookup(sandboxProvider, g)]);
    expect(fake.calls.sandboxSearch - before).toBe(1);
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it('no record: NOT_FOUND with the source\'s words', async () => {
    fake.replies.set(g, [{ body: sandboxAnswer('FO8000 No records found') }]);
    const out = await runLookup(sandboxProvider, g);
    expect(out).toMatchObject({ kind: 'NOT_FOUND', message: expect.stringMatching(/no taxpayer registered as .* No records found/) });
  });

  it('a provider that does not answer in time: TIMEOUT', async () => {
    fake.replies.set(g, [{ body: sandboxAnswer('200 SEZ', g), delayMs: 2500 }]);
    const out = await runLookup(sandboxProvider, g, 1000);
    expect(out).toMatchObject({ kind: 'ERROR', code: 'TIMEOUT' });
  });

  it('authentication failure: a wrong secret, and a 401 on the search', async () => {
    process.env.SANDBOX_API_SECRET = 'wrong-secret';
    clearSandboxToken();
    expect(await runLookup(sandboxProvider, g)).toMatchObject({ kind: 'ERROR', code: 'AUTH_FAILED', message: expect.stringMatching(/refused the API key or secret/) });
    useSandbox();
    fake.replies.set(g, [{ status: 401, body: { code: 401, message: 'Unauthorized' } }]);
    expect(await runLookup(sandboxProvider, g)).toMatchObject({ kind: 'ERROR', code: 'AUTH_FAILED' });
  });

  it('an expired token (403) is renewed once; a lasting 403 names credits and quota', async () => {
    await runLookup(sandboxProvider, makeGstin('24', 3)); // a token is cached
    fake.sandboxToken = 'revoked-by-provider';             // ...and the provider stops accepting it
    const before = fake.calls.sandboxAuth;
    expect((await runLookup(sandboxProvider, g)).kind).toBe('FOUND');
    expect(fake.calls.sandboxAuth - before).toBe(1);
    fake.replies.set(g, [{ status: 403, body: { code: 403, message: 'Insufficient credits' } }]);
    expect(await runLookup(sandboxProvider, g)).toMatchObject({ kind: 'ERROR', code: 'AUTH_FAILED', message: expect.stringMatching(/Insufficient credits.*wallet credits/) });
  });

  it('rate limit, source down, gateway timeout, invalid GSTIN, a malformed and a mismatched answer', async () => {
    const cases: [Reply, string][] = [
      [{ status: 429, body: { code: 429, message: 'Too Many Requests' } }, 'RATE_LIMITED'],
      [{ status: 503, body: { code: 503, message: 'Service Unavailable' } }, 'SOURCE_UNAVAILABLE'],
      [{ status: 504, body: { code: 504, message: 'Gateway Timeout' } }, 'TIMEOUT'],
      [{ status: 422, body: SAMPLES.sandbox['Invalid GSTIN pattern']!.body }, 'INVALID_REQUEST'],
      [{ raw: '<html>maintenance</html>' }, 'INCOMPLETE_RESPONSE'],
      [{ body: sandboxAnswer('200 SEZ', '24AAACZ0629H1ZI') }, 'MISMATCHED_RESPONSE'],
    ];
    for (const [reply, code] of cases) {
      fake.replies.set(g, [reply]);
      expect(await runLookup(sandboxProvider, g), code).toMatchObject({ kind: 'ERROR', code });
    }
  });

  it('a test key is marked as sample data', async () => {
    useSandbox('key_test_fixture');
    const out = await runLookup(sandboxProvider, g);
    expect(out.kind === 'FOUND' && out.testData).toBe(true);
  });
});

describe('ClearTax GST API adapter (fake provider, published samples)', () => {
  const g = makeGstin('29', 4);
  beforeEach(() => useClearTax());

  it('gets the profile with an access token issued once from the client secret', async () => {
    const before = { ...fake.calls };
    const out = await runLookup(cleartaxProvider, g);
    expect(out.kind).toBe('FOUND');
    expect(out.kind === 'FOUND' && out.details).toMatchObject({ legalName: 'DEFMACRO SOFTWARE PRIVATE LIMITED', filingFrequency: 'MONTHLY' });
    await runLookup(cleartaxProvider, makeGstin('29', 5));
    expect(fake.calls.clearToken - before.clearToken).toBe(1);
    expect(fake.calls.clearProfile - before.clearProfile).toBe(2);
  });

  it('a token revoked by a newer one: one new token, one retry', async () => {
    await runLookup(cleartaxProvider, g);
    fake.clearToken = 'revoked';
    const before = fake.calls.clearToken;
    expect((await runLookup(cleartaxProvider, g)).kind).toBe('FOUND');
    expect(fake.calls.clearToken - before).toBe(1);
  });

  it('a wrong client secret, the daily token limit, a wrong entity id, an invalid GSTIN', async () => {
    process.env.CLEARTAX_CLIENT_SECRET = 'wrong';
    expect(await runLookup(cleartaxProvider, g)).toMatchObject({ kind: 'ERROR', code: 'AUTH_FAILED', message: expect.stringMatching(/Invalid or inactive client secret/) });
    useClearTax();
    fake.tokenReply = { status: 429, body: { errors: [{ error_code: 'RATE', error_message: 'Too many requests' }] } };
    expect(await runLookup(cleartaxProvider, g)).toMatchObject({ kind: 'ERROR', code: 'RATE_LIMITED', message: expect.stringMatching(/288 a day/) });
    useClearTax();
    process.env.CLEARTAX_TAXABLE_ENTITY_ID = 'someone-else';
    expect(await runLookup(cleartaxProvider, g)).toMatchObject({ kind: 'ERROR', code: 'AUTH_FAILED', message: expect.stringMatching(/taxable entity id/) });
    useClearTax();
    fake.replies.set(g, [{ status: 400, body: SAMPLES.cleartax['400 Invalid GSTIN format']!.body }]);
    expect(await runLookup(cleartaxProvider, g)).toMatchObject({ kind: 'ERROR', code: 'INVALID_REQUEST', message: expect.stringMatching(/Invalid GSTIN format/) });
  });

  it('a never-expiring token (CLEARTAX_AUTH_TOKEN) is used as it is', async () => {
    delete process.env.CLEARTAX_CLIENT_SECRET;
    process.env.CLEARTAX_AUTH_TOKEN = fake.clearToken || 'static';
    fake.clearToken = process.env.CLEARTAX_AUTH_TOKEN;
    const before = fake.calls.clearToken;
    expect((await runLookup(cleartaxProvider, g)).kind).toBe('FOUND');
    expect(fake.calls.clearToken).toBe(before);
  });
});

describe('choosing the provider', () => {
  afterAll(() => resetProviderEnv());

  it('without settings, or with some missing, falls back to the portal and names the setting, never its value', () => {
    resetProviderEnv();
    expect(configuredProvider()).toEqual({ provider: officialPortalProvider, note: expect.stringMatching(/No GSTIN data provider account is connected/) });
    process.env.GST_API_PROVIDER = 'OFFICIAL_PORTAL'; // the manual way, chosen on purpose
    expect(configuredProvider()).toEqual({ provider: officialPortalProvider, note: null });
    process.env.GST_API_PROVIDER = 'cleartax';
    process.env.CLEARTAX_CLIENT_SECRET = 'super-secret-value';
    const c = configuredProvider();
    expect(c.provider).toBe(officialPortalProvider);
    expect(c.note).toMatch(/CLEARTAX_TAXABLE_ENTITY_ID is not set/);
    expect(c.note).not.toContain('super-secret-value');
    useSandbox();
    expect(configuredProvider().provider).toBe(sandboxProvider);
  });
});

/* ── 3. The routes: search, review, save, reopen, update, export ─────────────────────────────── */

describe('GET /gstin/lookup with a configured provider', () => {
  beforeEach(() => useSandbox());

  it('returns the live answer (details, fetch time, id) apart from the saved record, and writes nothing', async () => {
    const g = makeGstin('24', 6);
    const res = await request(app).get(api(`/gstin/lookup/${g}`)).set(auth(adminToken));
    expect(res.status).toBe(200);
    const v = res.body.data.verification;
    expect(v).toMatchObject({ provider: 'SANDBOX', automated: true, note: null });
    expect(v.outcome).toMatchObject({ kind: 'FOUND', testData: false, details: { legalName: 'ZYDUS INFRASTRUCTURE PRIVATE LIMITED', status: 'ACTIVE' } });
    expect(v.outcome.lookupId).toMatch(/^[0-9a-f-]{36}$/);
    expect(v.outcome).not.toHaveProperty('raw');
    expect(res.body.data.savedRecord).toBeNull();
    expect(res.body.data.sourceConfig.automatedLookupAvailable).toBe(true);
    expect(await query(`SELECT 1 FROM gstin_lookup_records WHERE gstin = $1`, [g])).toHaveLength(0);
  });

  it('a provider failure is an outcome, with the official portal as the fallback', async () => {
    const g = makeGstin('24', 7);
    fake.replies.set(g, [{ status: 503, body: { code: 503, message: 'Service Unavailable' } }]);
    const res = await request(app).get(api(`/gstin/lookup/${g}`)).set(auth(adminToken));
    expect(res.status).toBe(200);
    expect(res.body.data.verification.outcome).toMatchObject({ kind: 'ERROR', code: 'SOURCE_UNAVAILABLE' });
    expect(res.body.data.officialPortal.searchUrl).toBe('https://services.gst.gov.in/services/searchtp/');
  });
});

describe('saving fetched details', () => {
  beforeEach(() => useSandbox());

  /** Search, then send back what the screen shows (the fetched details) with the fetch's id. */
  async function fetchAndSave(g: string, overrides: Json = {}) {
    const look = await request(app).get(api(`/gstin/lookup/${g}`)).set(auth(adminToken));
    const o = look.body.data.verification.outcome;
    expect(o.kind).toBe('FOUND');
    const d = o.details;
    const body = {
      gstin: g, lookupId: o.lookupId, legalName: d.legalName, tradeName: d.tradeName, status: d.status,
      registrationDate: d.registrationDate, constitutionOfBusiness: d.constitutionOfBusiness, taxpayerType: d.taxpayerType,
      cancellationDate: d.cancellationDate, natureOfBusiness: d.natureOfBusiness, stateJurisdiction: d.stateJurisdiction,
      centralJurisdiction: d.centralJurisdiction, principalAddress: d.principalAddress, additionalAddresses: d.additionalAddresses,
      einvoiceStatus: d.einvoiceStatus, gstLastUpdated: d.gstLastUpdated, ...overrides,
    };
    return { lookup: o, res: await request(app).post(api('/gstin/records')).set(auth(adminToken)).send(body) };
  }

  it('saves the fetched details with their source, fetch time, request id and the source\'s record', async () => {
    const g = makeGstin('24', 8);
    const { lookup, res } = await fetchAndSave(g);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      outcome: 'CREATED', sourceProvider: 'SANDBOX', legalName: 'ZYDUS INFRASTRUCTURE PRIVATE LIMITED', taxpayerType: 'SEZ Developer',
      einvoiceStatus: 'YES', gstLastUpdated: '2021-12-10', stateJurisdiction: { text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005' },
      aadhaarAuthenticated: 'NOT_AVAILABLE', coreBusinessActivity: '', goodsAndServices: [],
      lookupTimestamp: lookup.fetchedAt, sourceReference: lookup.reference,
    });
    const [row] = await query<Json>(`SELECT raw_response->>'lgnm' AS lgnm, raw_response->>'gstin' AS gstin, source_provider, source_reference FROM gstin_lookup_records WHERE gstin = $1`, [g]);
    expect(row).toEqual({ lgnm: 'ZYDUS INFRASTRUCTURE PRIVATE LIMITED', gstin: g, source_provider: 'SANDBOX', source_reference: lookup.reference });
    const [a] = await query<{ message: string }>(`SELECT message FROM audit_logs WHERE entity = 'gstin_record' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [String(res.body.data.id)]);
    expect(a!.message).toMatch(/fetched from Sandbox GST API at .* \(request txn-/);

    // Reopened after a page refresh: the same record, read back through the API.
    const again = await request(app).get(api(`/gstin/records/${res.body.data.id}`)).set(auth(adminToken));
    expect(again.body.data).toMatchObject({ sourceProvider: 'SANDBOX', principalAddress: { pincode: '382213', nature: expect.stringContaining('SEZ') } });
  });

  it('a repeat save updates the one row and keeps what the provider did not return; returned blanks clear', async () => {
    const g = makeGstin('24', 9);
    // First a manual record with fields no provider returns, and a cancellation date.
    const manual = await request(app).post(api('/gstin/records')).set(auth(adminToken)).send({
      gstin: g, legalName: 'OLD NAME', status: 'CANCELLED', cancellationDate: '2024-01-31', coreBusinessActivity: 'Service Provider and Others',
      goodsAndServices: ['9983 - Other professional, technical and business services', { hsn: '8536', description: 'Electrical switches' }],
      additionalTradeNames: ['OLD TRADE'], aadhaarAuthenticated: 'YES', principalAddress: { fullAddress: 'Typed address, Ahmedabad' },
    });
    expect(manual.status).toBe(201);
    const { res } = await fetchAndSave(g);
    expect(res.status).toBe(200);
    expect(res.body.data.outcome).toBe('UPDATED');
    expect(res.body.data).toMatchObject({
      legalName: 'ZYDUS INFRASTRUCTURE PRIVATE LIMITED', status: 'ACTIVE',
      cancellationDate: null,                                   // returned empty: cleared
      coreBusinessActivity: 'Service Provider and Others',      // not returned: kept
      additionalTradeNames: ['OLD TRADE'], aadhaarAuthenticated: 'YES',
      goodsAndServices: [
        { hsn: '9983', description: 'Other professional, technical and business services' },
        { hsn: '8536', description: 'Electrical switches' },
      ],
      sourceProvider: 'SANDBOX',
    });
    expect(res.body.data.principalAddress.fullAddress).toBeUndefined(); // the returned address replaced the typed one
    const again = await fetchAndSave(g);
    expect(again.res.status).toBe(200);
    expect(again.res.body.data.outcome).toBe('UNCHANGED');
    expect(await query(`SELECT 1 FROM gstin_lookup_records WHERE gstin = $1`, [g])).toHaveLength(1);
  });

  it('records a field edited after the fetch', async () => {
    const g = makeGstin('24', 10);
    const { res } = await fetchAndSave(g, { tradeName: 'EDITED TRADE NAME' });
    expect(res.status).toBe(201);
    const [a] = await query<{ message: string }>(`SELECT message FROM audit_logs WHERE entity = 'gstin_record' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [String(res.body.data.id)]);
    expect(a!.message).toMatch(/edited before saving: tradeName/);
  });

  it('refuses a fetch of another GSTIN, an unknown or expired fetch, and test-environment sample data', async () => {
    const g = makeGstin('24', 11);
    const other = makeGstin('24', 12);
    const look = await request(app).get(api(`/gstin/lookup/${other}`)).set(auth(adminToken));
    const foreign = await request(app).post(api('/gstin/records')).set(auth(adminToken))
      .send({ gstin: g, legalName: 'X', status: 'ACTIVE', lookupId: look.body.data.verification.outcome.lookupId });
    expect(foreign.status).toBe(422);
    expect(foreign.body.error.message).toMatch(/fetched details are for/);

    const unknown = await request(app).post(api('/gstin/records')).set(auth(adminToken))
      .send({ gstin: g, legalName: 'X', status: 'ACTIVE', lookupId: '00000000-0000-4000-8000-000000000000' });
    expect(unknown.status).toBe(409);
    expect(unknown.body.error.message).toMatch(/Search the GSTIN again/);

    useSandbox('key_test_fixture');
    const testLook = await request(app).get(api(`/gstin/lookup/${g}`)).set(auth(adminToken));
    expect(testLook.body.data.verification.outcome.testData).toBe(true);
    const testSave = await request(app).post(api('/gstin/records')).set(auth(adminToken))
      .send({ gstin: g, legalName: 'X', status: 'ACTIVE', lookupId: testLook.body.data.verification.outcome.lookupId });
    expect(testSave.status).toBe(422);
    expect(testSave.body.error.message).toMatch(/test environment/);
    expect(await query(`SELECT 1 FROM gstin_lookup_records WHERE gstin = $1`, [g])).toHaveLength(0);
  });
});

describe('export of fetched and entered fields', () => {
  it('carries every stored field, and the HSN/SAC rows and places on their own sheets', async () => {
    useSandbox();
    const g = makeGstin('24', 13);
    const look = await request(app).get(api(`/gstin/lookup/${g}`)).set(auth(adminToken));
    const d = look.body.data.verification.outcome.details;
    const saved = await request(app).post(api('/gstin/records')).set(auth(adminToken)).send({
      gstin: g, lookupId: look.body.data.verification.outcome.lookupId, legalName: d.legalName, status: d.status, tradeName: `${RUN} TRADE`,
      taxpayerType: d.taxpayerType, einvoiceStatus: d.einvoiceStatus, gstLastUpdated: d.gstLastUpdated,
      stateJurisdiction: d.stateJurisdiction, centralJurisdiction: d.centralJurisdiction, principalAddress: d.principalAddress,
      coreBusinessActivity: 'Service Provider and Others', goodsAndServices: ['9983 - Other professional services', { hsn: '8536', description: '=SUM(A1)' }],
      additionalAddresses: [{ street: 'Plot 2', pincode: '382213', nature: 'Warehouse / Depot' }],
    });
    expect(saved.status).toBe(201);

    const csv = await request(app).get(api(`/gstin/export?format=csv&search=${RUN}`)).set(auth(adminToken));
    expect(csv.status).toBe(200);
    const lines = csv.text.replace(/^﻿/, '').split('\r\n');
    const header = lines[0]!.split(',');
    for (const h of ['Nature of Core Business Activity', 'Goods and Services (HSN/SAC - Description)', 'e-Invoice Enabled',
      'Registration Last Updated (GST system)', 'State Jurisdiction (as returned)', 'State Jurisdiction Code',
      'Central Jurisdiction Code', 'Principal: Nature of Business at this Place', 'Source Request Id']) {
      expect(header).toContain(h);
    }
    const row = lines.find((l) => l.startsWith(g))!;
    expect(row).toContain('Ghatak 5 (Ahmedabad)');
    expect(row).toContain('Sandbox GST API (automatic)');
    expect(row).toContain('9983 - Other professional services; 8536 - =SUM(A1)');

    const xlsx = await request(app).get(api(`/gstin/export?format=xlsx&search=${RUN}`)).set(auth(adminToken))
      .buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (x: Buffer) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))); });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsx.body as Buffer);
    const goods = wb.getWorksheet('Goods and Services')!;
    const goodsRows: string[][] = [];
    goods.eachRow((r, n) => { if (n > 1) goodsRows.push([String(r.getCell(1).value), String(r.getCell(4).value), String(r.getCell(5).value)]); });
    // A description a spreadsheet would run as a formula is kept as text.
    expect(goodsRows.filter((r) => r[0] === g)).toEqual([[g, '9983', 'Other professional services'], [g, '8536', "'=SUM(A1)"]]);
    const places = wb.getWorksheet('Additional Business Places')!;
    const placeHeaders = (places.getRow(1).values as unknown[]).slice(1);
    let nature = '';
    places.eachRow((r, n) => { if (n > 1 && r.getCell(1).value === g) nature = String(r.getCell(placeHeaders.indexOf('Nature of Business at this Place') + 1).value); });
    expect(nature).toBe('Warehouse / Depot');
  });
});
