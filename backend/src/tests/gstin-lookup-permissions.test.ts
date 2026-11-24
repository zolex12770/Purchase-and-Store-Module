/**
 * Who may send a GSTIN search to the automatic provider (GET /gstin/lookup/:gstin).
 *
 * A provider search can be charged per lookup, and every role holds one of the view rights that
 * open the lookup (supplier, item, PO, GRN or requisition view). So only users who can add or edit
 * suppliers, and administrators, reach the provider; any other view right gets the format check
 * and the saved register record, with an outcome saying who can look it up, and nothing is sent
 * to the provider — no sign-in, no search. A fake provider on 127.0.0.1 (the Sandbox contract, as
 * in gstin-provider.test.ts) counts every request it receives.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

import { gstinCheckCharacter } from '../modules/gstin/gstin.js';
import { clearSandboxToken } from '../modules/gstin/providers/sandbox.js';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const SAMPLES = JSON.parse(fs.readFileSync(new URL('./fixtures/gstin-provider-samples.json', import.meta.url), 'utf8')) as {
  sandbox: Record<string, { http: number; body: Json }>;
};

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const RUN = Array.from({ length: 5 }, () => LETTERS[crypto.randomInt(26)]).join('');
function makeGstin(state: string, n: number): string {
  const first14 = `${state}${RUN.slice(0, 3)}C${RUN[3]}${String(1000 + n).slice(-4)}${LETTERS[(n * 7) % 26]}1Z`;
  return first14 + gstinCheckCharacter(first14);
}
const G_SAVED = makeGstin('27', 1);
const G_NEW = makeGstin('24', 2);

/* ── The fake provider: counts every request; signs in and answers searches like Sandbox ─────── */

const SECRET = 'secret_live_fixture';
const fake = { port: 0, requests: 0, searches: 0, token: '' };
let server: http.Server;

async function startFakeProvider() {
  server = http.createServer((req, res) => {
    fake.requests += 1;
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const reply = (status: number, body: unknown) => {
        res.statusCode = status;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(body));
      };
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/authenticate') {
        if (req.headers['x-api-secret'] !== SECRET || !req.headers['x-api-key']) return reply(401, { code: 401, message: 'Unauthorized' });
        fake.token = `sbx-token-${fake.requests}`;
        return reply(200, { code: 200, data: { access_token: fake.token }, timestamp: Date.now(), transaction_id: `auth-${fake.requests}` });
      }
      if (req.method === 'POST' && url.pathname === '/gst/compliance/public/gstin/search') {
        fake.searches += 1;
        if (req.headers.authorization !== fake.token) return reply(403, { code: 403, message: 'Forbidden' });
        const gstin = String((JSON.parse(raw || '{}') as { gstin?: string }).gstin ?? '');
        const body = JSON.parse(JSON.stringify(SAMPLES.sandbox['200 SEZ']!.body)) as Json;
        body.data.data.gstin = gstin;
        body.transaction_id = `txn-${gstin}-${fake.searches}`;
        return reply(200, body);
      }
      reply(404, { message: 'no such route on the fake provider' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.port = (server.address() as AddressInfo).port;
}

const PROVIDER_ENV = ['GST_API_PROVIDER', 'SANDBOX_BASE_URL', 'SANDBOX_API_KEY', 'SANDBOX_API_SECRET',
  'CLEARTAX_BASE_URL', 'CLEARTAX_TAXABLE_ENTITY_ID', 'CLEARTAX_CLIENT_SECRET', 'CLEARTAX_AUTH_TOKEN', 'GST_API_TIMEOUT_MS'];
/** No provider at all; the settings come only from the environment set here (a file that never exists). */
function resetProviderEnv() {
  for (const k of PROVIDER_ENV) delete process.env[k];
  process.env.GST_PROVIDER_SETTINGS_FILE = path.join(os.tmpdir(), `gstin-no-settings-permissions-${RUN}.env`);
  clearSandboxToken();
}
function useSandbox() {
  resetProviderEnv();
  Object.assign(process.env, {
    GST_API_PROVIDER: 'SANDBOX', SANDBOX_BASE_URL: `http://127.0.0.1:${fake.port}`, SANDBOX_API_KEY: 'key_live_fixture', SANDBOX_API_SECRET: SECRET,
  });
}
resetProviderEnv();

/* ── App, database and users ───────────────────────────────────────────────────────────────── */

let app: Express;
let closeDb: () => Promise<void>;
let adminToken = '';
let roles: { id: number; code: string }[] = [];
let permissions: { id: number; code: string }[] = [];
const tokens: Record<string, string> = {};

const PASSWORD = 'Secur@Test2026';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const api = (p: string) => `/api/v1${p}`;

async function signIn(employeeId: string, password = PASSWORD): Promise<string> {
  const res = await request(app).post(api('/auth/login')).send({ employeeId, password });
  expect(res.status).toBe(200);
  return res.body.data.accessToken as string;
}

/** A user holding exactly the given role (a built-in one by its code, or a new one with these rights). */
async function userWith(tag: string, role: { code: string } | { permissionCodes: string[] }): Promise<string> {
  let roleId: number;
  if ('code' in role) {
    roleId = roles.find((r) => r.code === role.code)!.id;
  } else {
    const made = await request(app).post(api('/roles')).set(auth(adminToken)).send({
      code: `T_GSTLP_${tag}_${RUN}`, name: `GSTIN lookup ${tag} ${RUN}`,
      permissionIds: role.permissionCodes.map((c) => permissions.find((p) => p.code === c)!.id),
    });
    expect(made.status).toBe(201);
    roleId = made.body.data.id as number;
  }
  const employeeId = `TGLP${tag}${RUN}`.slice(0, 20);
  const user = await request(app).post(api('/users')).set(auth(adminToken)).send({
    employeeId, employeeName: `GSTIN lookup ${tag}`, designation: 'test', password: PASSWORD,
    mustChangePassword: false, roleIds: [roleId],
  });
  expect(user.status).toBe(201);
  return signIn(employeeId);
}

beforeAll(async () => {
  await startFakeProvider();
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const { createApp } = await import('../app.js');
  ensureStorageDirs();
  await getDatabase();
  closeDb = closeDatabase;
  await runMigrations({ silent: true });
  await seedSystem();
  app = createApp();
  adminToken = await signIn('10221', 'Admin@12345');
  roles = (await request(app).get(api('/roles')).set(auth(adminToken))).body.data;
  permissions = (await request(app).get(api('/roles/permissions')).set(auth(adminToken))).body.data
    .flatMap((g: { permissions: { id: number; code: string }[] }) => g.permissions);

  tokens.viewer = await userWith('VIEWER', { code: 'VIEWER' });
  tokens.allViews = await userWith('VIEWS', { permissionCodes: ['supplier.view', 'item.view', 'po.view', 'grn.view', 'requisition.view'] });
  tokens.creator = await userWith('CREATE', { permissionCodes: ['supplier.view', 'supplier.create'] });
  tokens.editor = await userWith('EDIT', { permissionCodes: ['supplier.view', 'supplier.edit'] });
  tokens.sysadmin = await userWith('SYSADM', { permissionCodes: ['supplier.view', 'system.admin'] });
  tokens.admin = adminToken;

  // A record already in the register, typed in from the portal (no provider involved).
  const saved = await request(app).post(api('/gstin/records')).set(auth(adminToken))
    .send({ gstin: G_SAVED, legalName: `SAVED TRADERS ${RUN}`, status: 'Active', sourceProvider: 'OFFICIAL_PORTAL' });
  expect(saved.status).toBe(201);
}, 180_000);

afterAll(async () => {
  resetProviderEnv();
  await new Promise((r) => server?.close(r));
  await closeDb?.();
});

describe('GET /gstin/lookup: who reaches the automatic provider', () => {
  beforeEach(() => useSandbox());

  it('a view-only user never reaches the provider, and still gets the format check and the saved record', async () => {
    for (const who of ['viewer', 'allViews']) {
      const before = fake.requests;
      const res = await request(app).get(api(`/gstin/lookup/${G_SAVED}`)).set(auth(tokens[who]!));
      expect(res.status, who).toBe(200);
      expect(fake.requests, `${who}: nothing sent to the provider`).toBe(before);
      const d = res.body.data as Json;
      expect(d.formatValid, who).toBe(true);
      expect(d.formatNote, who).toMatch(/does not show that it is registered or active/);
      expect(d.structure, who).toMatchObject({ stateCode: '27', pan: G_SAVED.slice(2, 12) });
      expect(d.savedRecord, who).toMatchObject({ gstin: G_SAVED, legalName: `SAVED TRADERS ${RUN}` });
      expect(d.verification.outcome, who).toEqual({ kind: 'NOT_PERMITTED', message: expect.stringMatching(/users who can add or edit suppliers/) });
      expect(d.verification.outcome.message, who).toMatch(/nothing was fetched and no lookup was charged/);
      expect(d.verification.outcome, who).not.toHaveProperty('lookupId');
      // They cannot save a record, so they are not told to enter one.
      expect(d.officialPortal.instructions, who).not.toMatch(/Enter details manually/);
    }
    // A GSTIN not in the register: the same, with no saved record.
    const before = fake.requests;
    const res = await request(app).get(api(`/gstin/lookup/${G_NEW}`)).set(auth(tokens.viewer!));
    expect(res.status).toBe(200);
    expect(fake.requests).toBe(before);
    expect(res.body.data.savedRecord).toBeNull();
    expect(res.body.data.verification.outcome.kind).toBe('NOT_PERMITTED');
  });

  it('users who can add or edit suppliers, and administrators, still fetch from the provider', async () => {
    for (const who of ['creator', 'editor', 'sysadmin', 'admin']) {
      const searches = fake.searches;
      const res = await request(app).get(api(`/gstin/lookup/${G_NEW}`)).set(auth(tokens[who]!));
      expect(res.status, who).toBe(200);
      expect(fake.searches, who).toBe(searches + 1);
      const d = res.body.data as Json;
      expect(d.verification.outcome, who).toMatchObject({ kind: 'FOUND', testData: false, details: { status: 'ACTIVE' } });
      expect(d.verification.outcome.lookupId, who).toMatch(/^[0-9a-f-]{36}$/);
      expect(d.formatNote, who).not.toMatch(/does not show that it is registered/);
    }
  });

  it('with no provider connected, a view-only user is told so as before, and nothing is sent anywhere', async () => {
    resetProviderEnv();
    const before = fake.requests;
    const res = await request(app).get(api(`/gstin/lookup/${G_SAVED}`)).set(auth(tokens.viewer!));
    expect(res.status).toBe(200);
    expect(fake.requests).toBe(before);
    expect(res.body.data.verification.outcome.kind).toBe('MANUAL_ONLY');
    expect(res.body.data.savedRecord).toMatchObject({ gstin: G_SAVED });
  });
});
