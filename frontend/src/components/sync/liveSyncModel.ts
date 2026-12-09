/**
 * Live Sync header (p7/live, 3-Dec-2026, "even when sync is ON, live data is not fetched"):
 * the rules behind the top bar's Live Sync control, kept apart from the component so they
 * are unit-tested (liveSyncModel.test.ts).
 *
 *  - the toggle never shows ON (or OFF) before the server has said which: a neutral
 *    "checking" look until GET /google-sync/status answers;
 *  - the badge says what the sheet READS say (backend google-sync/live-status.ts):
 *    OFF / UPDATING / UP TO DATE / DELAYED / ERROR. Refused rows and open issues are an
 *    informational count, never a warning colour;
 *  - when a run finishes that created or updated something (seen by the status poll: the
 *    newest run changed), the open registers refetch themselves (invalidateLiveRegisters).
 */
import type { QueryClient, QueryKey } from '@tanstack/react-query';

/** GET /google-sync/status → data.live (backend LiveSyncSummary). */
export type LiveState = 'OFF' | 'UPDATING' | 'ERROR' | 'UP_TO_DATE' | 'DELAYED';

export interface LiveRun {
  id: number;
  status: string;
  trigger: string;
  startedAt: string;
  finishedAt: string;
  created: number;
  updated: number;
  refused: number;
  conflicts: number;
  readFailedTabs: string[];
}

export interface LiveSummary {
  state: LiveState;
  reason: string | null;
  enabled: boolean;
  configured: boolean;
  running: boolean;
  intervalMinutes: number;
  lastRun: LiveRun | null;
  lastRunAt: string | null;
  lastCheckedAt: string | null;
  lastCheckResult: 'UNCHANGED' | 'CHANGED' | 'READ_FAILED' | null;
  lastSuccessfulReadAt: string | null;
  nextRunAt: string | null;
  pausedTabs: string[];
  openIssues: number;
}

/** Badge tones; the colours are tokens.css --tone-<token>-* (see TONE_TOKEN). */
export type Tone = 'success' | 'info' | 'warning' | 'danger' | 'neutral';

/** `warning` is the amber set, which tokens.css calls `pending`. */
export const TONE_TOKEN: Record<Tone, string> = { success: 'success', info: 'info', warning: 'pending', danger: 'danger', neutral: 'neutral' };

export interface LiveLook {
  /** Short word on the header pill. */
  label: string;
  tone: Tone;
}

/* ── The toggle ─────────────────────────────────────────────────────────────── */

export type ToggleView = 'LOADING' | 'ON' | 'OFF';

/** ON / OFF only once the server said so; never ON by default (it used to be `enabled ?? true`). */
export function toggleView(status: { enabled?: unknown } | undefined): ToggleView {
  if (!status || typeof status.enabled !== 'boolean') return 'LOADING';
  return status.enabled ? 'ON' : 'OFF';
}

/* ── The badge ──────────────────────────────────────────────────────────────── */

export const LIVE_LOOK: Record<LiveState, LiveLook> = {
  OFF: { label: 'Off', tone: 'neutral' },
  UPDATING: { label: 'Updating', tone: 'info' },
  UP_TO_DATE: { label: 'Up to date', tone: 'success' },
  DELAYED: { label: 'Delayed', tone: 'warning' },
  ERROR: { label: 'Error', tone: 'danger' },
};

const CHECKING: LiveLook = { label: 'Checking…', tone: 'neutral' };

const isLiveState = (v: unknown): v is LiveState =>
  typeof v === 'string' && Object.prototype.hasOwnProperty.call(LIVE_LOOK, v);

/**
 * The badge for a status answer. An older server (no `live` block) is described from the
 * plain fields only: toggle off or not configured -> OFF, otherwise checking (never a
 * guessed "up to date").
 */
export function liveLook(status: { enabled?: boolean; configured?: boolean; live?: LiveSummary | null } | undefined): LiveLook {
  if (!status) return CHECKING;
  const live = status.live;
  if (live && isLiveState(live.state)) return LIVE_LOOK[live.state];
  if (status.enabled === false || status.configured === false) return LIVE_LOOK.OFF;
  return CHECKING;
}

/** "3 tabs paused" (per-tab switches that are off), or null when none is. */
export function pausedTabsText(live: Pick<LiveSummary, 'pausedTabs'> | null | undefined): string | null {
  const n = live?.pausedTabs?.length ?? 0;
  if (n === 0) return null;
  return `${n} tab${n === 1 ? '' : 's'} paused`;
}

/** The newest run's counts in one line: "2 created, 5 updated · 94 refused, 1093 conflicts (for review)". */
export function runCountsText(run: LiveRun | null | undefined): string | null {
  if (!run) return null;
  const main = `${run.created} created, ${run.updated} updated`;
  const info = run.refused > 0 || run.conflicts > 0 ? ` · ${run.refused} refused, ${run.conflicts} conflicts (for review)` : '';
  return main + info;
}

/* ── Registers refresh ──────────────────────────────────────────────────────── */

/** What the status poll remembers of the newest run between two answers. */
export interface RunStamp {
  id: number;
  finishedAt: string;
}

export const runStamp = (live: LiveSummary | null | undefined): RunStamp | null =>
  live?.lastRun ? { id: live.lastRun.id, finishedAt: live.lastRun.finishedAt } : null;

/**
 * Whether the registers on screen must refetch: Live Sync is ON and a run that the
 * previous answer had not seen finished with something created or updated. The first
 * answer after the page loads (no previous stamp) refreshes nothing: the page has just
 * fetched its own data.
 */
export function shouldRefreshRegisters(prev: RunStamp | null | undefined, live: LiveSummary | null | undefined): boolean {
  if (!live || !live.enabled || !live.lastRun || prev === undefined) return false;
  const run = live.lastRun;
  const isNew = !prev || prev.id !== run.id || prev.finishedAt !== run.finishedAt;
  return isNew && (run.created > 0 || run.updated > 0);
}

/**
 * The query families of the registers a sheet run can change (query keys of the pages:
 * Indent, PO, GRN, QC, Requisition, Store / Requisition queue, Direct issue, Auto-indent,
 * Inventory, Items and the item pickers / item search, Home work list). Single records
 * (['indent', id] and the like) and the edit forms are left alone: a form fills itself once
 * from its first data and must not be reloaded under the user.
 */
export const LIVE_REFRESH_FAMILIES: readonly string[] = [
  'indents', 'indents-eligible-lines', 'indent-pending-lines',
  'purchase-orders', 'po-indent-exceptions',
  'grn', 'grn-due', 'grn-labels', 'grn-po-items-pending',
  'qc-inspections', 'qc-stats',
  'requisitions', 'inventory-requisition-queue',
  'direct-issues',
  'auto-indents', 'auto-indents-stats',
  'inventory-stock', 'inventory-overview', 'inventory-category-summary', 'inventory-category-items',
  'inventory-category-txns', 'inventory-ledger',
  'items', 'suppliers',
  'home-work',
];

const FAMILY_SET = new Set(LIVE_REFRESH_FAMILIES);

/** Option lists of the GRN form (its PO-line and supplier pickers): a form is not reloaded under the user. */
const FORM_KEYS: ReadonlyArray<readonly [string, string]> = [['grn', 'po-items'], ['grn', 'eligible-suppliers']];

export const isLiveRefreshKey = (key: QueryKey): boolean =>
  (key[0] === 'lookups' && key[1] === 'indent-types') ||
  (FAMILY_SET.has(String(key[0])) && !FORM_KEYS.some(([a, b]) => key[0] === a && key[1] === b));

/**
 * Marks every register query stale and refetches the ones on screen (react-query's
 * default refetchType 'active'); the rest refetch when they are next shown.
 */
export function invalidateLiveRegisters(qc: QueryClient): Promise<void> {
  return qc.invalidateQueries({ predicate: (q) => isLiveRefreshKey(q.queryKey) });
}
