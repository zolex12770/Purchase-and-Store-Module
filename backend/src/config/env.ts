/**
 * Environment configuration — validated once, fail-fast (SRS §27).
 *
 * Nothing in the application reads `process.env` directly; everything imports `env`
 * from here so that a missing or malformed value is caught at boot, not at 3am.
 */
import 'dotenv/config';
import { z } from 'zod';
import crypto from 'node:crypto';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : v === 'true' || v === '1'));

const int = (def: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : Number(v)))
    .pipe(z.number().int());

const NAMED_RANGES = new Set(['loopback', 'linklocal', 'uniquelocal']);

/** One entry of a TRUST_PROXY list: a named range, an address, or address/prefix-length. */
function isProxyEntry(entry: string): boolean {
  if (NAMED_RANGES.has(entry)) return true;
  const [address = '', prefix, ...extra] = entry.split('/');
  const family = net.isIP(address);
  if (family === 0 || extra.length > 0) return false;
  return prefix === undefined || (/^\d+$/.test(prefix) && Number(prefix) >= 1 && Number(prefix) <= (family === 4 ? 32 : 128));
}

/**
 * TRUST_PROXY → Express `trust proxy`: who may name the client's address in
 * X-Forwarded-For. `req.ip` keys the sign-in rate limit and is what audit and
 * session rows record, so this must name exactly the proxies in front of the API.
 *
 *   (unset)  loopback. The pm2 host: its only proxy is the vite server on the same
 *            machine (8080, xfwd on both /api entries), and a LAN client calling
 *            the API port directly is keyed on its own address whatever it sends.
 *   1, 2, …  that many hops, whoever they are: only where nothing else can reach
 *            the API port. deploy/docker-compose.yml sets 1 — its nginx connects
 *            from the compose network, so under loopback every user would share
 *            nginx's address, and 20 mistyped passwords anywhere would close
 *            sign-in for the whole site for 15 minutes.
 *   a list   comma-separated addresses, CIDR subnets, loopback, linklocal,
 *            uniquelocal. Not uniquelocal on the pm2 host: the office LAN
 *            (172.16.18.x) is itself inside 172.16.0.0/12.
 *   false    no proxy: every request is keyed on its own connection.
 *
 * `true` (every hop) is refused: the left-most X-Forwarded-For entry, which the
 * client writes, would become its address. Production's old `1` gave a client
 * calling 4001 directly the same power: a fresh rate-limit bucket per request,
 * shown on staging.
 */
const trustProxy = z
  .string()
  .optional()
  .transform((v, ctx): boolean | number | string => {
    const value = (v ?? '').trim().toLowerCase();
    if (value === '') return 'loopback';
    if (value === 'false') return false;
    if (/^\d+$/.test(value)) return Number(value);
    if (value === 'true') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'true lets any client name its own address; give the number of proxies or their addresses.',
      });
      return z.NEVER;
    }
    const entries = value.split(',').map((e) => e.trim());
    const bad = entries.find((e) => !isProxyEntry(e));
    if (bad !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `"${bad}" is not an address, a CIDR subnet, loopback, linklocal or uniquelocal.`,
      });
      return z.NEVER;
    }
    return entries.join(',');
  });

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: int(4000),
  // p2-sec: the address to listen on. Unset (the default) listens on every interface, as before;
  // 127.0.0.1 keeps an isolated bench reachable from this machine only.
  HOST: z.string().trim().optional()
    .transform((v) => (v ? v : undefined))
    .refine((v) => v === undefined || /^[A-Za-z0-9.:%-]+$/.test(v), { message: 'HOST must be an address or host name, such as 127.0.0.1' }),
  FRONTEND_URL: z.string().default('http://localhost:5173'),

  ZOLEX_DATA_ROOT: z.string().optional(),

  DB_DRIVER: z.enum(['pglite', 'pg']).default('pglite'),
  DATABASE_URL: z.string().optional(),
  DB_POOL_MAX: int(10),

  AUTH_SECRET: z.string().optional(),
  AUTH_REFRESH_SECRET: z.string().optional(),
  ACCESS_TOKEN_TTL: z.string().default('8h'),
  REFRESH_TOKEN_TTL_DAYS: int(30),
  BCRYPT_ROUNDS: int(12),
  MAX_FAILED_LOGINS: int(5),
  ACCOUNT_LOCK_MINUTES: int(15),
  // p2-auth: key material for the AES-256-GCM encryption of TOTP secrets (auth/totp.ts). Optional:
  // unset, a key is derived from AUTH_REFRESH_SECRET. Changing whichever is in use makes every
  // enrolled authenticator unreadable, so those users must enrol again.
  TWO_FACTOR_ENC_KEY: z.string().optional(),

  GOOGLE_SHEET_ID: z.string().default('1Dyj3Ws9gyR2zOe6p6RafQrKUFyLKIFN5h-3XDe9KD9I'),
  GOOGLE_SERVICE_ACCOUNT_KEY_FILE: z.string().optional(),
  GOOGLE_API_KEY: z.string().optional(),
  GOOGLE_SYNC_INTERVAL_MINUTES: int(15),
  // Minutes between automatic inventory syncs: only the first value of the setting
  // inventory_sync.interval_minutes (seeded from it), which rules once it exists. The
  // setting's bounds apply, 10 to 240 (modules/inventory/scheduler.ts); any other number is 30.
  INVENTORY_SYNC_INTERVAL_MINUTES: int(30).transform((n) => (n >= 10 && n <= 240 ? n : 30)),
  // The SQL -> Sheets REPLICA spreadsheet — a different document from
  // GOOGLE_SHEET_ID above, which is the hand-maintained master-data source the
  // one-way Sheets -> SQL sync reads. Keeping them separate is deliberate: the
  // replica is machine-owned (tabs created and rewritten by the exporter) and
  // must never overwrite the human-curated inbound sheet. Both spellings of the
  // name are accepted so an existing .env keeps working.
  GOOGLE_SHEETS_DATABASE_SPREADSHEET_ID: z.string().optional(),
  GOOGLE_SHEETS_Database_SPREADSHEET_ID: z.string().optional(),
  GOOGLE_SHEETS_SYNC_ENABLED: z.enum(['true', 'false']).default('true'),
  // p3-invsheet: the ERP-owned "Inventory Database" spreadsheet (modules/inventory-db), written
  // in the format of the five inventory workbooks. OFF unless both are set. The key is
  // GOOGLE_INV_DB_KEY_FILE when named (an isolated bench names only this one, so no other
  // module can reach Google), else GOOGLE_SERVICE_ACCOUNT_KEY_FILE.
  GOOGLE_INV_DB_SPREADSHEET_ID: z.string().optional(),
  GOOGLE_INV_DB_SYNC_ENABLED: z.enum(['true', 'false']).default('false'),
  GOOGLE_INV_DB_KEY_FILE: z.string().optional(),
  GOOGLE_INV_DB_INTERVAL_MINUTES: int(10).transform((n) => (n >= 2 && n <= 240 ? n : 10)),

  RATE_LIMIT_WINDOW_MINUTES: int(15),
  RATE_LIMIT_MAX: int(1000),
  AUTH_RATE_LIMIT_MAX: int(20),
  TRUST_PROXY: trustProxy,
  MAX_UPLOAD_MB: int(15),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
  SEED_DEMO_DATA: bool(true),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `  • ${i.path.join('.')}: ${i.message}`).join('\n');
  // eslint-disable-next-line no-console
  console.error(`\n[zolex] Invalid environment configuration:\n${issues}\n`);
  process.exit(1);
}

const raw = parsed.data;
const isProd = raw.NODE_ENV === 'production';

/* ── Secrets ──────────────────────────────────────────────────────────────── */
function resolveSecret(value: string | undefined, name: string): string {
  if (value && value.length >= 32) return value;
  if (isProd) {
    // eslint-disable-next-line no-console
    console.error(
      `\n[zolex] ${name} must be set to at least 32 characters in production.\n` +
        `        Generate one with:\n` +
        `        node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"\n`,
    );
    process.exit(1);
  }
  if (value && value.length > 0) {
    // eslint-disable-next-line no-console
    console.warn(`[zolex] ${name} is shorter than 32 chars — using a generated development secret.`);
  }
  // Deterministic per-machine dev secret so tokens survive a dev-server restart.
  return crypto.createHash('sha256').update(`zolex-dev:${name}:${os.hostname()}`).digest('hex');
}

/* ── Storage paths (must live outside the project source — SRS §19, §23) ──── */
// A test run never shares the production root. Only the database folder used to move
// (data-test), so test runs wrote 355 backup files and their logs into ~/ZolexERP/backups
// beside the real recovery points (found 2026-10-16).
const dataRoot = path.resolve(
  raw.ZOLEX_DATA_ROOT && raw.ZOLEX_DATA_ROOT.trim().length > 0
    ? raw.ZOLEX_DATA_ROOT.trim()
    : path.join(os.homedir(), raw.NODE_ENV === 'test' ? 'ZolexERP-test' : 'ZolexERP'),
);

export const paths = {
  root: dataRoot,
  database: path.join(dataRoot, raw.NODE_ENV === 'test' ? 'data-test' : 'data'),
  backups: path.join(dataRoot, 'backups'),
  uploads: path.join(dataRoot, 'uploads'),
  logs: path.join(dataRoot, 'logs'),
} as const;

export function ensureStorageDirs(): void {
  for (const dir of Object.values(paths)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/* ── Project-local DATABASE/ export area (SQL / Excel / Google Sheet archive) ─
 * Deliberately separate from `paths` above: `paths.backups` is the OPERATIONAL
 * restore mechanism and lives outside the repo by design (SRS §23). DATABASE/
 * is a read-only, project-local export/archive area for MySQL Workbench, Excel
 * and Google Sheets snapshots — never used to restore the ERP itself. Resolved
 * from this file's own location (not `process.cwd()`) so it is correct no
 * matter where the backend process is started from. */
const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const projectRoot = path.resolve(backendRoot, '..');

export const databasePaths = {
  root: path.join(projectRoot, 'DATABASE'),
  sql: path.join(projectRoot, 'DATABASE', 'SQL'),
  excel: path.join(projectRoot, 'DATABASE', 'EXCEL'),
  googleSheet: path.join(projectRoot, 'DATABASE', 'GOOGLE_SHEET'),
  backups: path.join(projectRoot, 'DATABASE', 'BACKUPS'),
} as const;

if (raw.DB_DRIVER === 'pg' && !raw.DATABASE_URL) {
  // eslint-disable-next-line no-console
  console.error('\n[zolex] DB_DRIVER=pg requires DATABASE_URL to be set.\n');
  process.exit(1);
}

export const env = {
  ...raw,
  isProd,
  isTest: raw.NODE_ENV === 'test',
  isDev: raw.NODE_ENV === 'development',
  AUTH_SECRET: resolveSecret(raw.AUTH_SECRET, 'AUTH_SECRET'),
  AUTH_REFRESH_SECRET: resolveSecret(raw.AUTH_REFRESH_SECRET, 'AUTH_REFRESH_SECRET'),
  /** Replica spreadsheet id, accepting either spelling of the variable name. */
  GOOGLE_DB_SPREADSHEET_ID:
    (raw.GOOGLE_SHEETS_DATABASE_SPREADSHEET_ID ?? raw.GOOGLE_SHEETS_Database_SPREADSHEET_ID ?? '').trim(),
  GOOGLE_DB_SYNC_ENABLED: raw.GOOGLE_SHEETS_SYNC_ENABLED === 'true',
  paths,
} as const;

export type Env = typeof env;
