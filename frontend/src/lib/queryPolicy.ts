/**
 * How long fetched data is kept and trusted, per class of data, and what a write makes stale
 * (package perf, 2026-11-29). One place, so the login prefetch (lib/bootstrap.ts) and the
 * screens agree on it.
 *
 * Before: every query was fresh for 30 s and dropped 5 minutes after its screen closed, so a
 * tab opened again after a coffee break started from an empty skeleton, and a page change in
 * a list blanked the table until the next page came.
 *
 *   gcTime     one hour for every screen's data (FAMILY_CLASS: lists, dashboards, masters,
 *              pickers): a tab opened again within the hour paints at once from the cache (and
 *              refreshes in the background when its data is stale). A single record (indent,
 *              PO, GRN, requisition detail and edit form: ['indent', id] …) keeps the release's
 *              5 minutes (RECORD_GC_TIME): an edit form fills itself once from the first data it
 *              gets, so it must not start from a copy an hour old;
 *   staleTime  per class of data (STALE): masters 30 minutes, dashboards 3 minutes, lists
 *              90 seconds, item / supplier pickers 60 seconds as before (they carry live stock,
 *              which other users change; a picker still paints at once from the cache and
 *              refreshes in the background). A screen's own staleTime,
 *              where it sets one (live screens set 0), still wins;
 *   lists      keep the page on screen while the next page, sort or filter loads
 *              (listPlaceholder) — but never another screen's rows, nor a picker's: the PO
 *              list's three views and the requisition list's four scopes are one component,
 *              and keeping the previous view's rows would show "All" orders under "Open POs";
 *              a form's picker (PO lines of a GRN, items of an indent) never shows the
 *              previous search's options, which could be picked by mistake;
 *   writes     any successful write (api.ts setDataWriteListener) marks every cached query
 *              stale and refetches the ones on screen (invalidateAfterWrite), so the longer
 *              staleTime never hides a change made in this browser; changes made elsewhere
 *              show within the class's staleTime, as before within 30 s.
 */
import { QueryClient, type Query, type QueryKey } from '@tanstack/react-query';
import { shouldRetryQuery } from './queryRetry';

const MINUTE = 60_000;

/** A query nobody shows is dropped after an hour (it was 5 minutes). */
export const GC_TIME = 60 * MINUTE;
/** Everything outside FAMILY_CLASS (single records, detail panels): as before, 5 minutes. */
export const RECORD_GC_TIME = 5 * MINUTE;

export const STALE = {
  /** Lookups (departments, cost centres, indent types, UOMs …), users, settings, catalogues. */
  master: 30 * MINUTE,
  /** The item and supplier pickers: they carry live stock (live_stock_qty) and supplier details, so 60 s as before. */
  picker: 60_000,
  /** KPI and chart panels. */
  dashboard: 3 * MINUTE,
  /** First pages of registers and lists. */
  list: 90_000,
  /** Anything not classified. */
  default: 30_000,
} as const;
export type DataClass = keyof typeof STALE;

/** The classes that refetch (when stale) as the window regains focus; everything else does not (createAppQueryClient). */
export const REFETCH_ON_FOCUS: ReadonlySet<DataClass> = new Set<DataClass>(['list', 'picker']);

/**
 * Query families by class. A key is matched by its leading elements (react-query
 * setQueryDefaults, applied in this order, later entries overriding earlier ones), so
 * ['items', 'search'] (the picker) follows ['items'] (the register).
 */
export const FAMILY_CLASS: ReadonlyArray<readonly [QueryKey, DataClass]> = [
  [['lookups'], 'master'],
  [['settings'], 'master'],
  [['reports-catalog'], 'master'],
  [['report-data'], 'list'],
  [['jw-fms-filters'], 'master'],
  [['suppliers'], 'list'],
  [['suppliers', 'search'], 'picker'],
  [['suppliers', 'by-id'], 'picker'],
  [['items'], 'list'],
  [['items', 'search'], 'picker'],
  [['items', 'by-id'], 'picker'],
  [['analytics'], 'dashboard'],
  [['job-work-kpis'], 'dashboard'],
  [['job-work-charts'], 'dashboard'],
  [['inventory-overview'], 'dashboard'],
  [['inventory-category-summary'], 'dashboard'],
  [['auto-indents-stats'], 'dashboard'],
  [['qc-stats'], 'dashboard'],
  [['indents'], 'list'],
  [['indents-eligible-lines'], 'list'],
  [['purchase-orders'], 'list'],
  [['grn'], 'list'],
  [['grn-labels'], 'list'],
  [['grn-po-items-pending'], 'list'],
  [['qc-inspections'], 'list'],
  [['requisitions'], 'list'],
  [['inventory-stock'], 'list'],
  [['inventory-ledger'], 'list'],
  [['inventory-adjustments'], 'list'],
  [['inventory-category-items'], 'list'],
  [['auto-indents'], 'list'],
  [['direct-issues'], 'list'],
  [['jw-register'], 'list'],
  [['jw-annexure'], 'list'],
  [['documents-search'], 'list'],
  [['notifs-list'], 'list'],
  [['admin-notifications'], 'list'],
  [['home-work'], 'list'],
];

/**
 * The key shape of each family's paged / sorted / filtered list, the only queries that keep
 * their previous page shown while the next loads. One list's observer always builds keys of
 * one shape, so the shape of the PREVIOUS key says whose it was: ['grn', '?page=2…'] is the
 * GRN register, ['grn', 'po-items', …] the GRN form's PO line picker (excluded).
 */
export const LIST_KEY: Readonly<Record<string, (k: QueryKey) => boolean>> = {
  indents: (k) => k.length === 2,
  'indents-eligible-lines': (k) => k.length === 2,
  'purchase-orders': (k) => k.length === 2 || k[1] === 'receipt-evidence',
  grn: (k) => k.length === 2,
  'grn-labels': (k) => k.length === 2,
  'qc-inspections': (k) => k.length === 2,
  requisitions: (k) => k.length === 3 || k[1] === 'analysis',
  suppliers: (k) => k.length === 2,
  items: (k) => k.length === 2 || k[1] === 'stock-reconciliation',
  'inventory-stock': (k) => k.length === 2,
  'inventory-ledger': (k) => k.length === 2,
  'inventory-adjustments': (k) => k.length === 2,
  'inventory-category-items': (k) => k.length === 3,
  'auto-indents': (k) => k.length === 2,
  'direct-issues': (k) => k.length === 2,
  'admin-notifications': (k) => k.length === 2,
};

export const isListKey = (k: QueryKey): boolean => {
  const rule = LIST_KEY[String(k[0])];
  return rule ? rule(k) : false;
};

/* ── Screen identity, for the list placeholder ─────────────────────────────────────── */

/**
 * The screen a query was last shown on: the path, and the ?tab= of a screen whose tabs are
 * views of one page (inventory, job work, security). Recorded when a screen starts
 * observing the query (QueryCache 'observerAdded').
 */
export function screenOf(location: { pathname: string; search: string }): string {
  const tab = new URLSearchParams(location.search).get('tab');
  return tab ? `${location.pathname}?tab=${tab}` : location.pathname;
}

const currentScreen = (): string =>
  typeof window === 'undefined' ? '' : screenOf(window.location);

/** queryHash -> the screen that last observed it. */
const shownOn = new Map<string, string>();

/** Records that the screen now on view observes this query (tests call it directly). */
export function noteShown(queryHash: string, screen = currentScreen()): void {
  shownOn.set(queryHash, screen);
}

/**
 * placeholderData for a list: the previous key's data while the next page, sort or filter
 * loads, but only for a list key (LIST_KEY) shown on this same screen. A different view of
 * the same component (PO "All" -> "Open POs", requisition "Mine" -> "Material to issue")
 * starts from its own cache or a skeleton, never from the other view's rows.
 */
export function listPlaceholder<T>(previousData: T | undefined, previousQuery: Query | undefined, screen = currentScreen()): T | undefined {
  if (previousData === undefined || !previousQuery || !isListKey(previousQuery.queryKey)) return undefined;
  const was = shownOn.get(previousQuery.queryHash);
  return was !== undefined && was === screen ? previousData : undefined;
}

/** listPlaceholder as react-query calls it (previous data, previous query); one stable function. */
const keepListPage = (previousData: unknown, previousQuery: Query | undefined): unknown => listPlaceholder(previousData, previousQuery);

/* ── Writes ────────────────────────────────────────────────────────────────────────── */

/**
 * Writes that change no business data: signing in and out, the user's own table layouts
 * and two-factor settings, print logs, a provider check. Notifications only touch the
 * notification queries.
 */
const NO_DATA_WRITE = [
  /^\/auth\//, /^\/me\/table-preferences(\/|$)/, /^\/me\/2fa(\/|$)/,
  /^\/documents\/[^/]+\/[^/]+\/prints(\/|$)/, /^\/grn\/labels\/print(\/|$)/, /^\/gstin\/provider\/check(\/|$)/,
];
const NOTIFICATION_WRITE = /^\/notifications(\/|$)/;
export const NOTIFICATION_KEYS: readonly QueryKey[] = [['notifs-count'], ['notifs-list'], ['admin-notifications'], ['notifications-unread-count']];

/**
 * The master catalogues (lookups incl. users, settings, the report catalogue): kept through
 * a document write, refreshed by a write to a master, an import, a sync run, a data repair
 * or a restore. The item and supplier pickers are NOT here: they carry live stock, which a
 * receipt or an issue changes.
 */
export const MASTER_KEYS: readonly QueryKey[] = [['lookups'], ['settings'], ['reports-catalog']];
const MASTER_WRITE = /^\/(lookups|settings|users|roles|admin\/user-rights|io|admin\/data-management|data-management|google-sync|backup)(\/|$)/;
export const isMasterKey = (k: QueryKey): boolean => MASTER_KEYS.some((m) => m[0] === k[0]);

/** What a successful write to `path` (an /api/v1 path, query string allowed) makes stale. */
export function writeScope(path: string): 'none' | 'notifications' | 'documents' | 'everything' {
  const p = path.split('?')[0]!;
  if (NO_DATA_WRITE.some((re) => re.test(p))) return 'none';
  if (NOTIFICATION_WRITE.test(p)) return 'notifications';
  return MASTER_WRITE.test(p) ? 'everything' : 'documents';
}

/**
 * After a successful write: every cached query it may have changed is marked stale and the
 * ones on screen are fetched again. A query the write's own screen is already refetching
 * (its onSuccess invalidation) is not started a second time (cancelRefetch: false), so
 * nothing is asked twice. Screens not on view refetch when next opened, showing their
 * cached rows meanwhile.
 */
export function invalidateAfterWrite(qc: QueryClient, path: string): Promise<void> {
  const scope = writeScope(path);
  if (scope === 'none') return Promise.resolve();
  if (scope === 'notifications') {
    return Promise.all(NOTIFICATION_KEYS.map((queryKey) => qc.invalidateQueries({ queryKey }, { cancelRefetch: false }))).then(() => undefined);
  }
  return qc.invalidateQueries(
    { refetchType: 'active', ...(scope === 'documents' ? { predicate: (q: Query) => !isMasterKey(q.queryKey) } : {}) },
    { cancelRefetch: false },
  );
}

/* ── The client ────────────────────────────────────────────────────────────────────── */

/** Applies the per-class staleTime, the one-hour gcTime of the screens' data and the list placeholder to a client. */
export function applyQueryPolicy(qc: QueryClient): QueryClient {
  for (const [queryKey, klass] of FAMILY_CLASS) {
    const list = queryKey.length === 1 && String(queryKey[0]) in LIST_KEY;
    qc.setQueryDefaults<unknown, Error, unknown, unknown>(queryKey, {
      staleTime: STALE[klass],
      gcTime: GC_TIME,
      ...(list ? { placeholderData: keepListPage } : {}),
      // p7/live: a register (or picker) brought back to the front refetches if it is stale, so
      // rows the sheet sync brought in show without a reload. Stale only: a list fetched less
      // than its staleTime ago is not asked again.
      ...(REFETCH_ON_FOCUS.has(klass) ? { refetchOnWindowFocus: true } : {}),
    });
  }
  // Record which screen shows each query, for listPlaceholder.
  qc.getQueryCache().subscribe((event) => {
    if (event.type === 'observerAdded') noteShown(event.query.queryHash);
    else if (event.type === 'removed') shownOn.delete(event.query.queryHash);
  });
  return qc;
}

/** The application's QueryClient: main.tsx. */
export function createAppQueryClient(): QueryClient {
  return applyQueryPolicy(new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: STALE.default,
        gcTime: RECORD_GC_TIME,
        refetchOnWindowFocus: false,
        // Never what will not fix itself, nor a request that timed out (C01): lib/queryRetry.ts.
        retry: shouldRetryQuery,
      },
      mutations: { retry: false },
    },
  }));
}

/**
 * Signing out, or another user signing in: nothing of the previous session may be shown
 * or fetched again. Requests still running are cancelled first; every query no screen
 * shows is dropped (after a sign-out that is all of them: the shell has gone), and one a
 * screen does show — only when another user signed in without signing out first — is put
 * back to no data and fetched again for the new session. Mutations are forgotten too.
 */
export async function clearSessionData(qc: QueryClient): Promise<void> {
  await qc.cancelQueries();
  qc.removeQueries({ predicate: (q) => q.getObserversCount() === 0 });
  shownOn.clear();
  qc.getMutationCache().clear();
  await qc.resetQueries();
}

/** Connects lib/api.ts's write notice to invalidateAfterWrite, after the write's own onSuccess has run. */
export function invalidateOnWrites(qc: QueryClient, schedule: (fn: () => void) => void = (fn) => { setTimeout(fn, 0); }) {
  return (path: string) => schedule(() => { void invalidateAfterWrite(qc, path); });
}
