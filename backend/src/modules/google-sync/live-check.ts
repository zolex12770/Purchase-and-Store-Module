/**
 * Live Sync: the scheduler's cheap "has the sheet changed?" check (p7/live, 3-Dec-2026).
 *
 * Every run of the business sync used to read ~31.8k rows of 10 tabs and spend 90-160 s
 * processing them, even when nothing in the sheet had changed. A scheduled tick now
 * first reads every enabled tab in ONE values.batchGet and fingerprints each grid
 * (sha1 of its JSON). When every fingerprint, and the sync's own configuration, equals
 * what the last fully read run saw, and that run is less than UNCHANGED_SKIP_MAX_AGE_MS
 * old, the tick only records a heartbeat (`google_sync.last_check`) and starts no run.
 * Otherwise the run is given the grids already read, so nothing is read twice.
 *
 * The read replicates engine.ts readSheet exactly (engine.ts belongs to another change
 * and its batch read is not exported): range `'<tab>'!A1:ZZ`, valueRenderOption
 * UNFORMATTED_VALUE, dateTimeRenderOption FORMATTED_STRING, every cell String()-ed and
 * trimmed, null/undefined -> ''. The same retry policy (4 attempts; a quota error waits
 * 20 s x attempt, another transient error 1.5 s x attempt; 45 s per call). A missing tab
 * fails the whole batch ("Unable to parse range"), so then the tabs are read one by one
 * with engine.readSheet, which names the tab that failed.
 *
 * State lives in app_settings (no migration; app_settings is neither mirrored to the
 * replica nor listed on the Settings screen beyond its known keys):
 *   google_sync.last_check          { at, result: UNCHANGED | CHANGED | READ_FAILED, trigger, tabs, failedTabs, jobId }
 *   google_sync.unchanged_baseline  { jobId, finishedAt, config, hashes: { tab: sha1 } }
 */
import { createHash } from 'node:crypto';
import { query, queryOne } from '../../db/index.js';
import { env } from '../../config/env.js';
import { logger } from '../../core/logger.js';
import { googleKeyFile } from '../../config/google.js';
import { readSheet, syncConfig, type SyncResult } from './engine.js';

/** A scheduled tick skips the run only while the last fully read run is younger than this. */
export const UNCHANGED_SKIP_MAX_AGE_MS = 30 * 60_000;

export const LAST_CHECK_KEY = 'google_sync.last_check';
export const BASELINE_KEY = 'google_sync.unchanged_baseline';

export type TabRead = { grid: string[][] } | { error: Error };
export type TabsReader = (tabs: string[]) => Promise<Map<string, TabRead>>;

export type CheckResult = 'UNCHANGED' | 'CHANGED' | 'READ_FAILED';

export interface LastCheck {
  at: string;
  result: CheckResult;
  trigger: string;
  tabs: number;
  failedTabs: string[];
  jobId: number | null;
}

export interface Baseline {
  jobId: number | null;
  finishedAt: string;
  config: string;
  hashes: Record<string, string>;
}

/* ── Reading ──────────────────────────────────────────────────────────────────── */

const READ_TIMEOUT_MS = 45_000;
const READ_ATTEMPTS = 4;

const isQuotaReadError = (m: string): boolean =>
  /\b429\b|quota exceeded|rateLimitExceeded|userRateLimitExceeded|RESOURCE_EXHAUSTED/i.test(m);
const isTransientReadError = (m: string): boolean =>
  isQuotaReadError(m)
  || /\b(500|502|503|504)\b|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|socket hang up|timeout|network|internal error/i.test(m);

const a1Tab = (name: string): string => `'${name.replace(/'/g, "''")}'`;

/** engine.ts readSheet's cell normalisation. */
export const normaliseGrid = (values: unknown[][] | null | undefined): string[][] =>
  (values ?? []).map((row) => (row ?? []).map((c) => (c === null || c === undefined ? '' : String(c).trim())));

/** The message engine.ts readSheet gives a read that failed, so the run reports it the same way. */
function readFailure(tab: string, message: string): Error {
  if (/permission|forbidden|403/i.test(message)) {
    return new Error('Access to the spreadsheet was denied. Share it with the service account, or make it link-viewable when using an API key.');
  }
  return new Error(`Could not read sheet "${tab}": ${message}`);
}

/**
 * Reads every tab: one batchGet, or one read per tab when the batch names a tab that is
 * not there. Never throws; a tab that could not be read carries its error.
 */
export const readTabsOnce: TabsReader = async (tabs) => {
  const out = new Map<string, TabRead>();
  if (tabs.length === 0) return out;
  const cfg = syncConfig();
  if (!cfg.configured) {
    for (const t of tabs) out.set(t, { error: new Error(cfg.reason ?? 'Google Sheets is not configured.') });
    return out;
  }

  const { google } = await import('googleapis');
  let auth: unknown;
  if (cfg.mode === 'service-account') {
    const { GoogleAuth } = await import('google-auth-library');
    auth = new GoogleAuth({ keyFile: googleKeyFile()!, scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'] });
  }
  const sheets = google.sheets({
    version: 'v4',
    ...(cfg.mode === 'api-key' ? { auth: env.GOOGLE_API_KEY } : { auth: auth as never }),
  });

  let lastMessage = '';
  for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt += 1) {
    try {
      const res = await sheets.spreadsheets.values.batchGet(
        {
          spreadsheetId: cfg.sheetId,
          ranges: tabs.map((t) => `${a1Tab(t)}!A1:ZZ`),
          valueRenderOption: 'UNFORMATTED_VALUE',
          dateTimeRenderOption: 'FORMATTED_STRING',
        },
        { timeout: READ_TIMEOUT_MS },
      );
      const ranges = res.data.valueRanges ?? [];
      if (ranges.length !== tabs.length) throw new Error(`Google returned ${ranges.length} of ${tabs.length} ranges.`);
      tabs.forEach((t, i) => out.set(t, { grid: normaliseGrid(ranges[i]?.values as unknown[][] | undefined) }));
      return out;
    } catch (err) {
      lastMessage = err instanceof Error ? err.message : String(err);
      if (/not found|Unable to parse range/i.test(lastMessage)) {
        // One tab is missing or renamed: find which, one read per tab (engine.readSheet).
        for (const t of tabs) {
          try {
            out.set(t, { grid: await readSheet(t) });
          } catch (e) {
            out.set(t, { error: e instanceof Error ? e : new Error(String(e)) });
          }
        }
        return out;
      }
      if (attempt < READ_ATTEMPTS && isTransientReadError(lastMessage) && !/permission|forbidden|403/i.test(lastMessage)) {
        const waitMs = isQuotaReadError(lastMessage) ? 20_000 * attempt : 1500 * attempt;
        logger.warn(`Google sync check: reading ${tabs.length} tab(s) failed (attempt ${attempt} of ${READ_ATTEMPTS}, retry in ${Math.round(waitMs / 1000)}s) — ${lastMessage}`);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      break;
    }
  }
  for (const t of tabs) out.set(t, { error: readFailure(t, lastMessage) });
  return out;
};

/* ── Fingerprints ─────────────────────────────────────────────────────────────── */

export const gridHash = (grid: string[][]): string => createHash('sha1').update(JSON.stringify(grid)).digest('hex');

/** Settings that change what a run does with the same grid; a change to any of them forces a run. */
const RUN_SETTINGS_EXCLUDED = ['google_sync.enabled', 'google_sync.interval_minutes', LAST_CHECK_KEY, BASELINE_KEY];

/** sha1 of the enabled tab mappings and the run-shaping google_sync.* settings. */
export async function configFingerprint(): Promise<string> {
  const mappings = await query(
    `SELECT sheet_name, target_entity, column_map, sync_order FROM google_sheet_mappings
      WHERE is_enabled = TRUE ORDER BY sync_order, sheet_name`,
  );
  const settings = await query(
    `SELECT key, value FROM app_settings WHERE key LIKE 'google_sync.%' AND key <> ALL($1::text[]) ORDER BY key`,
    [RUN_SETTINGS_EXCLUDED],
  );
  return createHash('sha1').update(JSON.stringify({ mappings, settings })).digest('hex');
}

export async function enabledTabs(): Promise<string[]> {
  const rows = await query<{ sheet_name: string }>(
    'SELECT sheet_name FROM google_sheet_mappings WHERE is_enabled = TRUE ORDER BY sync_order, sheet_name',
  );
  return rows.map((r) => r.sheet_name);
}

export async function pausedTabs(): Promise<string[]> {
  const rows = await query<{ sheet_name: string }>(
    'SELECT sheet_name FROM google_sheet_mappings WHERE is_enabled = FALSE ORDER BY sync_order, sheet_name',
  );
  return rows.map((r) => r.sheet_name);
}

/** Whether every hash equals the baseline's, tab for tab, and no tab was added or dropped. */
export function sameHashes(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

/* ── What a run left behind ───────────────────────────────────────────────────── */

/** Outcome messages a run gives a tab whose result does not depend on retrying it. */
const DETERMINISTIC_MESSAGES = [/^Sheet is empty or has only a header row\.$/, /^None of the expected column headings were found\.$/, /^Missing required column\(s\)/];

/**
 * Whether the run applied every tab it read as far as the sheet allows, so its grids are
 * a baseline a later tick may skip against. A tab the engine finished normally carries
 * `issuesResolved` (set at the end of its last transaction); a tab whose processing threw
 * does not, and a batch the engine rolled back says "were not applied". Engine internals
 * are read here on purpose: a wrong "clean" costs at most UNCHANGED_SKIP_MAX_AGE_MS.
 */
export function runAppliedEveryTab(result: Pick<SyncResult, 'status' | 'sheets'>, tabs: string[]): boolean {
  if (result.status === 'FAILED') return false;
  const seen = new Set(result.sheets.map((s) => s.sheet));
  if (!tabs.every((t) => seen.has(t))) return false;
  return result.sheets.every((s) => {
    const message = s.message ?? '';
    if (/were not applied/i.test(message)) return false;
    if (typeof s.issuesResolved === 'number') return true;
    return DETERMINISTIC_MESSAGES.some((re) => re.test(message));
  });
}

/* ── Persistence ──────────────────────────────────────────────────────────────── */

async function putSetting(key: string, value: unknown, description: string): Promise<void> {
  await query(
    `INSERT INTO app_settings (key, value, description, updated_at) VALUES ($1, $2::jsonb, $3, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, JSON.stringify(value), description],
  );
}

async function getSetting<T>(key: string): Promise<T | null> {
  const row = await queryOne<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1', [key]);
  const v = row?.value;
  return v && typeof v === 'object' ? (v as T) : null;
}

export const loadBaseline = (): Promise<Baseline | null> => getSetting<Baseline>(BASELINE_KEY);
export const loadLastCheck = (): Promise<LastCheck | null> => getSetting<LastCheck>(LAST_CHECK_KEY);

export const saveBaseline = (b: Baseline): Promise<void> =>
  putSetting(BASELINE_KEY, b, 'Live Sync: sheet fingerprints of the last fully read run (written by the scheduler).');

export const clearBaseline = async (): Promise<void> => {
  await query('DELETE FROM app_settings WHERE key = $1', [BASELINE_KEY]);
};

export const saveLastCheck = (c: LastCheck): Promise<void> =>
  putSetting(LAST_CHECK_KEY, c, 'Live Sync: the last scheduled check of the business sheet (written by the scheduler).');
