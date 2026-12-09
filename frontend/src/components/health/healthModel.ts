/**
 * System Health (backend system-health routes): the data status every signed-in
 * user sees in the top bar, and the administrator's screen behind it.
 *
 * Kept apart from the components so the rules are unit-tested (healthModel.test.ts):
 * which words and colour each state gets, who counts as an administrator, and
 * how a time is written in IST whatever the viewer's own clock is set to.
 */
import { count } from '../../lib/format';

/* ── GET /system-health/status (any signed-in user) ─────────────────────── */

/**
 * p7/live (3-Dec-2026): the state follows the sheet READS — ERROR (a run failed or a tab
 * could not be read), DELAYED (no good read within 2 intervals). Refused rows and open
 * issues no longer make it amber (every run refused some, so it could never be green).
 * ATTENTION is what servers before p7/live answer.
 */
export type DataState = 'UP_TO_DATE' | 'UPDATING' | 'DELAYED' | 'ERROR' | 'ATTENTION' | 'NOT_CONFIGURED';

/** Never carries counts, sheet names or technical text: it is shown to everyone. */
export interface DataStatus {
  state: DataState;
  label: string;
  checkedAt: string;
  /** When the business data was last refreshed; null before the first refresh. */
  lastUpdatedAt: string | null;
  /** p7/live: when the business sheet was last read successfully (a run or the unchanged-sheet check). */
  lastCheckedAt?: string | null;
  /** p7/live: why the state is not UP_TO_DATE, in plain words; null otherwise. */
  reason?: string | null;
  canViewDetails: boolean;
}

export const DATA_STATUS_KEY = ['system-health', 'status'] as const;

/**
 * The rights that open System Health and the sheet details on the inventory and
 * PO screens. Everyone else sees business wording only.
 */
export const DATA_ADMIN_RIGHTS = ['sync.admin', 'system.admin'] as const;

export const isDataAdmin = (can: (permission: string) => boolean): boolean =>
  DATA_ADMIN_RIGHTS.some((p) => can(p));

type LookTone = 'success' | 'info' | 'warning' | 'danger' | 'neutral';

export interface DataStatusLook {
  label: string;
  /** Badge tone (lib/status Tone): green, blue, amber, red, grey. */
  tone: LookTone;
  /** The dot's fill and halo (tokens.css §4); no .sync-dot class covers blue or amber. */
  dot: { background: string; boxShadow: string };
}

/** `warning` is the badge name of the amber tokens, which tokens.css calls `pending`. */
const TOKEN: Record<LookTone, string> = { success: 'success', info: 'info', warning: 'pending', danger: 'danger', neutral: 'neutral' };

const look = (label: string, tone: LookTone): DataStatusLook => ({
  label,
  tone,
  dot: { background: `var(--tone-${TOKEN[tone]}-solid)`, boxShadow: `0 0 0 3px var(--tone-${TOKEN[tone]}-bg)` },
});

/** The states, in the words the top bar shows for them. */
export const DATA_STATE_LOOK: Record<DataState, DataStatusLook> = {
  UP_TO_DATE: look('Data up to date', 'success'),
  UPDATING: look('Updating', 'info'),
  DELAYED: look('Data update delayed', 'warning'),
  ERROR: look('Data update failed', 'danger'),
  ATTENTION: look('Needs administrator attention', 'warning'),
  NOT_CONFIGURED: look('Automatic updates are off', 'neutral'),
};

const CHECKING = look('Checking data status…', 'neutral');
const UNAVAILABLE = look('Data status unavailable', 'neutral');

const isDataState = (v: unknown): v is DataState =>
  typeof v === 'string' && Object.prototype.hasOwnProperty.call(DATA_STATE_LOOK, v);

/**
 * What the badge shows. The words are this screen's own, never the server's text,
 * so nothing technical can reach the top bar. A poll that fails after an earlier
 * answer keeps that answer (the tooltip says so); with no answer at all the badge
 * says the status is unavailable rather than guessing one.
 */
export function dataStatusLook(status: DataStatus | undefined, failed: boolean): DataStatusLook {
  if (status) return isDataState(status.state) ? DATA_STATE_LOOK[status.state] : UNAVAILABLE;
  return failed ? UNAVAILABLE : CHECKING;
}

/** The badge's tooltip: "Last updated <IST time>". */
export function dataStatusTip(status: DataStatus | undefined, failed: boolean): string {
  if (!status) {
    return failed
      ? 'The data status could not be checked just now. It is checked again every minute.'
      : 'Checking the data status…';
  }
  const updated = status.lastUpdatedAt ? `Last updated ${formatIst(status.lastUpdatedAt)}` : 'No update has finished yet';
  // p7/live: the newest good read of the sheet, when it is newer than the last change it brought.
  const checked = status.lastCheckedAt && status.lastCheckedAt !== status.lastUpdatedAt
    ? `. Sheet last checked ${formatIst(status.lastCheckedAt)}`
    : '';
  // The reason is the server's plain words for a non-green state (never counts or sheet names).
  const reason = status.state !== 'UP_TO_DATE' && status.state !== 'UPDATING' && status.reason ? `. ${status.reason.replace(/\.$/, '')}` : '';
  const base = `${updated}${checked}${reason}`;
  return failed
    ? `${base}. The latest check did not get through; this is the status as checked at ${formatIst(status.checkedAt)}.`
    : base;
}

/* ── IST ─────────────────────────────────────────────────────────────────── */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** India Standard Time is UTC+05:30 all year (no daylight saving). */
const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;
const pad = (n: number) => String(n).padStart(2, '0');

/**
 * `22 Nov 2026, 10:00 IST`, the app's date-time style in IST. lib/format's
 * formatDateTime follows the browser's clock, which is not IST on every desk.
 */
export function formatIst(value: string | null | undefined): string {
  if (!value) return '—';
  const t = Date.parse(value);
  if (Number.isNaN(t)) return '—';
  const d = new Date(t + IST_OFFSET_MS);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} IST`;
}

/** "Stock as of <IST time>" for the inventory screens; null when there is no time to give. */
export function stockAsOf(lastUpdatedAt: string | null | undefined): string | null {
  const when = formatIst(lastUpdatedAt);
  return when === '—' ? null : `Stock as of ${when}`;
}

/* ── GET /system-health/diagnostics (sync.admin or system.admin) ─────────── */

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

export type IssueSeverity = 'CONFLICT' | 'ERROR' | 'WARNING';
export type InventoryCategory = 'RM' | 'FG' | 'TRADING' | 'WIP' | 'GENERAL';

export interface SheetBreakdown {
  sheet: string;
  entity: string;
  rowsRead: number | null;
  inserted: number;
  updated: number;
  unchanged: number;
  rejected: number;
  conflicts: number;
  message: string | null;
}

export interface IssueGroup {
  sheet: string;
  severity: IssueSeverity;
  code: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  meaning: string;
  action: string;
}

export interface InventoryCategoryHealth {
  category: InventoryCategory;
  lastAttemptAt: string | null;
  lastAttemptStatus: string | null;
  lastAttemptMode: string | null;
  lastSuccessAt: string | null;
  blockedTabs: Array<{ tab: string; message: string }>;
  quarantinePending: number;
  message: string | null;
}

export interface Diagnostics {
  checkedAt: string;
  overall: DataStatus;
  businessSync: {
    enabled: boolean;
    connection: 'SERVICE_ACCOUNT' | 'API_KEY' | 'NOT_CONFIGURED';
    connectionNote: string | null;
    intervalMinutes: number;
    running: boolean;
    lastAttempt: JobSummary | null;
    lastCompleted: JobSummary | null;
    lastSuccess: JobSummary | null;
    sheets: SheetBreakdown[];
    openIssues: { total: number; conflicts: number; errors: number; warnings: number };
    issueGroups: IssueGroup[];
  };
  inventorySync: {
    automatic: boolean;
    intervalMinutes: number;
    running: boolean;
    nextRunAt: string | null;
    categories: InventoryCategoryHealth[];
  };
  replica: {
    enabled: boolean;
    state: string | null;
    lastSuccessAt: string | null;
    consecutiveFailures: number;
    nextAttemptAt: string | null;
    message: string | null;
  } | null;
  backups: { lastVerifiedAt: string | null; lastAttemptAt: string | null; lastStatus: string | null };
}

/** GET /system-health/issues: one open or resolved business-sheet issue. */
export interface HealthIssue {
  id: number;
  sheet: string;
  row: number | null;
  column: string | null;
  businessKey: string | null;
  severity: IssueSeverity;
  code: string;
  message: string;
  rawValue: string | null;
  existingValue: unknown;
  incomingValue: unknown;
  firstSeen: string;
  resolvedAt: string | null;
  resolution: string | null;
}

/** GET /system-health/quarantine: an inventory sheet row the stock does not count. */
export interface QuarantineEntry {
  id: number;
  category: string;
  sourceTab: string;
  sourceRow: number | null;
  reasonCode: string | null;
  reason: string;
  status: string;
  firstSeen: string;
  lastSeen: string | null;
  cells: string[];
}

export const CONNECTION_LABEL: Record<Diagnostics['businessSync']['connection'], string> = {
  SERVICE_ACCOUNT: 'Service account',
  API_KEY: 'API key (read-only)',
  NOT_CONFIGURED: 'Not configured',
};

/** The same tones the Google Sheets sync screen gives each severity. */
export const SEVERITY_TONE: Record<IssueSeverity, 'warning' | 'danger' | 'info'> = {
  CONFLICT: 'warning',
  ERROR: 'danger',
  WARNING: 'info',
};

/** `Every 30 minutes` */
export const everyMinutes = (n: number): string => (n === 1 ? 'Every minute' : `Every ${count(n)} minutes`);

/** A resolve, ignore or reopen note: 3 to 500 characters, as the server requires. */
export const NOTE_MIN = 3;
export const NOTE_MAX = 500;

export function noteProblem(note: string): string | null {
  const n = note.trim().length;
  if (n < NOTE_MIN) return `Write at least ${NOTE_MIN} characters: the note is kept in the audit trail.`;
  if (n > NOTE_MAX) return `Keep the note to ${NOTE_MAX} characters (it has ${n}).`;
  return null;
}

/** A sheet's breakdown that needs a look: anything rejected or in conflict. */
export const sheetNeedsLook = (s: Pick<SheetBreakdown, 'rejected' | 'conflicts'>): boolean => s.rejected > 0 || s.conflicts > 0;

/* ── An inventory refresh's result (POST /inventory/sync/:category, /inventory/sync-all) ── */

export interface InventoryRunTab { tab: string; status: string; message?: string; reversed: number }

export interface InventoryRunResult {
  category: string;
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED';
  dryRun?: boolean;
  durationMs: number;
  transactionsImported: number;
  quarantinedRecords: number;
  tabs: InventoryRunTab[];
  reconciliation: { checked: number; matched: number; mismatched: number };
  purchaseStock?: { unitMismatches: Array<{ itemCode: string; itemUom: string | null; leftOut: string; aligned: boolean }> };
  errorMessage?: string;
}

/** The tabs a run left unapplied, with the reason the run gave for each. */
export const blockedTabsOf = (r: Pick<InventoryRunResult, 'tabs'>): Array<{ tab: string; message: string }> =>
  r.tabs.filter((t) => t.status === 'BLOCKED').map((t) => ({ tab: t.tab.trim(), message: t.message ?? 'Not applied.' }));

/**
 * The headline of a refresh: a dry run never claims a change, and a run with a
 * blocked tab or a failure is never called a success.
 */
export function inventoryRunHeadline(results: InventoryRunResult[], dryRun: boolean): { tone: 'success' | 'attention' | 'danger'; title: string } {
  const failed = results.filter((r) => r.status === 'FAILED').length;
  const partial = results.filter((r) => r.status !== 'FAILED' && (r.status === 'PARTIAL' || blockedTabsOf(r).length > 0)).length;
  const many = results.length !== 1;
  const what = many ? `${dryRun ? 'Dry run' : 'Refresh'} of every category` : `${results[0]!.category} ${dryRun ? 'dry run' : 'refresh'}`;
  const ofAll = (n: number) => (many ? `: ${n} of ${results.length}` : '');
  const unchanged = dryRun ? ' Nothing was changed.' : '';
  if (failed > 0) return { tone: 'danger', title: `${what}${ofAll(failed)} did not finish.${unchanged}` };
  if (partial > 0) return { tone: 'attention', title: `${what}${ofAll(partial)} ${dryRun ? 'would leave' : 'left'} a tab unapplied.${unchanged}` };
  return { tone: 'success', title: `${what} finished.${unchanged}` };
}
