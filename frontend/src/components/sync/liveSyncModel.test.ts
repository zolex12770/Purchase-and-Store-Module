import { describe, it, expect } from 'vitest';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import {
  LIVE_LOOK, invalidateLiveRegisters, isLiveRefreshKey, liveLook, pausedTabsText, runCountsText, runStamp,
  shouldRefreshRegisters, toggleView, type LiveRun, type LiveSummary,
} from './liveSyncModel';

const run = (o: Partial<LiveRun> = {}): LiveRun => ({
  id: 10, status: 'PARTIAL', trigger: 'SCHEDULED', startedAt: '2026-12-03T03:00:00.000Z', finishedAt: '2026-12-03T03:02:30.000Z',
  created: 0, updated: 0, refused: 94, conflicts: 1093, readFailedTabs: [], ...o,
});
const live = (o: Partial<LiveSummary> = {}): LiveSummary => ({
  state: 'UP_TO_DATE', reason: null, enabled: true, configured: true, running: false, intervalMinutes: 15,
  lastRun: run(), lastRunAt: run().finishedAt, lastCheckedAt: null, lastCheckResult: null, lastSuccessfulReadAt: run().finishedAt,
  nextRunAt: null, pausedTabs: [], openIssues: 2300, ...o,
});

describe('the Live Sync toggle', () => {
  it('is neutral until the server said ON or OFF (never ON by default)', () => {
    expect(toggleView(undefined)).toBe('LOADING');
    expect(toggleView({})).toBe('LOADING');
    expect(toggleView({ enabled: 'yes' })).toBe('LOADING');
    expect(toggleView({ enabled: true })).toBe('ON');
    expect(toggleView({ enabled: false })).toBe('OFF');
  });
});

describe('the Live Sync badge: status -> words and tone', () => {
  it('maps each live state', () => {
    const shown = (state: LiveSummary['state']) => {
      const l = liveLook({ enabled: true, configured: true, live: live({ state }) });
      return [l.label, l.tone];
    };
    expect(shown('OFF')).toEqual(['Off', 'neutral']);
    expect(shown('UPDATING')).toEqual(['Updating', 'info']);
    expect(shown('UP_TO_DATE')).toEqual(['Up to date', 'success']);
    expect(shown('DELAYED')).toEqual(['Delayed', 'warning']);
    expect(shown('ERROR')).toEqual(['Error', 'danger']);
  });

  it('refused rows, conflicts and open issues never colour it: a PARTIAL run the server calls UP_TO_DATE stays green', () => {
    const l = liveLook({ enabled: true, configured: true, live: live({ lastRun: run({ refused: 94, conflicts: 1093 }), openIssues: 2300 }) });
    expect(l).toEqual(LIVE_LOOK.UP_TO_DATE);
  });

  it('before the first answer, or from an older server, never guesses "up to date"', () => {
    expect(liveLook(undefined).label).toBe('Checking…');
    expect(liveLook({ enabled: true, configured: true }).label).toBe('Checking…');
    expect(liveLook({ enabled: false, configured: true })).toEqual(LIVE_LOOK.OFF);
    expect(liveLook({ enabled: true, configured: false })).toEqual(LIVE_LOOK.OFF);
    expect(liveLook({ enabled: true, configured: true, live: { ...live(), state: 'SOMETHING' as never } }).label).toBe('Checking…');
  });

  it('says how many tabs are paused, and the run counts as information', () => {
    expect(pausedTabsText(live())).toBeNull();
    expect(pausedTabsText(live({ pausedTabs: ['GRN'] }))).toBe('1 tab paused');
    expect(pausedTabsText(live({ pausedTabs: ['GRN', 'Machine', 'Terms'] }))).toBe('3 tabs paused');
    expect(runCountsText(run({ created: 2, updated: 5 }))).toBe('2 created, 5 updated · 94 refused, 1093 conflicts (for review)');
    expect(runCountsText(run({ refused: 0, conflicts: 0 }))).toBe('0 created, 0 updated');
    expect(runCountsText(null)).toBeNull();
  });
});

describe('registers refresh after a run', () => {
  it('only when Live Sync is ON and a NEW run created or updated something', () => {
    const changed = live({ lastRun: run({ id: 11, created: 1 }) });
    // First answer after load: the page has just fetched its own data.
    expect(shouldRefreshRegisters(undefined, changed)).toBe(false);
    // A new run (new id) with changes.
    expect(shouldRefreshRegisters(runStamp(live()), changed)).toBe(true);
    // The same run seen again.
    expect(shouldRefreshRegisters(runStamp(changed), changed)).toBe(false);
    // Same id but finished again (an orphan closed later would not count; a re-finished row would).
    expect(shouldRefreshRegisters({ id: 11, finishedAt: 'earlier' }, changed)).toBe(true);
    // A new run that changed nothing.
    expect(shouldRefreshRegisters(runStamp(live()), live({ lastRun: run({ id: 12 }) }))).toBe(false);
    // Updated only.
    expect(shouldRefreshRegisters(runStamp(live()), live({ lastRun: run({ id: 12, updated: 3 }) }))).toBe(true);
    // No previous run at all, then one with changes.
    expect(shouldRefreshRegisters(null, changed)).toBe(true);
    // Live Sync OFF: nothing.
    expect(shouldRefreshRegisters(runStamp(live()), { ...changed, enabled: false })).toBe(false);
    expect(shouldRefreshRegisters(runStamp(live()), null)).toBe(false);
  });

  it('covers the registers a sheet run can change, and not records or forms', () => {
    for (const key of [
      ['indents', '?page=1'], ['indent-pending-lines', '?x'], ['purchase-orders', '?view=all'], ['grn', '?page=1'], ['grn-due', '?q'],
      ['qc-inspections', '?p=1'], ['requisitions', 'all', '?p=1'], ['inventory-requisition-queue', {}], ['direct-issues', '?p=1'],
      ['auto-indents', '?p=1'], ['inventory-stock', '?p=1'], ['inventory-category-items', 'RM', '?p'], ['items', 'search', 'x', null, 250, 0],
      ['items', 'picker-search', 'x'], ['lookups', 'indent-types', 'item-master', 'current'],
    ]) {
      expect(isLiveRefreshKey(key), JSON.stringify(key)).toBe(true);
    }
    for (const key of [['indent', '5'], ['purchase-order', '7'], ['grn-doc', '9'], ['grn', 'po-items', 'x'], ['grn', 'eligible-suppliers', ''],
      ['lookups', 'options'], ['sync', 'status'], ['system-health', 'status'], ['settings']]) {
      expect(isLiveRefreshKey(key), JSON.stringify(key)).toBe(false);
    }
  });

  it('refetches the registers on screen and marks the rest stale', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    const calls: Record<string, number> = {};
    const fn = (name: string) => async () => { calls[name] = (calls[name] ?? 0) + 1; return name; };
    // On screen: the PO register and an indent record.
    const po = new QueryObserver(qc, { queryKey: ['purchase-orders', '?view=all'], queryFn: fn('po') });
    const rec = new QueryObserver(qc, { queryKey: ['indent', '5'], queryFn: fn('indent') });
    const unsubPo = po.subscribe(() => undefined);
    const unsubRec = rec.subscribe(() => undefined);
    // Cached, not on screen: the GRN register.
    await qc.prefetchQuery({ queryKey: ['grn', '?page=1'], queryFn: fn('grn') });
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual({ po: 1, indent: 1, grn: 1 });

    await invalidateLiveRegisters(qc);
    expect(calls).toEqual({ po: 2, indent: 1, grn: 1 });
    expect(qc.getQueryState(['grn', '?page=1'])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['indent', '5'])?.isInvalidated).toBe(false);
    unsubPo();
    unsubRec();
  });
});
