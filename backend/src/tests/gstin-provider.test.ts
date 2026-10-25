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
 *   4. Connecting a provider: settings read when they change, the status, "Check connection".
 *   5-6. The findings of the two adversarial reviews, each pinned; the backup set last (a restore).
 *
 * The integration files share one database, so every GSTIN and user here is unique to the run.
 * Provider settings come from the environment only: GST_PROVIDER_SETTINGS_FILE points at a file
 * that does not exist, so no checkout's backend/.env (perhaps holding live keys) is ever read.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import ExcelJS from 'exceljs';
import type { Express } from 'express';
process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { gstinCheckCharacter } from '../modules/gstin/gstin.js';
import {
  configuredProvider, runLookup, officialPortalProvider, providerStatus, checkProviderConnection,
} from '../modules/gstin/provider.js';
import { providerSetting, providerSettingsFile } from '../modules/gstin/provider-settings.js';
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
// The test database persists between runs: four random letters in every PAN (26^4 runs) keep this
// run's GSTINs from meeting an earlier run's (or the other GSTIN test file's).
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const RUN = Array.from({ length: 5 }, () => LETTERS[crypto.randomInt(26)]).join('');
function makeGstin(state: string, n: number, type = 'C'): string {
  const pan = `${RUN.slice(0, 3)}${type}${RUN[3]}${String(1000 + n).slice(-4)}${LETTERS[(n * 7) % 26]}`;
  const first14 = `${state}${pan}1Z`;
  return first14 + gstinCheckCharacter(first14);
}

/* ── The fake provider: the documented contracts of both providers, on 127.0.0.1 ───────────── */

/** destroy: the connection is closed without an answer (a reset), after delayMs if given. */
interface Reply { status?: number; body?: unknown; raw?: string; delayMs?: number; destroy?: boolean }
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
    if (r.destroy) { res.socket?.destroy(); return; }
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
  'CLEARTAX_BASE_URL', 'CLEARTAX_TAXABLE_ENTITY_ID', 'CLEARTAX_CLIENT_SECRET', 'CLEARTAX_AUTH_TOKEN', 'GST_API_TIMEOUT_MS',
  'GST_PROVIDER_SETTINGS_FILE'];
/** A settings file that never exists: the settings come from the environment the tests set. */
const NO_SETTINGS_FILE = path.join(os.tmpdir(), `gstin-no-settings-${RUN}.env`);
function resetProviderEnv() {
  for (const k of PROVIDER_ENV) delete process.env[k];
  process.env.GST_PROVIDER_SETTINGS_FILE = NO_SETTINGS_FILE;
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
    expect(await runLookup(sandboxProvider, g)).toMatchObject({ kind: 'ERROR', code: 'AUTH_FAILED', message: expect.stringMatching(/Insufficient credits.*monthly quota or the free trial/) });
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

/* ── 4. Connecting a provider: settings read when they change, status, "Check connection" ────── */

describe('provider settings are read when they change (no restart needed)', () => {
  const file = path.join(os.tmpdir(), `gstin-provider-settings-${RUN}.env`);
  beforeEach(() => { resetProviderEnv(); fs.rmSync(file, { force: true }); });
  afterAll(() => { fs.rmSync(file, { force: true }); resetProviderEnv(); });

  it('uses the settings file when it exists (it wins over the environment), and the environment when it does not', () => {
    process.env.GST_PROVIDER_SETTINGS_FILE = file;
    process.env.GST_API_PROVIDER = 'CLEARTAX';
    expect(providerSettingsFile()).toBe(path.resolve(file));
    expect(providerSetting('GST_API_PROVIDER')).toBe('CLEARTAX'); // no file yet: the environment
    fs.writeFileSync(file, 'GST_API_PROVIDER=SANDBOX\nAUTH_SECRET=never-read-here\n');
    expect(providerSetting('GST_API_PROVIDER')).toBe('SANDBOX');
    fs.writeFileSync(file, '# provider removed\nAUTH_SECRET=never-read-here\n');
    expect(providerSetting('GST_API_PROVIDER')).toBe(''); // removed from the file: off at once, despite the environment
    expect(() => providerSetting('AUTH_SECRET')).toThrow(/not a GSTIN provider setting/);
  });

  it('a search turns from manual to fetched as soon as the keys are written to the file', async () => {
    process.env.GST_PROVIDER_SETTINGS_FILE = file;
    fs.writeFileSync(file, 'PORT=4001\n');
    const g = makeGstin('24', 14);
    const before = await request(app).get(api(`/gstin/lookup/${g}`)).set(auth(adminToken));
    expect(before.body.data.verification.outcome.kind).toBe('MANUAL_ONLY');
    fs.writeFileSync(file, [
      'PORT=4001', 'GST_API_PROVIDER=SANDBOX', `SANDBOX_BASE_URL=http://127.0.0.1:${fake.port}`,
      'SANDBOX_API_KEY=key_live_fixture', `SANDBOX_API_SECRET=${fake.sandboxSecret}`, '',
    ].join('\n'));
    const after = await request(app).get(api(`/gstin/lookup/${g}`)).set(auth(adminToken));
    expect(after.body.data.verification).toMatchObject({ provider: 'SANDBOX', automated: true, outcome: { kind: 'FOUND' } });
  });
});

describe('GET /gstin/provider and POST /gstin/provider/check', () => {
  let viewerToken = '';
  beforeAll(async () => {
    const perms = (await request(app).get(api('/roles/permissions')).set(auth(adminToken))).body.data
      .flatMap((grp: { permissions: { id: number; code: string }[] }) => grp.permissions);
    const role = await request(app).post(api('/roles')).set(auth(adminToken))
      .send({ code: `T_GSTP_VIEW_${RUN}`, name: `GSTIN provider viewer ${RUN}`, permissionIds: [perms.find((p: { code: string }) => p.code === 'supplier.view').id] });
    expect(role.status).toBe(201);
    const employeeId = `TGSTP${RUN}`.slice(0, 20);
    const user = await request(app).post(api('/users')).set(auth(adminToken)).send({
      employeeId, employeeName: `GSTIN provider viewer ${RUN}`, designation: 'test', password: 'Secur@Test2026', mustChangePassword: false, roleIds: [role.body.data.id],
    });
    expect(user.status).toBe(201);
    viewerToken = (await request(app).post(api('/auth/login')).send({ employeeId, password: 'Secur@Test2026' })).body.data.accessToken;
  });
  afterAll(() => resetProviderEnv());

  it('not connected: says so, names the missing setting, and tells only an administrator where the keys go', async () => {
    resetProviderEnv();
    const asAdmin = await request(app).get(api('/gstin/provider')).set(auth(adminToken));
    expect(asAdmin.status).toBe(200);
    expect(asAdmin.body.data).toMatchObject({ connected: false, provider: 'OFFICIAL_PORTAL', chosen: null, missing: ['GST_API_PROVIDER'], isAdmin: true, restartNeeded: false });
    expect(asAdmin.body.data.settingsFile).toMatch(/\.env$/);
    const asViewer = await request(app).get(api('/gstin/provider')).set(auth(viewerToken));
    expect(asViewer.body.data).toMatchObject({ connected: false, isAdmin: false, settingsFile: null });
    const check = await request(app).post(api('/gstin/provider/check')).set(auth(adminToken));
    expect(check.body.data).toMatchObject({ ok: false, code: 'NOT_CONFIGURED', missing: ['GST_API_PROVIDER'] });
  });

  it('chosen but incomplete: names exactly the missing keys, never a value', async () => {
    resetProviderEnv();
    Object.assign(process.env, { GST_API_PROVIDER: 'CLEARTAX', CLEARTAX_CLIENT_SECRET: 'super-secret-value' });
    const res = await request(app).get(api('/gstin/provider')).set(auth(adminToken));
    expect(res.body.data).toMatchObject({ connected: false, chosen: 'CLEARTAX', missing: ['CLEARTAX_TAXABLE_ENTITY_ID'] });
    expect(JSON.stringify(res.body)).not.toContain('super-secret-value');
  });

  it('connected: an administrator checks the credentials with the sign-in step only; a wrong secret is reported; a viewer may not check', async () => {
    useSandbox();
    const status = await request(app).get(api('/gstin/provider')).set(auth(adminToken));
    expect(status.body.data).toMatchObject({ connected: true, provider: 'SANDBOX', providerName: 'Sandbox GST API', environment: 'LIVE', missing: [] });
    const searchesBefore = fake.calls.sandboxSearch;
    const ok = await request(app).post(api('/gstin/provider/check')).set(auth(adminToken));
    expect(ok.body.data).toMatchObject({ ok: true, environment: 'LIVE', provider: 'SANDBOX' });
    expect(fake.calls.sandboxSearch).toBe(searchesBefore); // no lookup was spent
    expect(JSON.stringify(ok.body)).not.toContain(fake.sandboxSecret);

    process.env.SANDBOX_API_SECRET = 'wrong-secret';
    clearSandboxToken();
    const bad = await request(app).post(api('/gstin/provider/check')).set(auth(adminToken));
    expect(bad.body.data).toMatchObject({ ok: false, code: 'AUTH_FAILED' });

    const viewer = await request(app).post(api('/gstin/provider/check')).set(auth(viewerToken));
    expect(viewer.status).toBe(403);

    useSandbox('key_test_fixture');
    const test = await request(app).post(api('/gstin/provider/check')).set(auth(adminToken));
    expect(test.body.data).toMatchObject({ ok: true, environment: 'TEST', message: expect.stringMatching(/sample data only/) });
  });

  it('ClearTax: the check issues an access token; the taxable entity id is left to the first search, and says so', async () => {
    useClearTax();
    const ok = await request(app).post(api('/gstin/provider/check')).set(auth(adminToken));
    expect(ok.body.data).toMatchObject({ ok: true, environment: 'LIVE', provider: 'CLEARTAX', message: expect.stringMatching(/taxable entity id is checked by the first search/) });
  });
});

/* ── 5. Findings of the adversarial review (2026-10-25), each pinned ─────────────────────────── */

describe('review fixes: reading the record', () => {
  it('"NA" placeholders are not stated (never saved over a real value); an "NA" cancellation date means not cancelled', () => {
    const g = '27AAPFU0939F1ZV';
    const n = readGstnPayload(g, {
      gstin: g, lgnm: 'NA PLACEHOLDER LTD', ctb: 'NA', stj: 'NA', stjCd: 'NA', ctj: 'N/A', dty: '-', sts: 'Active', cxdt: 'NA', rgdt: 'NA',
    }, 'S');
    expect(n.ok).toBe(true);
    if (!n.ok) return;
    expect(n.details).toEqual({ legalName: 'NA PLACEHOLDER LTD', statusText: 'Active', status: 'ACTIVE', cancellationDate: null });
    expect(n.missingFields).toEqual(expect.arrayContaining(['Constitution of Business', 'State Jurisdiction', 'Central Jurisdiction', 'Taxpayer Type', 'Effective Date of Registration']));
    expect(n.notes.join(' ')).not.toMatch(/not a date/);
    // The published NRI sample: its NA constitution and jurisdiction are not taken as values.
    const nri = SAMPLES.sandbox['200 NRI GSTIN']!.body.data.data as Json;
    const r = readGstnPayload(nri.gstin, nri, 'S');
    expect(r.ok && r.details.constitutionOfBusiness).toBeFalsy();
    expect(r.ok && r.details.stateJurisdiction).toBeFalsy();
  });

  it("status phrases map to the register's status with the exact words kept; an unknown word is never guessed", () => {
    const g = '27AAPFU0939F1ZV';
    const cases: [string, string][] = [
      ['Cancelled suo-moto', 'CANCELLED'], ['Cancelled on application of Taxpayer', 'CANCELLED'], ['Canceled', 'CANCELLED'],
      ['Inactive', 'INACTIVE'], ['Suspended', 'SUSPENDED'],
    ];
    for (const [sts, expected] of cases) {
      const n = readGstnPayload(g, { gstin: g, lgnm: 'X', sts }, 'S');
      expect(n.ok && n.details).toMatchObject({ status: expected, statusText: sts });
    }
    const words = readGstnPayload(g, { gstin: g, lgnm: 'X', sts: 'Cancelled suo-moto' }, 'S');
    expect(words.ok && words.notes.join(' ')).toMatch(/"Cancelled suo-moto" is recorded as Cancelled/);
    const unknown = readGstnPayload(g, { gstin: g, lgnm: 'X', sts: 'Under Review' }, 'S');
    expect(unknown.ok && unknown.details.status).toBeUndefined();
  });
});

describe('review fixes: provider answers', () => {
  it('Sandbox: a 404 is a settings problem, never "not registered"; FO8000 stays NOT_FOUND and carries the request id', async () => {
    useSandbox();
    const g = makeGstin('24', 20);
    fake.replies.set(g, [{ status: 404, body: { code: 404, message: 'Not Found', transaction_id: 'txn-404' } }]);
    expect(await runLookup(sandboxProvider, g)).toMatchObject({ kind: 'ERROR', code: 'PROVIDER_MISCONFIGURED', message: expect.stringMatching(/does not mean .* is unregistered.*SANDBOX_BASE_URL.*txn-404/) });
    const nf = makeGstin('24', 21);
    fake.replies.set(nf, [{ body: sandboxAnswer('FO8000 No records found') }]);
    expect(await runLookup(sandboxProvider, nf)).toMatchObject({ kind: 'NOT_FOUND', message: expect.stringMatching(/Sandbox request id: 4ebb94a3/) });
  });

  it("ClearTax: a 404 names the entity id; an error sent with HTTP 200 keeps ClearTax's words; a keyed errors object is read", async () => {
    useClearTax();
    const g = makeGstin('29', 22);
    fake.replies.set(g, [{ status: 404, body: { message: 'Not Found' } }]);
    expect(await runLookup(cleartaxProvider, g)).toMatchObject({ kind: 'ERROR', code: 'PROVIDER_MISCONFIGURED', message: expect.stringMatching(/CLEARTAX_TAXABLE_ENTITY_ID/) });
    fake.replies.set(g, [{ status: 200, body: { errorResponse: { errors: [{ message: 'GSTIN could not be verified right now', error_id: 'E-77' }] } } }]);
    expect(await runLookup(cleartaxProvider, g)).toMatchObject({ kind: 'ERROR', code: 'INVALID_REQUEST', message: expect.stringMatching(/GSTIN could not be verified right now/) });
    fake.replies.set(g, [{ status: 400, body: { errors: { err_1: { code: '400', message: 'Invalid GSTIN for this entity' } } } }]);
    expect(await runLookup(cleartaxProvider, g)).toMatchObject({ kind: 'ERROR', code: 'INVALID_REQUEST', message: expect.stringMatching(/Invalid GSTIN for this entity/) });
  });

  it('ClearTax tokens: a 403 never re-issues; a never-expiring token is not re-issued on a timer; forced re-issues are throttled', async () => {
    useClearTax();
    const g = makeGstin('29', 23);
    await runLookup(cleartaxProvider, g); // a token is held
    const before = fake.calls.clearToken;
    fake.replies.set(g, [{ status: 403, body: { message: 'Forbidden' } }]);
    expect(await runLookup(cleartaxProvider, g)).toMatchObject({ kind: 'ERROR', code: 'AUTH_FAILED' });
    expect(fake.calls.clearToken).toBe(before); // no token spent on a 403
    fake.replies.delete(g);

    // valid_till null ("Never expires"): one token, reused.
    useClearTax();
    fake.clearToken = 'never-expiring-token';
    fake.tokenReply = { body: { access_token: 'never-expiring-token', valid_till: null } };
    const t0 = fake.calls.clearToken;
    await runLookup(cleartaxProvider, makeGstin('29', 24));
    await runLookup(cleartaxProvider, makeGstin('29', 25));
    expect(fake.calls.clearToken - t0).toBe(1);

    // A revoked token: one forced re-issue; a second refusal within ten minutes is reported, not re-issued.
    fake.clearToken = 'revoked-elsewhere';
    const t1 = fake.calls.clearToken;
    expect((await runLookup(cleartaxProvider, makeGstin('29', 26))).kind).toBe('FOUND');
    expect(fake.calls.clearToken - t1).toBe(1);
    fake.clearToken = 'revoked-again';
    expect(await runLookup(cleartaxProvider, makeGstin('29', 27))).toMatchObject({ kind: 'ERROR', code: 'AUTH_FAILED' });
    expect(fake.calls.clearToken - t1).toBe(1);
  });

  it("a slow token request is not cancelled by another search's time limit", async () => {
    useSandbox();
    fake.sandboxToken = 'slow-token';
    fake.tokenReply = { delayMs: 1500, body: { code: 200, data: { access_token: 'slow-token' } } };
    const a = runLookup(sandboxProvider, makeGstin('24', 28), 1000);
    await new Promise((r) => setTimeout(r, 300));
    const b = runLookup(sandboxProvider, makeGstin('24', 29), 6000);
    expect(await a).toMatchObject({ kind: 'ERROR', code: 'TIMEOUT' });
    expect((await b).kind).toBe('FOUND');
  });

  it('a setting with a line break is named as unusable and never reaches a request (or a log)', async () => {
    useSandbox();
    process.env.SANDBOX_API_SECRET = 'first-part\nsecond-part';
    expect(configuredProvider().note).toMatch(/SANDBOX_API_SECRET \(contains a character that cannot be sent: a line break/);
    const { providerRequest } = await import('../modules/gstin/providers/http.js');
    let message = '';
    try {
      await providerRequest('http://127.0.0.1:9/never', { method: 'GET', headers: { 'x-api-secret': 'a\nb' } }, AbortSignal.timeout(1000));
    } catch (e) { message = (e as Error).message; }
    expect(message).toMatch(/x-api-secret header value contains a character that cannot be sent/);
    expect(message).not.toContain('a\nb');
  });

  it('a database "value too long" is a 422 with a plain message, not a server error', async () => {
    const { translateDatabaseError } = await import('../core/errors.js');
    const e = translateDatabaseError({ code: '22001', message: 'value too long for type character varying(50)' });
    expect(e).toMatchObject({ status: 422, code: 'VALIDATION_ERROR', message: expect.stringMatching(/longer than the register can hold/) });
  });
});

describe('review fixes: saving', () => {
  beforeEach(() => useSandbox());

  async function lookupOf(g: string) {
    const res = await request(app).get(api(`/gstin/lookup/${g}`)).set(auth(adminToken));
    return res.body.data.verification.outcome;
  }
  async function lastAudit(id: number): Promise<string> {
    const [a] = await query<{ message: string }>(`SELECT message FROM audit_logs WHERE entity = 'gstin_record' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [String(id)]);
    return a!.message;
  }

  it('the 86-character NRI taxpayer type is saved, read back and exported whole', async () => {
    const nriGstin = SAMPLES.sandbox['200 NRI GSTIN']!.body.data.data.gstin as string;
    const nriType = SAMPLES.sandbox['200 NRI GSTIN']!.body.data.data.dty as string;
    expect(nriType.length).toBeGreaterThan(80);
    fake.replies.set(nriGstin, [{ body: sandboxAnswer('200 NRI GSTIN') }]);
    const o = await lookupOf(nriGstin);
    expect(o.kind).toBe('FOUND');
    const save = await request(app).post(api('/gstin/records')).set(auth(adminToken))
      .send({ gstin: nriGstin, lookupId: o.lookupId, legalName: o.details.legalName, status: o.details.status, taxpayerType: o.details.taxpayerType });
    expect([200, 201]).toContain(save.status);
    const again = await request(app).get(api(`/gstin/records/${save.body.data.id}`)).set(auth(adminToken));
    expect(again.body.data.taxpayerType).toBe(nriType);
    const csv = await request(app).get(api(`/gstin/export?format=csv&search=${nriGstin}`)).set(auth(adminToken));
    expect(csv.text).toContain(nriType);
  });

  it("an unknown status word: the user's choice is saved and the audit says the user chose it", async () => {
    const g = makeGstin('24', 30);
    const body = sandboxAnswer('200 SEZ', g);
    body.data.data.sts = 'Under Review';
    fake.replies.set(g, [{ body }]);
    const o = await lookupOf(g);
    expect(o.details.status).toBeUndefined();
    const save = await request(app).post(api('/gstin/records')).set(auth(adminToken))
      .send({ gstin: g, lookupId: o.lookupId, legalName: o.details.legalName, status: 'SUSPENDED' });
    expect(save.status).toBe(201);
    expect(await lastAudit(save.body.data.id)).toMatch(/status chosen by the user: SUSPENDED \(the source said "Under Review"\)/);
  });

  it('an "NA" cancellation date clears a saved one when the GSTIN is active again', async () => {
    const g = makeGstin('24', 31);
    await request(app).post(api('/gstin/records')).set(auth(adminToken))
      .send({ gstin: g, legalName: 'RESTORED LTD', status: 'CANCELLED', cancellationDate: '2024-03-31' });
    const body = sandboxAnswer('200 SEZ', g);
    body.data.data.cxdt = 'NA';
    fake.replies.set(g, [{ body }]);
    const o = await lookupOf(g);
    const save = await request(app).post(api('/gstin/records')).set(auth(adminToken))
      .send({ gstin: g, lookupId: o.lookupId, legalName: o.details.legalName, status: o.details.status, cancellationDate: o.details.cancellationDate });
    expect(save.body.data).toMatchObject({ status: 'ACTIVE', cancellationDate: null });
  });

  it('jurisdiction: parts typed by hand are kept; a different returned office replaces the old one whole', async () => {
    const g = makeGstin('24', 32);
    await request(app).post(api('/gstin/records')).set(auth(adminToken))
      .send({ gstin: g, legalName: 'JURIS LTD', status: 'ACTIVE', stateJurisdiction: { division: 'Typed division' } });
    let o = await lookupOf(g);
    let save = await request(app).post(api('/gstin/records')).set(auth(adminToken))
      .send({ gstin: g, lookupId: o.lookupId, legalName: o.details.legalName, status: o.details.status, stateJurisdiction: o.details.stateJurisdiction });
    expect(save.body.data.stateJurisdiction).toEqual({ division: 'Typed division', text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005' });
    const moved = sandboxAnswer('200 SEZ', g);
    moved.data.data.stj = 'Ghatak 24 (Gan)';
    moved.data.data.stjCd = 'GJ024';
    fake.replies.set(g, [{ body: moved }]);
    o = await lookupOf(g);
    save = await request(app).post(api('/gstin/records')).set(auth(adminToken))
      .send({ gstin: g, lookupId: o.lookupId, legalName: o.details.legalName, status: o.details.status, stateJurisdiction: o.details.stateJurisdiction });
    expect(save.body.data.stateJurisdiction).toEqual({ text: 'Ghatak 24 (Gan)', code: 'GJ024' });
  });

  it('fields entered by hand before saving are named in the audit, and only those', async () => {
    const g = makeGstin('24', 33);
    const o = await lookupOf(g);
    // What the review form sends: every fetched value, plus what the user typed.
    const { statusText: _ignored, ...fetched } = o.details;
    const save = await request(app).post(api('/gstin/records')).set(auth(adminToken)).send({
      gstin: g, lookupId: o.lookupId, ...fetched,
      coreBusinessActivity: 'Service Provider and Others', stateJurisdiction: { ...o.details.stateJurisdiction, division: 'Added by hand' },
    });
    const message = await lastAudit(save.body.data.id);
    expect(message).toMatch(/; edited before saving: stateJurisdiction;/);
    expect(message).toMatch(/changed by hand before saving: coreBusinessActivity\./);
  });

  it('a hand edit of a fetched record can keep its source and check time (no portal check is claimed)', async () => {
    const g = makeGstin('24', 34);
    const o = await lookupOf(g);
    const first = await request(app).post(api('/gstin/records')).set(auth(adminToken))
      .send({ gstin: g, lookupId: o.lookupId, legalName: o.details.legalName, status: o.details.status });
    const rec = first.body.data;
    const edit = await request(app).post(api('/gstin/records')).set(auth(adminToken)).send({
      gstin: g, legalName: rec.legalName, status: rec.status, goodsAndServices: ['9983 - Professional services'],
      sourceProvider: 'UNCHANGED', replace: true, expectedUpdatedAt: rec.updatedAt,
    });
    expect(edit.status).toBe(200);
    expect(edit.body.data).toMatchObject({ sourceProvider: 'SANDBOX', lookupTimestamp: rec.lookupTimestamp, sourceReference: rec.sourceReference });
    expect(await lastAudit(rec.id)).toMatch(/edited by hand; source kept: SANDBOX/);
    const fresh = await request(app).post(api('/gstin/records')).set(auth(adminToken))
      .send({ gstin: makeGstin('24', 35), legalName: 'X', status: 'ACTIVE', sourceProvider: 'UNCHANGED' });
    expect(fresh.status).toBe(422);
  });

  it('a record with 250 additional places can be saved', async () => {
    const g = makeGstin('24', 36);
    const places = Array.from({ length: 250 }, (_, i) => ({ street: `Plot ${i + 1}`, pincode: '382213' }));
    const res = await request(app).post(api('/gstin/records')).set(auth(adminToken))
      .send({ gstin: g, legalName: 'MANY PLACES LTD', status: 'ACTIVE', additionalAddresses: places });
    expect(res.status).toBe(201);
    expect(res.body.data.additionalAddresses).toHaveLength(250);
  });
});

/* ── 6. Findings of the second adversarial review (2026-10-25), each pinned ─────────────────── */

describe('second review: tokens and "Check connection"', () => {
  it('ClearTax: after the secret is revoked, the check signs in for real and reports the refusal', async () => {
    useClearTax();
    expect((await runLookup(cleartaxProvider, makeGstin('29', 41))).kind).toBe('FOUND'); // a token is held
    const realSecret = fake.clearSecret;
    fake.clearSecret = 'rotated-in-clear'; // the API client's secret is rotated in ClearTax...
    fake.clearToken = 'ended-with-it';     // ...which also ends the token held here
    try {
      expect(await runLookup(cleartaxProvider, makeGstin('29', 42))).toMatchObject({ kind: 'ERROR', code: 'AUTH_FAILED' });
      const before = fake.calls.clearToken;
      const check = await request(app).post(api('/gstin/provider/check')).set(auth(adminToken));
      expect(check.body.data).toMatchObject({ ok: false, code: 'AUTH_FAILED' });
      expect(fake.calls.clearToken - before).toBe(1); // a real sign-in, not the token held from before
    } finally {
      fake.clearSecret = realSecret;
    }
    // Put right in ClearTax: the check signs in again, and the next search uses that new token.
    const t0 = fake.calls.clearToken;
    const ok = await request(app).post(api('/gstin/provider/check')).set(auth(adminToken));
    expect(ok.body.data).toMatchObject({ ok: true, message: expect.stringMatching(/issued a new access token just now/) });
    expect((await runLookup(cleartaxProvider, makeGstin('29', 43))).kind).toBe('FOUND');
    expect(fake.calls.clearToken - t0).toBe(1);
  });

  it('Sandbox: after the key is revoked, the check signs in for real and reports the refusal', async () => {
    useSandbox();
    expect((await runLookup(sandboxProvider, makeGstin('24', 44))).kind).toBe('FOUND');
    const realSecret = fake.sandboxSecret;
    fake.sandboxSecret = 'rotated-in-sandbox';
    fake.sandboxToken = 'ended-with-it';
    try {
      expect(await runLookup(sandboxProvider, makeGstin('24', 45))).toMatchObject({ kind: 'ERROR', code: 'AUTH_FAILED' });
      const before = fake.calls.sandboxAuth;
      const check = await request(app).post(api('/gstin/provider/check')).set(auth(adminToken));
      expect(check.body.data).toMatchObject({ ok: false, code: 'AUTH_FAILED' });
      expect(fake.calls.sandboxAuth - before).toBe(1);
    } finally {
      fake.sandboxSecret = realSecret;
    }
  });

  it('two searches refused with the same revoked token share one new token', async () => {
    useClearTax();
    expect((await runLookup(cleartaxProvider, makeGstin('29', 47))).kind).toBe('FOUND');
    fake.clearToken = 'ct-after-revocation';
    fake.tokenReply = { delayMs: 300, body: { access_token: 'ct-after-revocation', valid_till: null } };
    let before = fake.calls.clearToken;
    let [a, b] = await Promise.all([runLookup(cleartaxProvider, makeGstin('29', 48)), runLookup(cleartaxProvider, makeGstin('29', 49))]);
    expect([a.kind, b.kind]).toEqual(['FOUND', 'FOUND']);
    expect(fake.calls.clearToken - before).toBe(1);

    useSandbox();
    expect((await runLookup(sandboxProvider, makeGstin('24', 50))).kind).toBe('FOUND');
    fake.sandboxToken = 'sbx-after-revocation';
    fake.tokenReply = { delayMs: 300, body: { code: 200, data: { access_token: 'sbx-after-revocation' } } };
    before = fake.calls.sandboxAuth;
    [a, b] = await Promise.all([runLookup(sandboxProvider, makeGstin('24', 51)), runLookup(sandboxProvider, makeGstin('24', 52))]);
    expect([a.kind, b.kind]).toEqual(['FOUND', 'FOUND']);
    expect(fake.calls.sandboxAuth - before).toBe(1);
  });

  it('a sign-in still running for the old settings never answers for new ones', async () => {
    useSandbox();
    fake.sandboxToken = 'old-settings-token';
    fake.tokenReply = { delayMs: 600, body: { code: 200, data: { access_token: 'old-settings-token' } } };
    const slow = runLookup(sandboxProvider, makeGstin('24', 53)); // signs in with the current secret, slowly
    await new Promise((r) => setTimeout(r, 100));
    process.env.SANDBOX_API_SECRET = 'corrected-but-wrong';       // the administrator edits the settings meanwhile
    const before = fake.calls.sandboxAuth;
    expect(await checkProviderConnection(sandboxProvider)).toMatchObject({ ok: false, code: 'AUTH_FAILED' });
    expect(fake.calls.sandboxAuth - before).toBe(1); // its own sign-in, with the new secret
    expect((await slow).kind).toBe('FOUND');
  });

  it("a provider's error text never shows a secret, key or token this server sent", async () => {
    useClearTax();
    fake.tokenReply = { status: 401, body: { errors: [{ error_code: 'CLI-SEC-002', error_message: `Invalid client secret ${fake.clearSecret}` }] } };
    const clear = await runLookup(cleartaxProvider, makeGstin('29', 54));
    expect(clear).toMatchObject({ kind: 'ERROR', code: 'AUTH_FAILED', message: expect.stringContaining('Invalid client secret [hidden]') });
    expect(JSON.stringify(clear)).not.toContain(fake.clearSecret);

    useSandbox();
    const g = makeGstin('24', 55);
    fake.replies.set(g, [{ status: 403, body: { code: 403, message: 'Forbidden for x-api-key key_live_fixture' } }]);
    const sbx = await runLookup(sandboxProvider, g);
    expect(sbx).toMatchObject({ kind: 'ERROR', code: 'AUTH_FAILED', message: expect.stringContaining('Forbidden for x-api-key [hidden]') });
    expect(JSON.stringify(sbx)).not.toContain('key_live_fixture');
  });

  it('credentials go only to an https address (plain http only to this machine, for tests)', () => {
    useSandbox();
    process.env.SANDBOX_BASE_URL = 'http://api.sandbox.co.in';
    expect(sandboxProvider.readiness()).toEqual({ ready: false, missing: ['SANDBOX_BASE_URL (must be an https:// address)'] });
    expect(configuredProvider().provider).toBe(officialPortalProvider);
    process.env.SANDBOX_BASE_URL = 'https://test-api.sandbox.co.in';
    expect(sandboxProvider.readiness().ready).toBe(true);
    useClearTax();
    process.env.CLEARTAX_BASE_URL = 'http://api.clear.in';
    expect(cleartaxProvider.readiness().missing).toEqual(['CLEARTAX_BASE_URL (must be an https:// address)']);
    process.env.CLEARTAX_BASE_URL = 'https://api-sandbox.clear.in';
    expect(cleartaxProvider.readiness().ready).toBe(true);
    expect(cleartaxProvider.environment?.()).toBe('TEST');
  });
});

describe('second review: settings', () => {
  afterAll(() => resetProviderEnv());

  it('tests never read backend/.env: without GST_PROVIDER_SETTINGS_FILE they use the environment', () => {
    resetProviderEnv();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstin-cwd-'));
    fs.writeFileSync(path.join(dir, '.env'), 'GST_API_PROVIDER=CLEARTAX\nCLEARTAX_CLIENT_SECRET=from-the-checkout-file\n');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      delete process.env.GST_PROVIDER_SETTINGS_FILE;
      process.env.GST_API_PROVIDER = 'SANDBOX';
      expect(providerSettingsFile()).toBe(path.join(dir, '.env'));
      expect(providerSetting('GST_API_PROVIDER')).toBe('SANDBOX');
      expect(providerSetting('CLEARTAX_CLIENT_SECRET')).toBe('');
      // Outside tests, that file is the source of truth.
      process.env.NODE_ENV = 'production';
      expect(providerSetting('GST_API_PROVIDER')).toBe('CLEARTAX');
    } finally {
      process.env.NODE_ENV = 'test';
      cwd.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a settings file held by another program for a moment keeps the values last read, and is read again next time', () => {
    resetProviderEnv();
    const file = path.join(os.tmpdir(), `gstin-settings-busy-${RUN}.env`);
    process.env.GST_PROVIDER_SETTINGS_FILE = file;
    try {
      fs.writeFileSync(file, 'GST_API_PROVIDER=SANDBOX\n');
      expect(providerSetting('GST_API_PROVIDER')).toBe('SANDBOX');
      fs.writeFileSync(file, 'GST_API_PROVIDER=CLEARTAX\n');
      fs.utimesSync(file, new Date(), new Date(Date.now() + 5000)); // a new modification time
      const busy = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      });
      expect(providerSetting('GST_API_PROVIDER')).toBe('SANDBOX'); // the values last read, not "nothing set"
      busy.mockRestore();
      expect(providerSetting('GST_API_PROVIDER')).toBe('CLEARTAX'); // read again: the failure was not kept
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it('a mistyped GST_API_PROVIDER line is never repeated back (it may hold a key)', async () => {
    resetProviderEnv();
    process.env.GST_API_PROVIDER = 'SANDBOX SANDBOX_API_KEY=key_live_9f3a1c SANDBOX_API_SECRET=secret_live_77ab01';
    const s = providerStatus();
    expect(s).toMatchObject({ connected: false, chosen: 'UNKNOWN', note: expect.stringMatching(/no connector for/) });
    const status = await request(app).get(api('/gstin/provider')).set(auth(adminToken));
    expect(status.body.data).toMatchObject({ connected: false, chosen: 'UNKNOWN' });
    const look = await request(app).get(api(`/gstin/lookup/${makeGstin('24', 56)}`)).set(auth(adminToken));
    expect(look.body.data.verification.outcome.kind).toBe('MANUAL_ONLY');
    for (const text of [JSON.stringify(s), JSON.stringify(status.body), JSON.stringify(look.body)]) {
      expect(text).not.toMatch(/9f3a1c|77ab01/i);
    }
  });
});

describe('second review: reading the record', () => {
  const g = '27AAPFU0939F1ZV';
  const read = (extra: Json) => {
    const n = readGstnPayload(g, { gstin: g, lgnm: 'X', sts: 'Active', ...extra }, 'S');
    if (!n.ok) throw new Error(n.message);
    return n;
  };

  it('placeholders in a trade name, a list or a place say nothing (a saved value is kept); a literally empty value is "none"', () => {
    expect(read({ tradeNam: 'NA' }).provided).not.toContain('tradeName');
    expect(read({ tradeNam: '' }).provided).toContain('tradeName');
    expect(read({ tradeNam: '' }).details.tradeName).toBe('');
    for (const nba of ['NA', ['NA'], ['-', 'N/A']]) expect(read({ nba }).provided).not.toContain('natureOfBusiness');
    expect(read({ nba: [] }).details.natureOfBusiness).toEqual([]);
    expect(read({ nba: 'Manufacturer, NA' }).details.natureOfBusiness).toEqual(['Manufacturer']);
    expect(read({ nba: ['Manufacturer', 'NA'] }).details.natureOfBusiness).toEqual(['Manufacturer']);
    const blankPlaces = read({ adadr: [{ addr: { bno: 'NA', st: '-', pncd: 'NA' }, ntr: 'NA' }] });
    expect(blankPlaces.provided).not.toContain('additionalAddresses');
    expect(blankPlaces.notes.join(' ')).toMatch(/Additional place 1: the source gave no details for it/);
    expect(read({ adadr: [] }).details.additionalAddresses).toEqual([]);
    expect(read({ adadr: [{ addr: { st: 'Plot 2', pncd: '382213' }, ntr: ['Warehouse / Depot', 'NA'] }] }).details.additionalAddresses)
      .toEqual([{ street: 'Plot 2', pincode: '382213', nature: 'Warehouse / Depot' }]);
  });

  it('an "NA" cancellation date on a cancelled answer is not stated; on an active one it means "not cancelled"', () => {
    const cancelled = read({ sts: 'Cancelled suo-moto', cxdt: 'NA' });
    expect(cancelled.details.status).toBe('CANCELLED');
    expect(cancelled.provided).not.toContain('cancellationDate');
    expect(cancelled.notes.join(' ')).toMatch(/cancelled but gives no cancellation date/);
    expect(read({ cxdt: 'NA' }).details.cancellationDate).toBeNull();
  });
});

describe('second review: saving', () => {
  beforeEach(() => useSandbox());

  async function lookupFull(g: string): Promise<Json> {
    const res = await request(app).get(api(`/gstin/lookup/${g}`)).set(auth(adminToken));
    expect(res.status).toBe(200);
    return res.body.data;
  }
  const post = (body: Json) => request(app).post(api('/gstin/records')).set(auth(adminToken)).send(body);
  async function lastAudit(id: number): Promise<string> {
    const [a] = await query<{ message: string }>(`SELECT message FROM audit_logs WHERE entity = 'gstin_record' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [String(id)]);
    return a!.message;
  }
  /** What the edit form sends for a saved record: every field. */
  const formOf = (r: Json) => ({
    gstin: r.gstin, legalName: r.legalName, tradeName: r.tradeName, status: r.status, registrationDate: r.registrationDate,
    constitutionOfBusiness: r.constitutionOfBusiness, taxpayerType: r.taxpayerType, cancellationDate: r.cancellationDate,
    aadhaarAuthenticated: r.aadhaarAuthenticated, ekycVerified: r.ekycVerified, coreBusinessActivity: r.coreBusinessActivity,
    natureOfBusiness: r.natureOfBusiness, goodsAndServices: r.goodsAndServices, additionalTradeNames: r.additionalTradeNames,
    stateJurisdiction: r.stateJurisdiction, centralJurisdiction: r.centralJurisdiction, principalAddress: r.principalAddress,
    additionalAddresses: r.additionalAddresses, loaLopFrom: r.loaLopFrom, loaLopTo: r.loaLopTo, einvoiceStatus: r.einvoiceStatus,
    filingFrequency: r.filingFrequency, gstLastUpdated: r.gstLastUpdated,
  });

  it('an older fetch never replaces a newer check; the same fetch saved again is not older', async () => {
    const g = makeGstin('24', 60);
    const older = (await lookupFull(g)).verification.outcome;
    await new Promise((r) => setTimeout(r, 20));
    const newer = (await lookupFull(g)).verification.outcome;
    const send = (o: Json) => post({ gstin: g, lookupId: o.lookupId, legalName: o.details.legalName, status: o.details.status });
    expect((await send(newer)).status).toBe(201);
    const late = await send(older);
    expect(late.status).toBe(409);
    expect(late.body.error.message).toMatch(/has a newer check in the register \(Sandbox GST API \(automatic\), .* IST\) than these details, fetched .* IST/);
    expect((await send(newer)).status).toBe(200);
  });

  it('a save made for a new record is refused when one was saved meanwhile (never merged into it unseen)', async () => {
    const g = makeGstin('24', 61);
    const look = await lookupFull(g);
    expect(look.savedRecord).toBeNull();
    const o = look.verification.outcome;
    expect((await post({ gstin: g, legalName: 'SAVED MEANWHILE LTD', status: 'ACTIVE' })).status).toBe(201);
    const late = await post({ gstin: g, lookupId: o.lookupId, legalName: o.details.legalName, status: o.details.status, expectNew: true });
    expect(late.status).toBe(409);
    expect(late.body.error.message).toMatch(/already in the register/);
    const typed = await post({ gstin: g, legalName: 'TYPED LTD', status: 'ACTIVE', expectNew: true });
    expect(typed.status).toBe(409);
    const [row] = await query<Json>(`SELECT legal_name FROM gstin_lookup_records WHERE gstin = $1`, [g]);
    expect(row!.legal_name).toBe('SAVED MEANWHILE LTD');
  });

  it('keeping an automatic source: changing what the provider returned is refused, and a save without a change is not a check', async () => {
    const g = makeGstin('24', 62);
    const o = (await lookupFull(g)).verification.outcome;
    const { statusText: _s, ...fetched } = o.details;
    const first = await post({ gstin: g, lookupId: o.lookupId, ...fetched });
    expect(first.status).toBe(201);
    const rec = first.body.data;
    const keep = (extra: Json, at = rec.updatedAt) => post({ ...formOf(rec), sourceProvider: 'UNCHANGED', replace: true, expectedUpdatedAt: at, ...extra });

    const refused = await keep({ status: 'CANCELLED', legalName: 'RETYPED NAME' });
    expect(refused.status).toBe(422);
    expect(refused.body.error.message).toMatch(/Legal Name of Business, GSTIN\/UIN Status came from Sandbox GST API \(automatic\), so a change to them cannot keep that source/);

    const same = await keep({});
    expect(same.status).toBe(200);
    expect(same.body.data).toMatchObject({ outcome: 'UNCHANGED', rechecked: false, lookupTimestamp: rec.lookupTimestamp, sourceReference: rec.sourceReference });
    expect(await lastAudit(rec.id)).toMatch(/^Saved with no field changed \(not a new check\); source kept: SANDBOX, last checked /);

    // Read on the portal now: a new check by a person, so the provider's request id no longer applies.
    const portal = await post({ ...formOf(rec), status: 'CANCELLED', sourceProvider: 'OFFICIAL_PORTAL', replace: true, expectedUpdatedAt: same.body.data.updatedAt });
    expect(portal.status).toBe(200);
    expect(portal.body.data).toMatchObject({ sourceProvider: 'OFFICIAL_PORTAL', status: 'CANCELLED', sourceReference: null, rechecked: true });
    const [row] = await query<Json>(`SELECT raw_response IS NOT NULL AS kept FROM gstin_lookup_records WHERE gstin = $1`, [g]);
    expect(row!.kept).toBe(true); // the earlier fetch's own record stays for audit
  });

  it('an "NA" cancellation date keeps the saved one when the answer says the GSTIN is cancelled', async () => {
    const g = makeGstin('24', 63);
    expect((await post({ gstin: g, legalName: 'STILL CANCELLED LTD', status: 'CANCELLED', cancellationDate: '2024-03-31' })).status).toBe(201);
    const body = sandboxAnswer('200 SEZ', g);
    body.data.data.sts = 'Cancelled suo-moto';
    body.data.data.cxdt = 'NA';
    fake.replies.set(g, [{ body }]);
    const o = (await lookupFull(g)).verification.outcome;
    expect(o.provided).not.toContain('cancellationDate');
    // "Update Record with these details" sends the provided fields only.
    const save = await post({ gstin: g, lookupId: o.lookupId, legalName: o.details.legalName, status: o.details.status });
    expect(save.body.data).toMatchObject({ status: 'CANCELLED', cancellationDate: '2024-03-31' });
  });

  it('saving the review form untouched records no edit, also with saved jurisdiction parts the source does not return', async () => {
    const g = makeGstin('24', 64);
    expect((await post({
      gstin: g, legalName: 'CARRIED PARTS LTD', status: 'ACTIVE',
      stateJurisdiction: { division: 'Typed division' }, centralJurisdiction: { commissionerate: 'Typed commissionerate' },
    })).status).toBe(201);
    const look = await lookupFull(g);
    const o = look.verification.outcome;
    const saved = look.savedRecord;
    const { statusText: _s, ...fetched } = o.details;
    // What the review form sends untouched for a saved record: the whole form (replace), with the
    // saved parts under the returned ones (overlayFetched). The record has no other saved values.
    const res = await post({
      gstin: g, lookupId: o.lookupId, replace: true, expectedUpdatedAt: saved.updatedAt, ...fetched,
      stateJurisdiction: { ...saved.stateJurisdiction, ...o.details.stateJurisdiction },
      centralJurisdiction: { ...saved.centralJurisdiction, ...o.details.centralJurisdiction },
    });
    expect(res.status).toBe(200);
    expect(await lastAudit(res.body.data.id)).not.toMatch(/edited before saving/);
    expect(res.body.data.stateJurisdiction).toEqual({ division: 'Typed division', text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005' });
    expect(res.body.data.centralJurisdiction).toMatchObject({ commissionerate: 'Typed commissionerate' });
  });

  it('the same office returned with a code on one side only keeps the saved code and the typed parts', async () => {
    const g = makeGstin('24', 65);
    expect((await post({ gstin: g, legalName: 'SAME OFFICE LTD', status: 'ACTIVE', stateJurisdiction: { text: 'Ghatak 5 (Ahmedabad)', division: 'Div IV' } })).status).toBe(201);
    let o = (await lookupFull(g)).verification.outcome; // the same text, now with its code
    let save = await post({ gstin: g, lookupId: o.lookupId, legalName: o.details.legalName, status: o.details.status, stateJurisdiction: o.details.stateJurisdiction });
    expect(save.body.data.stateJurisdiction).toEqual({ text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005', division: 'Div IV' });
    const noCode = sandboxAnswer('200 SEZ', g);
    noCode.data.data.stjCd = 'NA';
    fake.replies.set(g, [{ body: noCode }]);
    o = (await lookupFull(g)).verification.outcome;
    save = await post({ gstin: g, lookupId: o.lookupId, legalName: o.details.legalName, status: o.details.status, stateJurisdiction: o.details.stateJurisdiction });
    expect(save.body.data.stateJurisdiction).toEqual({ text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005', division: 'Div IV' });
  });

  it('a list too long for one spreadsheet cell stops there, saying how many more and where every one is', async () => {
    const g = makeGstin('24', 66);
    const places = Array.from({ length: 250 }, (_, i) => ({ street: `${'Long street name '.repeat(11)}${i + 1}`, pincode: '382213' }));
    expect((await post({ gstin: g, legalName: 'LONG PLACES LTD', status: 'ACTIVE', additionalAddresses: places })).status).toBe(201);
    const xlsx = await request(app).get(api(`/gstin/export?format=xlsx&search=${g}`)).set(auth(adminToken))
      .buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (x: Buffer) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))); });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsx.body as Buffer);
    const sheet = wb.getWorksheet('Taxpayer Register')!;
    const col = (sheet.getRow(1).values as unknown[]).indexOf('Additional Places of Business');
    let cell = '';
    sheet.eachRow((r, n) => { if (n > 1 && r.getCell(1).value === g) cell = String(r.getCell(col).value); });
    expect(cell.length).toBeLessThanOrEqual(32_000);
    expect(cell).toMatch(/\| … and \d+ more: every one is on the "Additional Business Places" sheet of the Excel export\.$/);
    let rows = 0;
    wb.getWorksheet('Additional Business Places')!.eachRow((r, n) => { if (n > 1 && r.getCell(1).value === g) rows += 1; });
    expect(rows).toBe(250);
  });
});

/* ── 7. Findings of the third adversarial review (2026-10-25), each pinned ──────────────────── */

describe('third review: a check never takes searches down', () => {
  it('a check whose sign-in fails (429, 503) keeps the token searches hold: they go on working', async () => {
    for (const [use, provider, calls, reply] of [
      [useClearTax, cleartaxProvider, () => fake.calls.clearToken, { status: 429, body: { errors: [{ error_code: 'RATE', error_message: 'Daily limit reached' }] } }],
      [useClearTax, cleartaxProvider, () => fake.calls.clearToken, { status: 503, body: { message: 'Service Unavailable' } }],
      [useSandbox, sandboxProvider, () => fake.calls.sandboxAuth, { status: 429, body: { code: 429, message: 'Too Many Requests' } }],
      [useSandbox, sandboxProvider, () => fake.calls.sandboxAuth, { status: 503, body: { code: 503, message: 'Service Unavailable' } }],
    ] as const) {
      use();
      expect((await runLookup(provider, makeGstin(provider === cleartaxProvider ? '29' : '24', 70))).kind).toBe('FOUND');
      fake.tokenReply = reply as Reply;
      const check = await checkProviderConnection(provider);
      expect(check).toMatchObject({ ok: false, code: reply.status === 429 ? 'RATE_LIMITED' : 'SOURCE_UNAVAILABLE' });
      const before = calls();
      expect((await runLookup(provider, makeGstin(provider === cleartaxProvider ? '29' : '24', 71))).kind).toBe('FOUND');
      expect(calls()).toBe(before); // the held token was used: no sign-in, nothing spent
    }
  });

  it('a search holding a valid token does not wait for a slow check', async () => {
    useClearTax();
    expect((await runLookup(cleartaxProvider, makeGstin('29', 72))).kind).toBe('FOUND');
    fake.tokenReply = { delayMs: 1500, body: { access_token: 'ct-from-the-check', valid_till: null } };
    const check = checkProviderConnection(cleartaxProvider);
    await new Promise((r) => setTimeout(r, 100));
    const started = Date.now();
    expect((await runLookup(cleartaxProvider, makeGstin('29', 73))).kind).toBe('FOUND');
    expect(Date.now() - started).toBeLessThan(1000);
    fake.clearToken = 'ct-from-the-check'; // issuing it revoked the held token, as ClearTax does
    expect((await check).ok).toBe(true);
    expect((await runLookup(cleartaxProvider, makeGstin('29', 74))).kind).toBe('FOUND'); // with the check's token
  });

  it('a forced re-issue that gets no answer does not leave the refused token in use', async () => {
    for (const [use, provider, revoke] of [
      [useClearTax, cleartaxProvider, () => { fake.clearToken = 'revoked-elsewhere'; }],
      [useSandbox, sandboxProvider, () => { fake.sandboxToken = 'revoked-elsewhere'; }],
    ] as const) {
      use();
      const state = provider === cleartaxProvider ? '29' : '24';
      expect((await runLookup(provider, makeGstin(state, 75))).kind).toBe('FOUND');
      revoke();
      fake.tokenReply = { destroy: true }; // the forced sign-in's connection is reset
      expect(await runLookup(provider, makeGstin(state, 76))).toMatchObject({ kind: 'ERROR', code: 'SOURCE_UNAVAILABLE' });
      // The next search signs in afresh (the endpoint answers again) instead of reusing the refused token.
      expect((await runLookup(provider, makeGstin(state, 77))).kind).toBe('FOUND');
    }
  });

  it("a search waiting for another search's re-issue reports that re-issue's failure, not a settings problem", async () => {
    for (const [use, provider, revoke] of [
      [useClearTax, cleartaxProvider, () => { fake.clearToken = 'revoked-elsewhere'; }],
      [useSandbox, sandboxProvider, () => { fake.sandboxToken = 'revoked-elsewhere'; }],
    ] as const) {
      use();
      const state = provider === cleartaxProvider ? '29' : '24';
      expect((await runLookup(provider, makeGstin(state, 78))).kind).toBe('FOUND');
      revoke();
      fake.tokenReply = { delayMs: 300, status: 503, body: { message: 'Service Unavailable' } };
      const [a, b] = await Promise.all([runLookup(provider, makeGstin(state, 79)), runLookup(provider, makeGstin(state, 80))]);
      expect([a, b].map((o) => (o.kind === 'ERROR' ? o.code : o.kind))).toEqual(['SOURCE_UNAVAILABLE', 'SOURCE_UNAVAILABLE']);
      expect(JSON.stringify([a, b])).not.toMatch(/GST product|taxable entity id|quota/);
    }
  });

  it('a credential with a character that cannot be sent (curly quote, zero-width space, en dash) is named, not "connected"', () => {
    useClearTax();
    process.env.CLEARTAX_CLIENT_SECRET = '“pasted-from-a-document”';
    expect(cleartaxProvider.readiness().missing).toEqual([`CLEARTAX_CLIENT_SECRET (contains a character that cannot be sent: a line break, a curly quote, or another invisible or non-ASCII character)`]);
    expect(providerStatus().connected).toBe(false);
    process.env.CLEARTAX_CLIENT_SECRET = 'secret-with-an-invisible-space​';
    expect(cleartaxProvider.readiness().ready).toBe(false);
    useSandbox();
    process.env.SANDBOX_API_KEY = 'key_live–fixture';
    expect(sandboxProvider.readiness().missing).toEqual([expect.stringMatching(/^SANDBOX_API_KEY \(contains a character that cannot be sent/)]);
  });
});

describe('third review: limits and lists', () => {
  afterAll(() => resetProviderEnv());

  it('a sign-in may take as long as a lookup may (GST_API_TIMEOUT_MS), never less than 15 s', async () => {
    const { signInTimeoutMs } = await import('../modules/gstin/providers/http.js');
    resetProviderEnv();
    expect(signInTimeoutMs()).toBe(15_000);
    process.env.GST_API_TIMEOUT_MS = '30000';
    expect(signInTimeoutMs()).toBe(30_000);
    process.env.GST_API_TIMEOUT_MS = '4000';
    expect(signInTimeoutMs()).toBe(15_000);
  });

  it('a list of places with an entry the source gave no details for is not used: the saved places stay', () => {
    const g = '27AAPFU0939F1ZV';
    const n = readGstnPayload(g, { gstin: g, lgnm: 'X', sts: 'Active', adadr: [{ addr: { st: 'Unit 1', pncd: '396195' } }, { addr: { bno: 'NA', st: 'NA', pncd: 'NA' }, ntr: 'NA' }] }, 'S');
    expect(n.ok && n.provided).not.toContain('additionalAddresses');
    expect(n.ok && n.notes.join(' ')).toMatch(/list of additional places has 1 without details, so it was not used: saved places are kept/);
  });
});

describe('third review: saving again, and keeping a source', () => {
  beforeEach(() => useSandbox());
  const post = (body: Json) => request(app).post(api('/gstin/records')).set(auth(adminToken)).send(body);
  async function lastAudit(id: number): Promise<string> {
    const [a] = await query<{ message: string }>(`SELECT message FROM audit_logs WHERE entity = 'gstin_record' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [String(id)]);
    return a!.message;
  }

  it('the same fetch saved again is not a new check (and is not called one)', async () => {
    const g = makeGstin('24', 82);
    const o = (await request(app).get(api(`/gstin/lookup/${g}`)).set(auth(adminToken))).body.data.verification.outcome;
    const send = () => post({ gstin: g, lookupId: o.lookupId, legalName: o.details.legalName, status: o.details.status });
    expect((await send()).status).toBe(201);
    const again = await send();
    expect(again.body.data).toMatchObject({ outcome: 'UNCHANGED', rechecked: false, lookupTimestamp: o.fetchedAt });
    expect(await lastAudit(again.body.data.id)).toMatch(/^Saved again with no field changed \(not a new check\); fetched from Sandbox GST API at /);
  });

  it('the same office worded differently (the portal\'s labelled text, a provider\'s short one) keeps its parts: the codes decide', async () => {
    const g = makeGstin('24', 84);
    expect((await post({
      gstin: g, legalName: 'LONG TEXT LTD', status: 'ACTIVE',
      stateJurisdiction: { text: 'State - Gujarat,Division - Ahmedabad South,Unit - Ghatak 5 (Ahmedabad)', code: 'GJ005', state: 'Gujarat', division: 'Ahmedabad South', unitGhatak: 'Ghatak 5 (Ahmedabad)' },
    })).status).toBe(201);
    const o = (await request(app).get(api(`/gstin/lookup/${g}`)).set(auth(adminToken))).body.data.verification.outcome; // 'Ghatak 5 (Ahmedabad)', GJ005
    const save = await post({ gstin: g, lookupId: o.lookupId, legalName: o.details.legalName, status: o.details.status, stateJurisdiction: o.details.stateJurisdiction });
    expect(save.body.data.stateJurisdiction).toEqual({ text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005', state: 'Gujarat', division: 'Ahmedabad South', unitGhatak: 'Ghatak 5 (Ahmedabad)' });
  });

  it('a fetch whose list of places has an entry without details leaves the saved places as they are', async () => {
    const g = makeGstin('24', 85);
    expect((await post({ gstin: g, legalName: 'TWO PLACES LTD', status: 'ACTIVE', additionalAddresses: [{ street: 'Unit 1', pincode: '396195' }, { street: 'Godown 2, GIDC Road', city: 'Vapi', pincode: '396195' }] })).status).toBe(201);
    const body = sandboxAnswer('200 SEZ', g);
    body.data.data.adadr = [{ addr: { st: 'Unit 1', pncd: '396195' } }, { addr: { bno: 'NA', st: 'NA', pncd: 'NA' }, ntr: 'NA' }];
    fake.replies.set(g, [{ body }]);
    const o = (await request(app).get(api(`/gstin/lookup/${g}`)).set(auth(adminToken))).body.data.verification.outcome;
    expect(o.provided).not.toContain('additionalAddresses');
    expect(o.notes.join(' ')).toMatch(/Add the ones you need under "Review before saving": Unit 1, 396195\./);
    const { statusText: _s, ...fetched } = o.details;
    const save = await post({ gstin: g, lookupId: o.lookupId, ...fetched });
    expect(save.body.data.additionalAddresses).toHaveLength(2);
    expect(save.body.data.changedFields).not.toContain('additionalAddresses');
  });

  it('keeping the source, a jurisdiction part typed by hand can be corrected; a part the source returned cannot', async () => {
    const g = makeGstin('24', 83);
    expect((await post({ gstin: g, legalName: 'TYPED PARTS LTD', status: 'ACTIVE', stateJurisdiction: { division: 'Div IV (typed)', range: 'Range 2 (typed)' } })).status).toBe(201);
    const o = (await request(app).get(api(`/gstin/lookup/${g}`)).set(auth(adminToken))).body.data.verification.outcome;
    const fetchedSave = await post({ gstin: g, lookupId: o.lookupId, legalName: o.details.legalName, status: o.details.status, stateJurisdiction: o.details.stateJurisdiction });
    const rec = fetchedSave.body.data;
    expect(rec.stateJurisdiction).toEqual({ text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005', division: 'Div IV (typed)', range: 'Range 2 (typed)' });
    const keep = (stateJurisdiction: Json, at: string) => post({
      gstin: g, legalName: rec.legalName, status: rec.status, stateJurisdiction, sourceProvider: 'UNCHANGED', replace: true, expectedUpdatedAt: at,
    });
    const typed = await keep({ ...rec.stateJurisdiction, range: 'Range 3 (typed)' }, rec.updatedAt);
    expect(typed.status).toBe(200);
    expect(typed.body.data).toMatchObject({ sourceProvider: 'SANDBOX', stateJurisdiction: { range: 'Range 3 (typed)', code: 'GJ005' } });
    const returnedPart = await keep({ ...typed.body.data.stateJurisdiction, code: 'GJ099' }, typed.body.data.updatedAt);
    expect(returnedPart.status).toBe(422);
    expect(returnedPart.body.error.message).toMatch(/State Jurisdiction came from Sandbox GST API \(automatic\)/);
  });
});

describe('third review: the review form saves what it shows', () => {
  beforeEach(() => useSandbox());
  const post = (body: Json) => request(app).post(api('/gstin/records')).set(auth(adminToken)).send(body);

  it('for a saved record, a value cleared in the review form is cleared, and named in the audit', async () => {
    const g = makeGstin('24', 81);
    expect((await post({
      gstin: g, legalName: 'CLEARED IN REVIEW LTD', status: 'ACTIVE', coreBusinessActivity: 'Trader', goodsAndServices: ['8536 - Electrical switches'],
      aadhaarAuthenticated: 'YES', additionalTradeNames: ['OLD TRADE'], stateJurisdiction: { division: 'Typed division' },
    })).status).toBe(201);
    const look = (await request(app).get(api(`/gstin/lookup/${g}`)).set(auth(adminToken))).body.data;
    const o = look.verification.outcome;
    const saved = look.savedRecord;
    const { statusText: _s, ...fetched } = o.details;
    // The review form: every saved field with the answer laid over it (overlayFetched); the user
    // clears four values and removes the typed division, then saves.
    const shown = { ...saved, ...fetched };
    const res = await post({
      gstin: g, lookupId: o.lookupId, replace: true, expectedUpdatedAt: saved.updatedAt,
      legalName: shown.legalName, tradeName: shown.tradeName, status: shown.status, registrationDate: shown.registrationDate,
      constitutionOfBusiness: shown.constitutionOfBusiness, taxpayerType: shown.taxpayerType, cancellationDate: shown.cancellationDate,
      ekycVerified: shown.ekycVerified, natureOfBusiness: shown.natureOfBusiness, centralJurisdiction: { ...saved.centralJurisdiction, ...o.details.centralJurisdiction },
      principalAddress: shown.principalAddress, additionalAddresses: shown.additionalAddresses, loaLopFrom: shown.loaLopFrom, loaLopTo: shown.loaLopTo,
      einvoiceStatus: shown.einvoiceStatus, filingFrequency: shown.filingFrequency, gstLastUpdated: shown.gstLastUpdated,
      coreBusinessActivity: '', goodsAndServices: [], aadhaarAuthenticated: 'NOT_AVAILABLE', additionalTradeNames: [],
      stateJurisdiction: { ...o.details.stateJurisdiction },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      coreBusinessActivity: '', goodsAndServices: [], aadhaarAuthenticated: 'NOT_AVAILABLE', additionalTradeNames: [], sourceProvider: 'SANDBOX',
    });
    expect(res.body.data.stateJurisdiction).toEqual(o.details.stateJurisdiction); // the typed division is gone
    const [a] = await query<{ message: string }>(`SELECT message FROM audit_logs WHERE entity = 'gstin_record' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [String(res.body.data.id)]);
    for (const f of ['coreBusinessActivity', 'aadhaarAuthenticated', 'goodsAndServices', 'additionalTradeNames']) {
      expect(a!.message).toMatch(new RegExp(`changed by hand before saving: [^;.]*${f}`));
    }
    expect(a!.message).toMatch(/edited before saving: stateJurisdiction/); // the typed division removed in the form
  });
});

/* ── Backups (last: a restore replaces every backed-up table) ────────────────────────────────── */

describe('second review: the GSTIN register is in every backup', () => {
  it('every table is in the backup set or named as left out on purpose', async () => {
    const { BACKUP_TABLES, NOT_BACKED_UP } = await import('../db/restore.js');
    const tables = (await query<{ t: string }>(
      `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    )).map((r) => r.t).sort();
    expect(tables).toEqual([...BACKUP_TABLES, ...Object.keys(NOT_BACKED_UP)].sort());
  });

  it('a backup and restore keep every register record and who saved it', async () => {
    useSandbox();
    const g = makeGstin('24', 67);
    expect((await request(app).post(api('/gstin/records')).set(auth(adminToken)).send({ gstin: g, legalName: 'BACKED UP LTD', status: 'ACTIVE' })).status).toBe(201);
    const pick = `SELECT gstin, legal_name, created_by, updated_by FROM gstin_lookup_records ORDER BY gstin`;
    const before = await query<Json>(pick);
    expect(before.find((r) => r.gstin === g)?.created_by).not.toBeNull();
    const { collectBackupData, restoreFromPayload } = await import('../db/restore.js');
    const { withTransaction } = await import('../db/index.js');
    const { data, counts } = await collectBackupData((sql) => query(sql));
    expect(counts.gstin_lookup_records).toBe(before.length);
    const result = await withTransaction((tx) => restoreFromPayload(tx, { data }));
    expect(result.notInBackup).toEqual([]);
    expect(await query<Json>(pick)).toEqual(before);
  });

  it('a backup taken before the register was backed up leaves the register as it is (never emptied)', async () => {
    const pick = `SELECT gstin, legal_name, created_by, updated_by FROM gstin_lookup_records ORDER BY gstin`;
    const before = await query<Json>(pick);
    expect(before.length).toBeGreaterThan(0);
    const { collectBackupData, restoreFromPayload, keptNote } = await import('../db/restore.js');
    const { withTransaction } = await import('../db/index.js');
    const { data } = await collectBackupData((sql) => query(sql));
    const older = { ...data };
    delete older.gstin_lookup_records; // as in every backup taken before 2026-10-25
    const result = await withTransaction((tx) => restoreFromPayload(tx, { data: older }));
    expect(result.notInBackup).toEqual([]);
    expect(result.keptAsTheyWere).toEqual([{ table: 'gstin_lookup_records', rows: before.length, usersCleared: 0 }]);
    expect(result.restored.gstin_lookup_records).toBe(before.length);
    expect(await query<Json>(pick)).toEqual(before);
    expect(keptNote(result.keptAsTheyWere)).toBe(
      ` This backup does not hold the GSTIN register (it was taken before that was backed up), so its ${before.length} records were kept as they were.`,
    );
    expect(keptNote([{ table: 'gstin_lookup_records', rows: 1, usersCleared: 1 }]))
      .toMatch(/so its 1 record was kept as it was; 1 of them no longer names who saved or last changed it \(those users are not in this backup\)\.$/);
  });

  it('the same restore onto an EMPTY register (a fresh or rebuilt database) says the register is empty, not kept', async () => {
    const { collectBackupData, restoreFromPayload } = await import('../db/restore.js');
    const { withTransaction } = await import('../db/index.js');
    const { data } = await collectBackupData((sql) => query(sql));
    const older = { ...data };
    delete older.gstin_lookup_records;
    let result: Awaited<ReturnType<typeof restoreFromPayload>> | null = null;
    // Inside a transaction that is rolled back: the shared test database keeps its register.
    await withTransaction(async (tx) => {
      await tx.query('DELETE FROM gstin_lookup_records');
      result = await restoreFromPayload(tx, { data: older });
      throw new Error('ROLL BACK THIS RESTORE');
    }).catch((err: Error) => { if (err.message !== 'ROLL BACK THIS RESTORE') throw err; });
    expect(result!.notInBackup).toEqual(['gstin_lookup_records']);
    expect(result!.keptAsTheyWere).toEqual([]);
    expect((await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM gstin_lookup_records`))[0]!.n).toBeGreaterThan(0);
  });
});
