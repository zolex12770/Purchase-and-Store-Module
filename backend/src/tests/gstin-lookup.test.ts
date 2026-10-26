/**
 * GSTIN Lookup & Taxpayer Register (modules/gstin).
 *
 *   1. Format rules: the check character, state codes, special registrations, dates.
 *   2. The provider layer: the official portal is manual only; a provider that answers, fails,
 *      hangs or is not built in is handled without crashing or inventing data.
 *   3. Lookup: a format check is not a registration check; a lookup never writes.
 *   4. Save: one row per GSTIN, nothing defaulted that the source did not state, the merge and
 *      replace rules, a stale edit refused, every save audited.
 *   5. Rights: reading needs a view right, saving supplier.create / supplier.edit, export
 *      supplier.export.
 *   6. The register's search and filters.
 *   7. Excel and CSV exports, parsed and compared with the saved rows.
 *
 * The integration files share one database, so every GSTIN and user here is unique to the run.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import ExcelJS from 'exceljs';
import type { Express } from 'express';
process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';
delete process.env.GST_API_PROVIDER;
// Provider settings from the environment only: a settings file that never exists, never a checkout's backend/.env.
process.env.GST_PROVIDER_SETTINGS_FILE = path.join(os.tmpdir(), `gstin-no-settings-lookup-${process.pid}.env`);

import {
  gstinCheckCharacter, validateGstin, parseGstinStructure, panOf, toIsoDate, normalizeGstin, GSTIN_REGEX,
} from '../modules/gstin/gstin.js';
import { runLookup, configuredProvider, officialPortalProvider, type GstinProvider } from '../modules/gstin/provider.js';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let app: Express;
let closeDb: () => Promise<void>;
let query: Q;
let adminToken = '';
let roles: { id: number; code: string }[] = [];
let permissions: { id: number; code: string }[] = [];

const BOOTSTRAP_PASSWORD = 'Admin@12345';
const PASSWORD = 'Secur@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

// Run-unique, well-formed GSTINs: state + PAN (5 letters, 4 digits, letter) + entity + Z + check.
// The test database persists between runs: four random letters in every PAN (26^4 runs) keep this
// run's GSTINs from meeting an earlier run's (a clock-based tag repeated within hours).
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const RUN = Array.from({ length: 5 }, () => LETTERS[crypto.randomInt(26)]).join('');
function makeGstin(state: string, n: number, type = 'C'): string {
  const pan = `${RUN.slice(0, 3)}${type}${RUN[3]}${String(1000 + n).slice(-4)}${LETTERS[(n * 7) % 26]}`;
  const first14 = `${state}${pan}1Z`;
  return first14 + gstinCheckCharacter(first14);
}
const G_MH = makeGstin('27', 1);
const G_GJ = makeGstin('24', 2, 'F');
const G_RIGHTS = makeGstin('29', 3);
const G_EXPORT = makeGstin('07', 4);

async function signIn(employeeId: string, password = PASSWORD): Promise<string> {
  const res = await request(app).post(api('/auth/login')).send({ employeeId, password });
  expect(res.status).toBe(200);
  return res.body.data.accessToken as string;
}
async function userWith(permissionCodes: string[], tag: string): Promise<string> {
  const code = `T_GST_${tag}_${RUN}`;
  const role = await request(app).post(api('/roles')).set(auth(adminToken))
    .send({ code, name: `GSTIN test ${tag}`, permissionIds: permissionCodes.map((c) => permissions.find((p) => p.code === c)!.id) });
  expect(role.status).toBe(201);
  roles.push({ id: role.body.data.id, code });
  const employeeId = `TGST${tag}${RUN}`.slice(0, 20);
  const user = await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId, employeeName: `GSTIN ${tag}`, designation: 'test', password: PASSWORD,
    mustChangePassword: false, roleIds: [role.body.data.id],
  });
  expect(user.status).toBe(201);
  return signIn(employeeId);
}

const fullRecord = (gstin: string) => ({
  gstin,
  legalName: 'ACME ELECTRICALS PRIVATE LIMITED',
  tradeName: 'ACME ELECTRICALS',
  registrationDate: '01/07/2017',
  constitutionOfBusiness: 'Private Limited Company',
  status: 'Active',
  taxpayerType: 'Regular',
  aadhaarAuthenticated: 'YES',
  ekycVerified: 'NO',
  natureOfBusiness: ['Manufacturer', 'Wholesale Business', 'Manufacturer'],
  goodsAndServices: ['Electrical switchgear'],
  additionalTradeNames: ['ACME POWER'],
  stateJurisdiction: { state: 'Maharashtra', division: 'Pune Division III', range: 'Range II', unitGhatak: 'Ghatak 12' },
  centralJurisdiction: { authority: 'Maharashtra', zone: 'Pune Zone', commissionerate: 'Pune-I', division: 'Division IV', range: 'Range I' },
  principalAddress: {
    fullAddress: 'Plot 45, MIDC Industrial Area, Bhosari, Pune, Maharashtra 411026',
    building: 'Plot 45', street: 'MIDC Industrial Area', city: 'Pune', district: 'Pune', state: 'Maharashtra', pincode: '411026',
  },
  additionalAddresses: [
    { building: 'Unit 2', street: 'Sector 10', city: 'Chakan', district: 'Pune', state: 'Maharashtra', pincode: '410501' },
    { fullAddress: 'Godown 7, Talegaon, Pune 410507', city: 'Talegaon' },
  ],
  sourceProvider: 'OFFICIAL_PORTAL',
});

/** Reads a binary response (the xlsx) into a Buffer. */
const binary = (res: request.Response & { on: (e: string, cb: (c?: Buffer) => void) => void }, cb: (err: Error | null, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  res.on('data', (c?: Buffer) => { if (c) chunks.push(c); });
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

/** RFC 4180 CSV parser (quotes, doubled quotes, commas and line breaks inside quotes). */
function parseCsv(textIn: string): string[][] {
  const text = textIn.replace(/^﻿/, '');
  const rows: string[][] = []; let row: string[] = []; let cell = ''; let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 1; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\r' && text[i + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i += 1; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

beforeAll(async () => {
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
  adminToken = await signIn('10221', BOOTSTRAP_PASSWORD);
  roles = (await request(app).get(api('/roles')).set(auth(adminToken))).body.data;
  permissions = (await request(app).get(api('/roles/permissions')).set(auth(adminToken))).body.data
    .flatMap((g: { permissions: { id: number; code: string }[] }) => g.permissions);
});

afterAll(async () => { await closeDb?.(); });

/* ── 1. Format rules ────────────────────────────────────────────────────────── */

describe('GSTIN format rules', () => {
  it('computes the check character the GST system uses', () => {
    // A published example GSTIN, and the fixtures generated here.
    expect(validateGstin('27AAPFU0939F1ZV').valid).toBe(true);
    expect(gstinCheckCharacter('27AAPFU0939F1Z')).toBe('V');
    for (const g of [G_MH, G_GJ, G_RIGHTS, G_EXPORT]) expect(validateGstin(g).valid).toBe(true);
  });

  it('gives a reason a person can act on for each kind of wrong number', () => {
    const reason = (v: string) => { const c = validateGstin(v); return c.valid ? '' : c.reason; };
    expect(reason('')).toMatch(/Type the 15-character/);
    expect(reason('27AAPFU0939F1Z')).toMatch(/15 characters; this one has 14/);
    expect(reason('27AAPFU0939F1Z-')).toMatch(/only letters and digits/);
    expect(reason('00AAPFU0939F1ZV')).toMatch(/not a GST state code/);
    // One character changed: the check character no longer matches.
    expect(reason('27AAPFU0939F1ZW')).toMatch(/mistyped/);
    expect(reason('27AAPFV0939F1ZV')).toMatch(/mistyped/);
  });

  it('normalises case and whitespace before checking', () => {
    expect(normalizeGstin(' 27aapfu 0939f1zv\n')).toBe('27AAPFU0939F1ZV');
    expect(validateGstin(' 27aapfu0939f1zv ').valid).toBe(true);
  });

  it('accepts a special registration (a UN body UIN) and does not decode a PAN from it', () => {
    const uin = '0717UNO00157UNO';
    const c = validateGstin(uin);
    expect(c.valid && c.kind).toBe('SPECIAL');
    expect(GSTIN_REGEX.test(uin)).toBe(false);
    const s = parseGstinStructure(uin);
    expect(s.valid && s.pan).toBeNull();
    const regular = parseGstinStructure('27AAPFU0939F1ZV');
    expect(regular.valid && regular.pan).toBe('AAPFU0939F');
    // The register and its exports use the same rule: characters 3-12 only of a PAN-based number.
    expect(panOf(validateGstin('27AAPFU0939F1ZV'))).toBe('AAPFU0939F');
    expect(panOf(c)).toBeNull();
    expect(panOf(validateGstin('9917SGP29002OSR'))).toBeNull(); // OIDAR: '17SGP29002' is not a PAN
    expect(panOf(validateGstin('27AAPFU0939F1ZW'))).toBeNull(); // mistyped
    expect(regular.valid && regular.panEntityType).toBe('Partnership Firm / LLP');
    expect(regular.valid && regular.stateName).toBe('Maharashtra');
  });

  it('reads dates as the portal writes them and refuses impossible ones', () => {
    expect(toIsoDate('01/07/2017')).toBe('2017-07-01');
    expect(toIsoDate('1-7-2017')).toBe('2017-07-01');
    expect(toIsoDate('2017-07-01')).toBe('2017-07-01');
    expect(toIsoDate('')).toBeNull();
    expect(toIsoDate(null)).toBeNull();
    expect(toIsoDate('31/02/2026')).toBeUndefined();
    expect(toIsoDate('2026-13-01')).toBeUndefined();
    expect(toIsoDate('yesterday')).toBeUndefined();
  });
});

/* ── 2. Provider layer ──────────────────────────────────────────────────────── */

describe('the provider layer', () => {
  const fake = (lookup: GstinProvider['lookup']): GstinProvider => ({
    code: 'FAKE', name: 'Fake provider', automated: true, readiness: () => ({ ready: true, missing: [] }), lookup,
  });

  it('uses the official portal (manual only) unless a built-in connector is configured', async () => {
    expect(configuredProvider().provider.code).toBe('OFFICIAL_PORTAL');
    process.env.GST_API_PROVIDER = 'SOME_PAID_API';
    try {
      const c = configuredProvider();
      expect(c.provider).toBe(officialPortalProvider);
      expect(c.note).toMatch(/no connector/);
    } finally { delete process.env.GST_API_PROVIDER; }
    const out = await runLookup(officialPortalProvider, '27AAPFU0939F1ZV');
    expect(out.kind).toBe('MANUAL_ONLY');
  });

  it('passes on a found result with the fields it lacked, and a not-found', async () => {
    const found = await runLookup(fake(async () => ({ kind: 'FOUND', details: { legalName: 'X' }, missingFields: ['tradeName'] })), G_MH);
    expect(found).toEqual({ kind: 'FOUND', details: { legalName: 'X' }, missingFields: ['tradeName'] });
    const none = await runLookup(fake(async () => ({ kind: 'NOT_FOUND', message: 'No such GSTIN' })), G_MH);
    expect(none.kind).toBe('NOT_FOUND');
  });

  it('turns a failure and a hang into an outcome, never an exception', async () => {
    const failed = await runLookup(fake(async () => { throw new Error('socket hang up'); }), G_MH);
    expect(failed).toMatchObject({ kind: 'ERROR', code: 'SOURCE_UNAVAILABLE' });
    let aborted = false;
    const hung = await runLookup(fake((_g, signal) => new Promise(() => { signal.addEventListener('abort', () => { aborted = true; }); })), G_MH, 50);
    expect(hung).toMatchObject({ kind: 'ERROR', code: 'TIMEOUT' });
    expect(aborted).toBe(true);
  });
});

/* ── 3. Lookup ──────────────────────────────────────────────────────────────── */

describe('GET /gstin/lookup/:gstin', () => {
  it('refuses a malformed number with the reason, as 422', async () => {
    const res = await request(app).get(api('/gstin/lookup/INVALID123')).set(auth(adminToken));
    expect(res.status).toBe(422);
    expect(res.body.success).toBe(false);
    expect(res.body.error.message).toMatch(/Invalid GSTIN format\. A GSTIN has 15 characters/);
    const typo = await request(app).get(api(`/gstin/lookup/${G_MH.slice(0, 14)}${G_MH[14] === 'A' ? 'B' : 'A'}`)).set(auth(adminToken));
    expect(typo.status).toBe(422);
    expect(typo.body.error.message).toMatch(/mistyped/);
  });

  it('says the format is valid but registration is not verified, and names the manual source', async () => {
    const res = await request(app).get(api(`/gstin/lookup/${G_GJ.toLowerCase()}`)).set(auth(adminToken));
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.gstin).toBe(G_GJ);
    expect(d.formatValid).toBe(true);
    expect(d.formatNote).toMatch(/does not show that it is registered/);
    expect(d.structure).toMatchObject({ kind: 'REGULAR', stateCode: '24', stateName: 'Gujarat', panEntityType: 'Partnership Firm / LLP' });
    expect(d.verification).toMatchObject({ provider: 'OFFICIAL_PORTAL', automated: false, outcome: { kind: 'MANUAL_ONLY' } });
    expect(d.officialPortal.searchUrl).toBe('https://services.gst.gov.in/services/searchtp/');
    expect(d.sourceConfig.automatedLookupAvailable).toBe(false);
    expect(d.savedRecord).toBeNull();
  });
});

/* ── 4. Save, update, retrieve ──────────────────────────────────────────────── */

describe('POST /gstin/records', () => {
  let recordId = 0;

  it('saves a new record with every field, readable back from the database', async () => {
    const res = await request(app).post(api('/gstin/records')).set(auth(adminToken)).send(fullRecord(G_MH.toLowerCase()));
    expect(res.status).toBe(201);
    const d = res.body.data;
    recordId = d.id;
    expect(d.outcome).toBe('CREATED');
    expect(d).toMatchObject({
      gstin: G_MH, legalName: 'ACME ELECTRICALS PRIVATE LIMITED', status: 'ACTIVE', registrationDate: '2017-07-01',
      aadhaarAuthenticated: 'YES', ekycVerified: 'NO', sourceProvider: 'OFFICIAL_PORTAL', gstinState: 'Maharashtra', kind: 'REGULAR',
    });
    expect(d.natureOfBusiness).toEqual(['Manufacturer', 'Wholesale Business']); // repeated entry kept once
    expect(d.stateJurisdiction).toEqual({ state: 'Maharashtra', division: 'Pune Division III', range: 'Range II', unitGhatak: 'Ghatak 12' });
    expect(d.centralJurisdiction.commissionerate).toBe('Pune-I');
    expect(d.additionalAddresses).toHaveLength(2);
    expect(d.lookupTimestamp).toBeTruthy();
    expect(d.createdByName).toBeTruthy();

    // Persisted: the row itself, and a fresh read through the API (as after a page refresh).
    const [row] = await query<Record<string, unknown>>(`SELECT * FROM gstin_lookup_records WHERE gstin = $1`, [G_MH]);
    expect(row!.legal_name).toBe('ACME ELECTRICALS PRIVATE LIMITED');
    expect(row!.raw_response).toBeNull();
    const again = await request(app).get(api(`/gstin/records/${recordId}`)).set(auth(adminToken));
    expect(again.status).toBe(200);
    expect(again.body.data.additionalAddresses[0]).toMatchObject({ building: 'Unit 2', city: 'Chakan', pincode: '410501' });
    const audit = await query<{ action: string; message: string }>(
      `SELECT action, message FROM audit_logs WHERE entity = 'gstin_record' AND entity_id = $1 ORDER BY id`, [String(recordId)]);
    expect(audit.map((a) => a.action)).toEqual(['CREATE']);
  });

  it('invents nothing the user did not enter', async () => {
    const g = makeGstin('33', 9);
    const missingStatus = await request(app).post(api('/gstin/records')).set(auth(adminToken)).send({ gstin: g, legalName: 'NO STATUS LTD' });
    expect(missingStatus.status).toBe(422);
    expect(JSON.stringify(missingStatus.body)).toMatch(/status/i);

    const res = await request(app).post(api('/gstin/records')).set(auth(adminToken)).send({ gstin: g, legalName: 'MINIMAL LTD', status: 'ACTIVE' });
    expect(res.status).toBe(201);
    const d = res.body.data;
    expect(d.taxpayerType).toBe('');
    expect(d.aadhaarAuthenticated).toBe('NOT_AVAILABLE');
    expect(d.ekycVerified).toBe('NOT_AVAILABLE');
    expect(d.centralJurisdiction).toEqual({});
    expect(d.registrationDate).toBeNull();
  });

  it('refuses impossible values with the field named', async () => {
    const base = { ...fullRecord(makeGstin('27', 10)), legalName: 'BAD DATES LTD' };
    for (const [patch, field] of [
      [{ registrationDate: '31/02/2020' }, 'registrationDate'],
      [{ loaLopFrom: '2026-05-01', loaLopTo: '2026-04-01' }, 'loaLopTo'],
      [{ principalAddress: { pincode: '41102' } }, 'pincode'],
      [{ status: 'MAYBE' }, 'status'],
      [{ aadhaarAuthenticated: 'PERHAPS' }, 'aadhaarAuthenticated'],
      [{ gstin: '27AAPFU0939F1ZW' }, 'gstin'],
    ] as const) {
      const res = await request(app).post(api('/gstin/records')).set(auth(adminToken)).send({ ...base, ...patch });
      expect(res.status, JSON.stringify(patch)).toBe(422);
      expect(JSON.stringify(res.body.error), JSON.stringify(patch)).toContain(field);
    }
  });

  it('a second save of the same GSTIN updates the one row; blanks keep the saved values (merge)', async () => {
    const res = await request(app).post(api('/gstin/records')).set(auth(adminToken)).send({
      gstin: G_MH, legalName: 'ACME ELECTRICALS PRIVATE LIMITED (UPDATED)', tradeName: 'ACME PRO ELECTRICALS', status: 'ACTIVE',
      aadhaarAuthenticated: 'NOT_AVAILABLE', principalAddress: { city: '' },
    });
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.outcome).toBe('UPDATED');
    expect(d.changedFields.sort()).toEqual(['legalName', 'tradeName']);
    expect(d.legalName).toBe('ACME ELECTRICALS PRIVATE LIMITED (UPDATED)');
    expect(d.aadhaarAuthenticated).toBe('YES');
    expect(d.principalAddress.city).toBe('Pune');
    expect(d.stateJurisdiction.division).toBe('Pune Division III');
    expect(d.additionalAddresses).toHaveLength(2);
    const [{ c }] = await query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM gstin_lookup_records WHERE gstin = $1`, [G_MH]);
    expect(c).toBe('1');

    const unchanged = await request(app).post(api('/gstin/records')).set(auth(adminToken))
      .send({ gstin: G_MH, legalName: 'ACME ELECTRICALS PRIVATE LIMITED (UPDATED)', status: 'ACTIVE' });
    expect(unchanged.body.data.outcome).toBe('UNCHANGED');
    expect(new Date(unchanged.body.data.lookupTimestamp).getTime()).toBeGreaterThanOrEqual(new Date(d.lookupTimestamp).getTime());
  });

  it('the edit form replaces the record (a cleared field is cleared) and a stale form is refused', async () => {
    const current = (await request(app).get(api(`/gstin/records/${recordId}`)).set(auth(adminToken))).body.data;
    const edited = {
      ...fullRecord(G_MH), legalName: current.legalName, tradeName: '', status: 'CANCELLED', cancellationDate: '2026-03-31',
      additionalAddresses: [], replace: true, expectedUpdatedAt: current.updatedAt,
    };
    const res = await request(app).post(api('/gstin/records')).set(auth(adminToken)).send(edited);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ tradeName: '', status: 'CANCELLED', cancellationDate: '2026-03-31' });
    expect(res.body.data.additionalAddresses).toEqual([]);

    // The same form sent again carries the old updatedAt: someone (this save) changed it since.
    const stale = await request(app).post(api('/gstin/records')).set(auth(adminToken)).send({ ...edited, status: 'ACTIVE' });
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toMatch(/changed by .* after you opened it/);
    const [row] = await query<{ status: string }>(`SELECT status FROM gstin_lookup_records WHERE gstin = $1`, [G_MH]);
    expect(row!.status).toBe('CANCELLED');

    const audit = await query<{ action: string; before_data: Record<string, unknown> | string; after_data: Record<string, unknown> | string }>(
      `SELECT action, before_data, after_data FROM audit_logs WHERE entity = 'gstin_record' AND entity_id = $1 ORDER BY id`, [String(recordId)]);
    expect(audit.map((a) => a.action)).toEqual(['CREATE', 'UPDATE', 'UPDATE', 'UPDATE']);
    const last = audit[audit.length - 1]!;
    const before = typeof last.before_data === 'string' ? JSON.parse(last.before_data) : last.before_data;
    const after = typeof last.after_data === 'string' ? JSON.parse(last.after_data) : last.after_data;
    expect(before).toMatchObject({ status: 'ACTIVE', tradeName: 'ACME PRO ELECTRICALS' });
    expect(after).toMatchObject({ status: 'CANCELLED', tradeName: '' });
  });

  it('a lookup never changes a saved record, also when it fails', async () => {
    const before = (await request(app).get(api(`/gstin/records/${recordId}`)).set(auth(adminToken))).body.data;
    expect((await request(app).get(api('/gstin/lookup/27XXXX')).set(auth(adminToken))).status).toBe(422);
    const ok = await request(app).get(api(`/gstin/lookup/${G_MH}`)).set(auth(adminToken));
    expect(ok.body.data.savedRecord.updatedAt).toBe(before.updatedAt);
    const after = (await request(app).get(api(`/gstin/records/${recordId}`)).set(auth(adminToken))).body.data;
    expect(after).toEqual(before);
  });
});

/* ── 5. Rights ──────────────────────────────────────────────────────────────── */

describe('rights', () => {
  it('a view right reads, but cannot save or export', async () => {
    const token = await userWith(['supplier.view'], 'VIEW');
    expect((await request(app).get(api(`/gstin/lookup/${G_RIGHTS}`)).set(auth(token))).status).toBe(200);
    expect((await request(app).get(api('/gstin/records')).set(auth(token))).status).toBe(200);
    expect((await request(app).post(api('/gstin/records')).set(auth(token)).send(fullRecord(G_RIGHTS))).status).toBe(403);
    expect((await request(app).get(api('/gstin/export?format=csv')).set(auth(token))).status).toBe(403);
    expect((await query(`SELECT 1 FROM gstin_lookup_records WHERE gstin = $1`, [G_RIGHTS])).length).toBe(0);
  });

  it('supplier.create adds a GSTIN but only supplier.edit changes a saved one', async () => {
    const creator = await userWith(['supplier.view', 'supplier.create'], 'CREATE');
    expect((await request(app).post(api('/gstin/records')).set(auth(creator)).send(fullRecord(G_RIGHTS))).status).toBe(201);
    const update = await request(app).post(api('/gstin/records')).set(auth(creator)).send({ ...fullRecord(G_RIGHTS), legalName: 'CHANGED BY CREATOR' });
    expect(update.status).toBe(403);
    expect(update.body.error.message).toMatch(/supplier\.edit/);
    const editor = await userWith(['supplier.view', 'supplier.edit'], 'EDIT');
    expect((await request(app).post(api('/gstin/records')).set(auth(editor)).send({ ...fullRecord(G_RIGHTS), legalName: 'CHANGED BY EDITOR' })).status).toBe(200);
    expect((await request(app).post(api('/gstin/records')).set(auth(editor)).send(fullRecord(makeGstin('29', 11)))).status).toBe(403);
  });

  it('no right at all is refused, and no sign-in is refused', async () => {
    const token = await userWith(['dashboard.view'], 'NONE');
    expect((await request(app).get(api('/gstin/records')).set(auth(token))).status).toBe(403);
    expect((await request(app).get(api('/gstin/records'))).status).toBe(401);
  });
});

/* ── 6. Register search and filters ─────────────────────────────────────────── */

describe('GET /gstin/records', () => {
  beforeAll(async () => {
    const res = await request(app).post(api('/gstin/records')).set(auth(adminToken)).send({
      gstin: G_GJ, legalName: `GUJARAT WIRES AND CABLES LLP ${RUN}`, tradeName: `GUJARAT WIRES ${RUN}`, status: 'SUSPENDED',
      principalAddress: { city: 'Vadodara', pincode: '390010' }, sourceProvider: 'MANUAL_ENTRY',
    });
    expect(res.status).toBe(201);
  });

  it('searches GSTIN, legal name and trade name', async () => {
    for (const term of [G_GJ.slice(2, 10), `GUJARAT WIRES AND CABLES LLP ${RUN}`, `wires ${RUN.toLowerCase()}`]) {
      const res = await request(app).get(api(`/gstin/records?search=${encodeURIComponent(term)}`)).set(auth(adminToken));
      expect(res.status).toBe(200);
      expect(res.body.data.map((r: { gstin: string }) => r.gstin), term).toEqual([G_GJ]);
    }
    const one = await request(app).get(api(`/gstin/records?search=${G_GJ}`)).set(auth(adminToken));
    expect(one.body.data[0].pan).toBe(G_GJ.slice(2, 12));
  });

  it('filters by status, and by state from the GSTIN even when no address state was saved', async () => {
    const byStatus = await request(app).get(api(`/gstin/records?status=suspended&search=${RUN}`)).set(auth(adminToken));
    expect(byStatus.body.data.map((r: { gstin: string }) => r.gstin)).toEqual([G_GJ]);
    for (const state of ['Gujarat', '24', 'gujar']) {
      const res = await request(app).get(api(`/gstin/records?state=${state}&pageSize=100`)).set(auth(adminToken));
      const gstins = res.body.data.map((r: { gstin: string }) => r.gstin);
      expect(gstins, state).toContain(G_GJ);
      expect(gstins.every((g: string) => g.startsWith('24')), state).toBe(true);
    }
    expect((await request(app).get(api('/gstin/records?status=MAYBE')).set(auth(adminToken))).status).toBe(422);
  });

  it('pages the register', async () => {
    const res = await request(app).get(api('/gstin/records?page=1&pageSize=5')).set(auth(adminToken));
    expect(res.status).toBe(200);
    expect(res.body.meta).toMatchObject({ page: 1, pageSize: 5 });
    expect(res.body.meta.total).toBeGreaterThanOrEqual(3);
  });
});

/* ── 7. Export ──────────────────────────────────────────────────────────────── */

describe('GET /gstin/export', () => {
  const tricky = {
    ...fullRecord(G_EXPORT),
    legalName: `=HYPERLINK("x") "QUOTED", TRADERS ${RUN}`,
    tradeName: 'Line one\nline two',
    additionalTradeNames: ['+FORMULA', '@ALSO'],
    additionalAddresses: [{ fullAddress: 'Shed 1, Okhla, Delhi 110020' }, { fullAddress: 'Shed 2, Narela, Delhi 110040' }, { city: 'Bawana' }],
  };
  let auditFloor = 0;
  beforeAll(async () => {
    // The database is shared with earlier runs: only audit rows written from here on count.
    auditFloor = Number((await query<{ m: string }>(`SELECT COALESCE(MAX(id), 0)::text AS m FROM audit_logs`))[0]!.m);
    expect((await request(app).post(api('/gstin/records')).set(auth(adminToken)).send(tricky)).status).toBe(201);
  });

  it('CSV: one row per GSTIN, every column, quoted and formula-safe, matching the saved rows', async () => {
    const res = await request(app).get(api(`/gstin/export?format=csv&search=${RUN}`)).set(auth(adminToken));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toMatch(/zolex-gstin-register-.*\.csv/);
    expect(res.text.charCodeAt(0)).toBe(0xfeff);
    const rows = parseCsv(res.text).filter((r) => r.length > 1);
    const [header, ...data] = rows;
    expect(header!.slice(0, 5)).toEqual(['GSTIN/UIN', 'Registration Kind', 'State (from GSTIN)', 'PAN (from GSTIN)', 'Legal Name of Business']);
    expect(header).toContain('Additional Places of Business');
    expect(header).toContain('Last Updated (IST)');
    expect(new Set(data.map((r) => r[0])).size).toBe(data.length); // no duplicate GSTIN rows
    const saved = await query<{ gstin: string }>(`SELECT gstin FROM gstin_lookup_records WHERE legal_name ILIKE $1 OR trade_name ILIKE $1 OR gstin ILIKE $1`, [`%${RUN}%`]);
    expect(data.map((r) => r[0]).sort()).toEqual(saved.map((s) => s.gstin).sort());
    const col = (name: string) => header!.indexOf(name);
    const row = data.find((r) => r[0] === G_EXPORT)!;
    expect(row[col('Legal Name of Business')]).toBe(`'=HYPERLINK("x") "QUOTED", TRADERS ${RUN}`);
    expect(row[col('PAN (from GSTIN)')]).toBe(G_EXPORT.slice(2, 12));
    expect(row[col('Trade Name')]).toBe('Line one\nline two');
    expect(row[col('Additional Trade Names')]).toBe("'+FORMULA; @ALSO");
    expect(row[col('Additional Places of Business (count)')]).toBe('3');
    expect(row[col('Additional Places of Business')]).toContain('2) Shed 2, Narela, Delhi 110040');
    expect(row[col('Effective Date of Registration')]).toBe('2017-07-01');
    expect(row[col('Aadhaar Authenticated')]).toBe('Yes');
    expect(row[col('Central Jurisdiction: Commissionerate')]).toBe('Pune-I');
  });

  it('Excel: the register, every additional place on its own sheet, real dates, and the filter recorded', async () => {
    const res = await request(app).get(api(`/gstin/export?format=xlsx&search=${RUN}`)).set(auth(adminToken)).buffer(true).parse(binary as never);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('openxmlformats');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body as Buffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Taxpayer Register', 'Additional Business Places', 'Goods and Services', 'About this export']);
    const reg = wb.getWorksheet('Taxpayer Register')!;
    const headers = (reg.getRow(1).values as unknown[]).slice(1);
    const gstins: string[] = [];
    reg.eachRow((r, n) => { if (n > 1) gstins.push(String(r.getCell(1).value)); });
    const saved = await query<{ gstin: string; places: number }>(
      `SELECT gstin, jsonb_array_length(additional_addresses) AS places FROM gstin_lookup_records WHERE legal_name ILIKE $1 OR trade_name ILIKE $1 OR gstin ILIKE $1`, [`%${RUN}%`]);
    expect(gstins.sort()).toEqual(saved.map((s) => s.gstin).sort());
    const exportRow = reg.getRow(gstins.indexOf(G_EXPORT) + 2);
    const dateCell = exportRow.getCell(headers.indexOf('Effective Date of Registration') + 1).value;
    expect(dateCell instanceof Date && (dateCell as Date).toISOString().slice(0, 10)).toBe('2017-07-01');
    expect(String(exportRow.getCell(headers.indexOf('Legal Name of Business') + 1).value)).toMatch(/^'=HYPERLINK/);
    expect(exportRow.getCell(headers.indexOf('PAN (from GSTIN)') + 1).value).toBe(G_EXPORT.slice(2, 12));
    const places = wb.getWorksheet('Additional Business Places')!;
    expect(places.rowCount - 1).toBe(saved.reduce((n, s) => n + Number(s.places), 0));
    const about = wb.getWorksheet('About this export')!;
    expect(String(about.getRow(2).getCell(2).value)).toContain(`Search: "${RUN}"`);
  });

  it('every export is audited with what it held', async () => {
    const rows = await query<{ message: string }>(
      `SELECT message FROM audit_logs WHERE entity = 'gstin_record' AND action = 'EXPORT' AND id > $1 ORDER BY id`, [auditFloor]);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.message).toMatch(/Exported 2 record\(s\) and 3 additional place\(s\) as CSV\. Search: ".+"/);
    expect(rows[1]!.message).toMatch(/Exported 2 record\(s\) and 3 additional place\(s\) as XLSX/);
  });
});
