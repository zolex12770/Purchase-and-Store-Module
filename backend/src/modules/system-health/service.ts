/**
 * System health (2026-11).
 *
 * One plain answer for every signed-in user — is the business data up to date? — and,
 * for sync.admin / system.admin, the detail needed to act on it: the Google Sheets
 * business sync, the inventory sync, the replica and the backups.
 *
 * Every user sees the status, so it carries a state, its label and two times: never a
 * count, a spreadsheet id, a sheet name, an error code or technical text.
 *
 * State rules, first match wins (p7/live, 3-Dec-2026: the badge says what the READS say;
 * refused rows, conflicts, open issues and quarantined rows are counts on System Health,
 * never a reason to call the data stale - every run refused some rows, so the badge could
 * never say "Data up to date"):
 *  1. NOT_CONFIGURED  Live Sync (google_sync.enabled) is off, or Google credentials are not
 *                     configured ("Automatic updates are off", with the reason).
 *  2. UPDATING        a business sync or an inventory sync is running.
 *  3. ERROR           the newest business run FAILED, or the newest read of the business sheet
 *                     (scheduler check or run) could not read a tab (google-sync/live-status.ts);
 *                     with automatic inventory sync on, a category whose newest run FAILED.
 *  4. DELAYED         the business sheet was last read successfully more than 2 intervals ago
 *                     (or never); with automatic inventory sync on, a category never synchronised,
 *                     with a BLOCKED tab in its newest run, or whose newest SUCCESS is older than
 *                     3 inventory intervals.
 *  5. UP_TO_DATE.
 * A dry run writes nothing, so it neither refreshes the data nor stands in for a real run.
 */
import { query, queryOne } from '../../db/index.js';
import { INVENTORY_CATEGORIES, type InventoryCategory } from '../../domain/inventory.js';
import { syncConfig, DRY_RUN_MESSAGE, type SyncConfig } from '../google-sync/engine.js';
import { syncIntervalMinutes } from '../google-sync/scheduler.js';
import { activeInventorySync } from '../inventory/sync-engine.js';
import { parseIntervalMinutes } from '../inventory/scheduler.js';
import { googleDbConfig } from '../google-db/client.js';
import { issueText } from './issue-texts.js';
import { liveSyncSummary, type LiveSyncSummary } from '../google-sync/live-status.js';

export type HealthState = 'UP_TO_DATE' | 'UPDATING' | 'DELAYED' | 'ERROR' | 'NOT_CONFIGURED';

const LABELS: Record<HealthState, string> = {
  UP_TO_DATE: 'Data up to date',
  UPDATING: 'Updating',
  DELAYED: 'Data update delayed',
  ERROR: 'Data update failed',
  NOT_CONFIGURED: 'Automatic updates are off',
};

/** What a user without the detail rights is told when the server has no Google connection. */
const NOT_CONFIGURED_PLAIN = 'The Google Sheets connection is not set up on the server.';

export interface HealthStatus {
  state: HealthState;
  label: string;
  checkedAt: string;
  /** When the business data was last refreshed by a business sync or an inventory sync. */
  lastUpdatedAt: string | null;
  /** When the business sheet was last read successfully (a run, or the scheduler's unchanged-sheet check). */
  lastCheckedAt: string | null;
  /** Why the state is not UP_TO_DATE, in plain words (no counts, sheet names or codes); null otherwise. */
  reason: string | null;
  canViewDetails: boolean;
}

export interface JobSummary {
  id: number;
  status: string;
  trigger: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  rowsRead: number;
  inserted: number;
  updated: number;
  unchanged: number;
  rejected: number;
  conflicts: number;
  message: string | null;
}

export interface HealthDiagnostics {
  checkedAt: string;
  overall: HealthStatus;
  businessSync: {
    enabled: boolean;
    connection: 'SERVICE_ACCOUNT' | 'API_KEY' | 'NOT_CONFIGURED';
    connectionNote: string | null;
    intervalMinutes: number;
    running: boolean;
    lastAttempt: JobSummary | null;
    lastCompleted: JobSummary | null;
    lastSuccess: JobSummary | null;
    sheets: Array<{
      sheet: string; entity: string; rowsRead: number | null; inserted: number; updated: number;
      unchanged: number; rejected: number; conflicts: number; message: string | null;
    }>;
    openIssues: { total: number; conflicts: number; errors: number; warnings: number };
    /** p7/live: the header's Live Sync summary (heartbeat, next run, paused tabs, newest run's counts). */
    live: LiveSyncSummary;
    issueGroups: Array<{
      sheet: string; severity: 'CONFLICT' | 'ERROR' | 'WARNING'; code: string; count: number;
      firstSeen: string; lastSeen: string; meaning: string; action: string;
    }>;
  };
  inventorySync: {
    automatic: boolean;
    intervalMinutes: number;
    running: boolean;
    nextRunAt: string | null;
    categories: Array<{
      category: InventoryCategory; lastAttemptAt: string | null; lastAttemptStatus: string | null;
      lastAttemptMode: string | null; lastSuccessAt: string | null; blockedTabs: Array<{ tab: string; message: string }>;
      quarantinePending: number; message: string | null;
    }>;
  };
  replica: {
    enabled: boolean; state: string | null; lastSuccessAt: string | null; consecutiveFailures: number;
    nextAttemptAt: string | null; message: string | null;
  } | null;
  backups: { lastVerifiedAt: string | null; lastAttemptAt: string | null; lastStatus: string | null };
}

/** An inventory category is late once its newest success is older than this many inventory intervals. */
const STALE_AFTER_INTERVALS = 3;
const ALL_TABS = '(all tabs)';
/** `detail @> $1` holds for a dry run's job: the engine gives every sheet it read DRY_RUN_MESSAGE. */
const DRY_RUN_DETAIL = JSON.stringify([{ message: DRY_RUN_MESSAGE }]);
const NOT_DRY_RUN = 'NOT (detail @> $1::jsonb)';

const iso = (value: unknown): string | null =>
  value === null || value === undefined ? null : new Date(value as string | number | Date).toISOString();
const minutesSince = (value: string, now: number): number => (now - new Date(value).getTime()) / 60_000;
const num = (value: unknown): number => (Number.isFinite(Number(value)) ? Number(value) : 0);

function newest(...values: Array<string | null>): string | null {
  const times = values.filter((v): v is string => v !== null).map((v) => new Date(v).getTime());
  return times.length > 0 ? new Date(Math.max(...times)).toISOString() : null;
}

/* ── Facts ──────────────────────────────────────────────────────────────────── */

interface BusinessFacts {
  enabled: boolean;
  cfg: SyncConfig;
  running: boolean;
  intervalMinutes: number;
  /** google-sync/live-status.ts: the state of the business sheet reads. */
  live: LiveSyncSummary;
  lastRefreshAt: string | null;
}

async function businessFacts(): Promise<BusinessFacts> {
  const live = await liveSyncSummary();
  // A run that applied or confirmed rows refreshed the data; a failed one did not.
  const refreshed = await queryOne<{ finished_at: string }>(
    `SELECT finished_at FROM google_sync_jobs
      WHERE finished_at IS NOT NULL AND status IN ('SUCCESS', 'PARTIAL') AND ${NOT_DRY_RUN}
        AND rows_inserted + rows_updated + rows_skipped > 0
      ORDER BY started_at DESC, id DESC LIMIT 1`,
    [DRY_RUN_DETAIL],
  );
  return {
    enabled: live.enabled,
    cfg: syncConfig(),
    running: live.running,
    intervalMinutes: await syncIntervalMinutes(),
    live,
    lastRefreshAt: iso(refreshed?.finished_at),
  };
}

/** inventory_sync.enabled (on unless set to false) and inventory_sync.interval_minutes (default 30). */
export async function inventorySchedule(): Promise<{ automatic: boolean; intervalMinutes: number }> {
  const rows = await query<{ key: string; value: unknown }>(
    `SELECT key, value FROM app_settings WHERE key IN ('inventory_sync.enabled', 'inventory_sync.interval_minutes')`,
  );
  const get = (key: string) => rows.find((r) => r.key === key)?.value;
  const enabled = get('inventory_sync.enabled');
  return {
    automatic: enabled !== false && enabled !== 'false',
    // The scheduler's own rule (10 to 240 whole minutes), so 'late' and nextRunAt match what it does.
    intervalMinutes: parseIntervalMinutes(get('inventory_sync.interval_minutes')),
  };
}

interface InventoryRun {
  category: string;
  run_id: string | null;
  status: string;
  sync_mode: string;
  error_message: string | null;
  created_at: string;
}

interface InventoryFacts {
  automatic: boolean;
  intervalMinutes: number;
  running: boolean;
  /** Per category: its newest run, from the run's '(all tabs)' checkpoint row. */
  latest: Map<string, InventoryRun>;
  lastSuccessAt: Map<string, string>;
  /** Per category: the BLOCKED tabs of its newest run. */
  blocked: Map<string, Array<{ tab: string; message: string }>>;
  pending: Map<string, number>;
  lastRefreshAt: string | null;
}

async function inventoryFacts(): Promise<InventoryFacts> {
  const schedule = await inventorySchedule();
  const latestRows = await query<InventoryRun>(
    `SELECT DISTINCT ON (category) category, run_id, status, sync_mode, error_message, created_at
       FROM inventory_sync_checkpoints
      WHERE tab_name = $1
      ORDER BY category, created_at DESC, id DESC`,
    [ALL_TABS],
  );
  const successRows = await query<{ category: string; at: string }>(
    `SELECT category, MAX(created_at) AS at FROM inventory_sync_checkpoints
      WHERE tab_name = $1 AND status = 'SUCCESS'
      GROUP BY category`,
    [ALL_TABS],
  );
  const runIds = latestRows.map((r) => r.run_id).filter((r): r is string => Boolean(r));
  const blockedRows = runIds.length === 0 ? [] : await query<{ category: string; run_id: string; tab_name: string; error_message: string | null }>(
    `SELECT category, run_id, tab_name, error_message FROM inventory_sync_checkpoints
      WHERE run_id = ANY($1::text[]) AND tab_name <> $2 AND status = 'BLOCKED'
      ORDER BY id`,
    [runIds, ALL_TABS],
  );
  const pendingRows = await query<{ category: string; n: number }>(
    `SELECT category, COUNT(*)::int AS n FROM inventory_quarantine
      WHERE resolution_status = 'PENDING'
      GROUP BY category`,
  );
  // A PARTIAL run applied every tab but the blocked ones, so it refreshed data too.
  const refreshed = await queryOne<{ at: string | null }>(
    `SELECT MAX(created_at) AS at FROM inventory_sync_checkpoints
      WHERE tab_name = $1 AND status IN ('SUCCESS', 'PARTIAL')`,
    [ALL_TABS],
  );

  const latest = new Map(latestRows.map((r) => [r.category, r]));
  const blocked = new Map<string, Array<{ tab: string; message: string }>>();
  for (const b of blockedRows) {
    // sync-all gives the five categories one run id.
    if (latest.get(b.category)?.run_id !== b.run_id) continue;
    const list = blocked.get(b.category) ?? [];
    list.push({ tab: b.tab_name.trim(), message: b.error_message ?? '' });
    blocked.set(b.category, list);
  }
  return {
    ...schedule,
    running: activeInventorySync() !== null,
    latest,
    lastSuccessAt: new Map(successRows.map((r) => [r.category, iso(r.at)!])),
    blocked,
    pending: new Map(pendingRows.map((r) => [r.category, num(r.n)])),
    lastRefreshAt: iso(refreshed?.at),
  };
}

/* ── State ──────────────────────────────────────────────────────────────────── */

/** A category's state while automatic inventory sync is on; null when it is current. */
function inventoryCategoryState(inv: InventoryFacts, category: string, now: number): 'ERROR' | 'DELAYED' | null {
  const latest = inv.latest.get(category);
  if (!latest) return 'DELAYED';
  if (latest.status === 'FAILED') return 'ERROR';
  if ((inv.blocked.get(category)?.length ?? 0) > 0) return 'DELAYED';
  const success = inv.lastSuccessAt.get(category);
  return !success || minutesSince(success, now) > STALE_AFTER_INTERVALS * inv.intervalMinutes ? 'DELAYED' : null;
}

function stateOf(b: BusinessFacts, inv: InventoryFacts, now: number, canViewDetails: boolean): { state: HealthState; reason: string | null } {
  if (b.live.state === 'OFF') {
    // Missing credentials: the server's own reason (it may name a file) is for administrators only.
    const plain = b.enabled && !b.cfg.configured && !canViewDetails ? NOT_CONFIGURED_PLAIN : b.live.reason;
    return { state: 'NOT_CONFIGURED', reason: plain };
  }
  if (b.running || inv.running) return { state: 'UPDATING', reason: null };
  const invStates = inv.automatic ? INVENTORY_CATEGORIES.map((c) => inventoryCategoryState(inv, c, now)) : [];
  if (b.live.state === 'ERROR') return { state: 'ERROR', reason: b.live.reason };
  if (invStates.includes('ERROR')) return { state: 'ERROR', reason: 'The last refresh of a stock sheet failed.' };
  if (b.live.state === 'DELAYED') return { state: 'DELAYED', reason: b.live.reason };
  if (invStates.includes('DELAYED')) return { state: 'DELAYED', reason: 'A stock sheet has not been refreshed on time.' };
  return { state: 'UP_TO_DATE', reason: null };
}

function statusFrom(b: BusinessFacts, inv: InventoryFacts, canViewDetails: boolean, checked: Date): HealthStatus {
  const { state, reason } = stateOf(b, inv, checked.getTime(), canViewDetails);
  return {
    state,
    label: LABELS[state],
    checkedAt: checked.toISOString(),
    lastUpdatedAt: newest(b.lastRefreshAt, inv.lastRefreshAt),
    lastCheckedAt: b.live.lastSuccessfulReadAt,
    reason,
    canViewDetails,
  };
}

/** The status any signed-in user may see. */
export async function healthStatus(canViewDetails: boolean): Promise<HealthStatus> {
  const business = await businessFacts();
  const inventory = await inventoryFacts();
  return statusFrom(business, inventory, canViewDetails, new Date());
}

/* ── Diagnostics (sync.admin / system.admin) ────────────────────────────────── */

interface JobRow {
  id: number;
  status: string;
  trigger_source: string;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  rows_read: number;
  rows_inserted: number;
  rows_updated: number;
  rows_skipped: number;
  rows_rejected: number;
  conflicts: number;
  message: string | null;
}

const JOB_COLUMNS = `id, status, trigger_source, started_at, finished_at, duration_ms, rows_read,
       rows_inserted, rows_updated, rows_skipped, rows_rejected, conflicts, message`;

function jobSummary(row: JobRow | null): JobSummary | null {
  if (!row) return null;
  return {
    id: num(row.id),
    status: row.status,
    trigger: row.trigger_source,
    startedAt: iso(row.started_at)!,
    finishedAt: iso(row.finished_at),
    durationMs: row.duration_ms === null || row.duration_ms === undefined ? null : num(row.duration_ms),
    rowsRead: num(row.rows_read),
    inserted: num(row.rows_inserted),
    updated: num(row.rows_updated),
    unchanged: num(row.rows_skipped),
    rejected: num(row.rows_rejected),
    conflicts: num(row.conflicts),
    message: row.message ?? null,
  };
}

/** The per-sheet breakdown a job stored in `detail` (engine.ts SheetOutcome). */
function sheetsOf(detail: unknown): HealthDiagnostics['businessSync']['sheets'] {
  if (!Array.isArray(detail)) return [];
  return detail
    .filter((o): o is Record<string, unknown> => o !== null && typeof o === 'object')
    .map((o) => ({
      sheet: String(o.sheet ?? ''),
      entity: String(o.entity ?? ''),
      rowsRead: typeof o.rowsRead === 'number' ? o.rowsRead : null,
      inserted: num(o.inserted),
      updated: num(o.updated),
      unchanged: num(o.skipped),
      rejected: num(o.rejected),
      conflicts: num(o.conflicts),
      message: typeof o.message === 'string' && o.message !== '' ? o.message : null,
    }));
}

async function businessDiagnostics(b: BusinessFacts): Promise<HealthDiagnostics['businessSync']> {
  const lastAttempt = await queryOne<JobRow>(
    `SELECT ${JOB_COLUMNS} FROM google_sync_jobs ORDER BY started_at DESC, id DESC LIMIT 1`,
  );
  // One run at a time (engine.ts), so the newest started finished job is the newest finished.
  const lastCompleted = await queryOne<JobRow & { detail: unknown }>(
    `SELECT ${JOB_COLUMNS}, detail FROM google_sync_jobs
      WHERE finished_at IS NOT NULL ORDER BY started_at DESC, id DESC LIMIT 1`,
  );
  const lastSuccess = await queryOne<JobRow>(
    `SELECT ${JOB_COLUMNS} FROM google_sync_jobs
      WHERE status = 'SUCCESS' ORDER BY started_at DESC, id DESC LIMIT 1`,
  );
  const open = await queryOne<{ total: number; conflicts: number; errors: number; warnings: number }>(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE severity = 'CONFLICT')::int AS conflicts,
            COUNT(*) FILTER (WHERE severity = 'ERROR')::int AS errors,
            COUNT(*) FILTER (WHERE severity = 'WARNING')::int AS warnings
       FROM google_sync_errors WHERE resolved_at IS NULL`,
  );
  const groups = await query<{
    sheet_name: string; severity: 'CONFLICT' | 'ERROR' | 'WARNING'; error_code: string; n: number;
    first_seen: string; last_seen: string;
  }>(
    `SELECT sheet_name, severity, error_code, COUNT(*)::int AS n,
            MIN(created_at) AS first_seen, MAX(created_at) AS last_seen
       FROM google_sync_errors
      WHERE resolved_at IS NULL
      GROUP BY sheet_name, severity, error_code
      ORDER BY CASE severity WHEN 'ERROR' THEN 0 WHEN 'CONFLICT' THEN 1 ELSE 2 END, n DESC, sheet_name, error_code`,
  );

  return {
    enabled: b.enabled,
    connection: !b.cfg.configured ? 'NOT_CONFIGURED' : b.cfg.mode === 'service-account' ? 'SERVICE_ACCOUNT' : 'API_KEY',
    connectionNote: b.cfg.reason ?? null,
    intervalMinutes: b.intervalMinutes,
    running: b.running,
    lastAttempt: jobSummary(lastAttempt),
    lastCompleted: jobSummary(lastCompleted),
    lastSuccess: jobSummary(lastSuccess),
    sheets: sheetsOf(lastCompleted?.detail),
    live: b.live,
    openIssues: {
      total: num(open?.total), conflicts: num(open?.conflicts), errors: num(open?.errors), warnings: num(open?.warnings),
    },
    issueGroups: groups.map((g) => ({
      sheet: g.sheet_name,
      severity: g.severity,
      code: g.error_code,
      count: num(g.n),
      firstSeen: iso(g.first_seen)!,
      lastSeen: iso(g.last_seen)!,
      ...issueText(g.error_code, g.sheet_name),
    })),
  };
}

async function inventoryDiagnostics(inv: InventoryFacts): Promise<HealthDiagnostics['inventorySync']> {
  // The inventory scheduler records its runs as POLL or SCHEDULED; a person's run is MANUAL.
  const automaticRun = await queryOne<{ at: string | null }>(
    `SELECT MAX(created_at) AS at FROM inventory_sync_checkpoints
      WHERE tab_name = $1 AND sync_mode IN ('POLL', 'SCHEDULED')`,
    [ALL_TABS],
  );
  const lastAutomatic = iso(automaticRun?.at);
  return {
    automatic: inv.automatic,
    intervalMinutes: inv.intervalMinutes,
    running: inv.running,
    nextRunAt: inv.automatic && lastAutomatic
      ? new Date(new Date(lastAutomatic).getTime() + inv.intervalMinutes * 60_000).toISOString()
      : null,
    categories: INVENTORY_CATEGORIES.map((category) => {
      const latest = inv.latest.get(category);
      return {
        category,
        lastAttemptAt: iso(latest?.created_at),
        lastAttemptStatus: latest?.status ?? null,
        lastAttemptMode: latest?.sync_mode ?? null,
        lastSuccessAt: inv.lastSuccessAt.get(category) ?? null,
        blockedTabs: inv.blocked.get(category) ?? [],
        quarantinePending: inv.pending.get(category) ?? 0,
        message: latest?.error_message ?? null,
      };
    }),
  };
}

/** The SQL -> Sheets replica (google-db/scheduler.ts), or null when it is not configured. */
async function replicaDiagnostics(liveSyncOn: boolean): Promise<HealthDiagnostics['replica']> {
  const cfg = googleDbConfig();
  if (!cfg.configured) return null;
  const health = await queryOne<{
    consecutive_failures: number; next_attempt_at: string | null; last_success_at: string | null; last_error: string | null;
  }>(
    'SELECT consecutive_failures, next_attempt_at, last_success_at, last_error FROM google_db_health WHERE id = 1',
  );
  // The replica worker runs only while both its own switch and Live Sync are on.
  const enabled = cfg.enabled && liveSyncOn;
  const failures = num(health?.consecutive_failures);
  let state: string | null;
  let message: string | null = null;
  if (!enabled) {
    state = 'OFF';
    message = cfg.enabled
      ? 'Copying to the replica spreadsheet waits while Live Sync is off.'
      : 'Copying to the replica spreadsheet is switched off on this server (GOOGLE_SHEETS_SYNC_ENABLED).';
  } else if (!health) {
    state = null;
  } else if (failures > 0) {
    state = 'RETRYING';
    message = `The last ${failures} attempt(s) failed${health.last_error ? `: ${health.last_error}` : '.'}`;
  } else if (!health.last_success_at) {
    state = 'NOT_STARTED';
    message = 'Nothing has been copied to the replica spreadsheet yet.';
  } else {
    state = 'HEALTHY';
  }
  return {
    enabled,
    state,
    lastSuccessAt: iso(health?.last_success_at),
    consecutiveFailures: failures,
    nextAttemptAt: enabled ? iso(health?.next_attempt_at) : null,
    message,
  };
}

async function backupDiagnostics(): Promise<HealthDiagnostics['backups']> {
  const verified = await queryOne<{ at: string | null }>(
    `SELECT MAX(verified_at) AS at FROM backup_metadata WHERE status = 'VERIFIED'`,
  );
  const last = await queryOne<{ created_at: string; status: string }>(
    'SELECT created_at, status FROM backup_metadata ORDER BY created_at DESC, id DESC LIMIT 1',
  );
  return { lastVerifiedAt: iso(verified?.at), lastAttemptAt: iso(last?.created_at), lastStatus: last?.status ?? null };
}

export async function healthDiagnostics(): Promise<HealthDiagnostics> {
  const business = await businessFacts();
  const inventory = await inventoryFacts();
  const checked = new Date();
  return {
    checkedAt: checked.toISOString(),
    overall: statusFrom(business, inventory, true, checked),
    businessSync: await businessDiagnostics(business),
    inventorySync: await inventoryDiagnostics(inventory),
    replica: await replicaDiagnostics(business.enabled),
    backups: await backupDiagnostics(),
  };
}
