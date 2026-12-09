import { describe, expect, it } from 'vitest';
import { QueryClient, QueryObserver, type QueryKey } from '@tanstack/react-query';
import {
  GC_TIME, RECORD_GC_TIME, STALE, applyQueryPolicy, clearSessionData, createAppQueryClient, invalidateAfterWrite, invalidateOnWrites,
  isListKey, listPlaceholder, noteShown, screenOf, writeScope,
} from './queryPolicy';

const tick = (ms = 0) => new Promise<void>((r) => { setTimeout(r, ms); });

describe('cache policy', () => {
  it('keeps every query an hour, and trusts each class of data for its own time', () => {
    const qc = createAppQueryClient();
    // A single record (detail page, edit form) keeps the release's 5 minutes; every screen family an hour.
    expect(qc.getDefaultOptions().queries?.gcTime).toBe(RECORD_GC_TIME);
    expect(RECORD_GC_TIME).toBe(5 * 60_000);
    for (const key of [['indent', '5'], ['purchase-order', '7'], ['grn-doc', '9'], ['requisition', '3']]) {
      expect(qc.defaultQueryOptions({ queryKey: key }).gcTime).toBe(RECORD_GC_TIME);
    }
    expect(qc.defaultQueryOptions({ queryKey: ['report-data', 'po-register', {}] }).gcTime).toBe(GC_TIME);
    expect(qc.defaultQueryOptions({ queryKey: ['lookups', 'options'] }).gcTime).toBe(GC_TIME);
    expect(GC_TIME).toBeGreaterThanOrEqual(30 * 60_000);
    const stale = (key: unknown[]) => qc.defaultQueryOptions({ queryKey: key }).staleTime;
    expect(stale(['lookups', 'options'])).toBe(STALE.master);
    expect(stale(['settings'])).toBe(STALE.master);
    expect(stale(['items', 'search', '', null, 250, 0])).toBe(STALE.picker);
    expect(stale(['items', '?page=1&pageSize=25'])).toBe(STALE.list);
    expect(stale(['analytics', 'kpis', ''])).toBe(STALE.dashboard);
    expect(stale(['purchase-orders', '?page=1&pageSize=25&view=all'])).toBe(STALE.list);
    expect(stale(['something-else'])).toBe(STALE.default);
    expect(STALE.master).toBe(30 * 60_000);
    expect(STALE.list).toBeGreaterThanOrEqual(60_000);
    expect(STALE.list).toBeLessThanOrEqual(120_000);
    expect(STALE.dashboard).toBeGreaterThanOrEqual(2 * 60_000);
    expect(qc.defaultQueryOptions({ queryKey: ['indents', '?page=1'] }).gcTime).toBe(GC_TIME);
  });

  it('registers and pickers refetch (when stale) as the window regains focus; records, masters and dashboards do not', () => {
    const qc = createAppQueryClient();
    const focus = (key: unknown[]) => qc.defaultQueryOptions({ queryKey: key }).refetchOnWindowFocus;
    for (const key of [['indents', '?page=1'], ['purchase-orders', '?view=all'], ['grn', '?page=1'], ['qc-inspections', '?p=1'],
      ['requisitions', 'all', '?p=1'], ['direct-issues', '?p=1'], ['auto-indents', '?p=1'], ['inventory-stock', '?p=1'], ['items', 'search', 'x']]) {
      expect(focus(key), JSON.stringify(key)).toBe(true);
    }
    for (const key of [['indent', '5'], ['lookups', 'options'], ['analytics', 'kpis'], ['something-else']]) {
      expect(focus(key), JSON.stringify(key)).toBe(false);
    }
  });

  it('a screen\'s own staleTime still wins (live screens set 0)', () => {
    const qc = createAppQueryClient();
    expect(qc.defaultQueryOptions({ queryKey: ['grn-po-items-pending', '?view=pending&limit=5000'], staleTime: 0 }).staleTime).toBe(0);
  });
});

describe('list placeholder: the previous page, never another screen\'s rows nor a picker\'s', () => {
  const qc = new QueryClient();
  const queryOf = (key: QueryKey) => qc.getQueryCache().build(qc, { queryKey: key });

  it('keeps the previous page of the same list on the same screen', () => {
    const q = queryOf(['indents', '?page=1&pageSize=25']);
    noteShown(q.queryHash, '/indents');
    expect(listPlaceholder(['row'], q, '/indents')).toEqual(['row']);
  });

  it('not across views of one component (All POs -> Open POs)', () => {
    const q = queryOf(['purchase-orders', '?page=1&pageSize=25&view=all']);
    noteShown(q.queryHash, '/purchase-orders');
    expect(listPlaceholder(['all-row'], q, '/purchase-orders/pending')).toBeUndefined();
  });

  it('not across inventory tabs, which are one path', () => {
    expect(screenOf({ pathname: '/inventory', search: '?tab=rm&page=2' })).toBe('/inventory?tab=rm');
    const q = queryOf(['inventory-category-items', 'RM', { page: 1, pageSize: 25 }]);
    noteShown(q.queryHash, '/inventory?tab=rm');
    expect(listPlaceholder(['rm'], q, '/inventory?tab=fg')).toBeUndefined();
    expect(listPlaceholder(['rm'], q, '/inventory?tab=rm')).toEqual(['rm']);
  });

  it('never for a form\'s picker or a record', () => {
    expect(isListKey(['grn', 'po-items', 'abc', 1, null, null, null, 'pending'])).toBe(false);
    expect(isListKey(['items', 'search', 'bolt', null, 250, 0])).toBe(false);
    expect(isListKey(['items', 'by-id', ['1']])).toBe(false);
    expect(isListKey(['indents', 'eligible-lines', 'picker', ''])).toBe(false);
    expect(isListKey(['inventory-category-items', 'RM', 'pick', ''])).toBe(false);
    expect(isListKey(['grn', '?page=2&pageSize=25'])).toBe(true);
    expect(isListKey(['requisitions', 'mine', '?page=1&pageSize=25&view=mine'])).toBe(true);
    const picker = queryOf(['items', 'search', 'bo', null, 250, 0]);
    noteShown(picker.queryHash, '/indents/new');
    expect(listPlaceholder(['bolt'], picker, '/indents/new')).toBeUndefined();
  });

  it('a screen keeps the previous page on screen while the next one loads', async () => {
    const policy = applyQueryPolicy(new QueryClient());
    let resolveNext!: (v: string[]) => void;
    const obs = new QueryObserver(policy, { queryKey: ['grn', '?page=1&pageSize=25'], queryFn: async () => ['page-1'] });
    const unsubscribe = obs.subscribe(() => {});
    await tick(1);
    expect(obs.getCurrentResult().data).toEqual(['page-1']);
    obs.setOptions({ queryKey: ['grn', '?page=2&pageSize=25'], queryFn: () => new Promise<string[]>((r) => { resolveNext = r; }) });
    const during = obs.getCurrentResult();
    expect(during.isPlaceholderData).toBe(true);
    expect(during.data).toEqual(['page-1']);
    resolveNext(['page-2']);
    await tick(1);
    expect(obs.getCurrentResult().data).toEqual(['page-2']);
    unsubscribe();
  });
});

describe('writes make the cache stale', () => {
  it('sorts writes by what they can change', () => {
    expect(writeScope('/auth/login')).toBe('none');
    expect(writeScope('/me/table-preferences/indent.list')).toBe('none');
    expect(writeScope('/me/2fa/setup')).toBe('none');
    expect(writeScope('/documents/po/12/prints')).toBe('none');
    expect(writeScope('/notifications/4/read')).toBe('notifications');
    expect(writeScope('/grn/12/post')).toBe('documents');
    expect(writeScope('/requisitions/5/issue')).toBe('documents');
    expect(writeScope('/inventory/direct-issues')).toBe('documents');
    expect(writeScope('/job-work/fms/outward')).toBe('documents');
    expect(writeScope('/lookups/UOM')).toBe('everything');
    expect(writeScope('/users/9')).toBe('everything');
    expect(writeScope('/io/import/items?mode=commit')).toBe('everything');
    expect(writeScope('/google-sync/run')).toBe('everything');
  });

  it('a document write marks transactional data stale, keeps the masters, and refetches what is on screen', async () => {
    const qc = new QueryClient();
    qc.setQueryData(['purchase-orders', '?page=1'], ['po']);
    qc.setQueryData(['inventory-stock', { page: 1 }], ['stock']);
    qc.setQueryData(['lookups', 'options'], { UOM: [] });
    let refetched = 0;
    const obs = new QueryObserver(qc, { queryKey: ['grn', '?page=1'], queryFn: async () => { refetched++; return ['grn']; }, staleTime: 60_000 });
    const unsubscribe = obs.subscribe(() => {});
    await tick(1);
    expect(refetched).toBe(1);
    await invalidateAfterWrite(qc, '/grn/12/post');
    expect(refetched).toBe(2);
    expect(qc.getQueryState(['purchase-orders', '?page=1'])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['inventory-stock', { page: 1 }])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['lookups', 'options'])?.isInvalidated).toBe(false);
    await invalidateAfterWrite(qc, '/lookups/UOM');
    expect(qc.getQueryState(['lookups', 'options'])?.isInvalidated).toBe(true);
    unsubscribe();
  });

  it('a query the write\'s own screen is refetching is not asked twice', async () => {
    const qc = new QueryClient();
    let calls = 0;
    const obs = new QueryObserver(qc, { queryKey: ['indents', '?page=1'], queryFn: async () => { calls++; await tick(5); return calls; }, staleTime: 60_000 });
    const unsubscribe = obs.subscribe(() => {});
    await tick(10);
    expect(calls).toBe(1);
    // The mutation's onSuccess invalidates its own list, then the write notice arrives.
    void qc.invalidateQueries({ queryKey: ['indents'] });
    invalidateOnWrites(qc, (fn) => fn())('/indents/7/approve');
    await tick(10);
    expect(calls).toBe(2);
    unsubscribe();
  });

  it('a sign-in or a table layout change refetches nothing', async () => {
    const qc = new QueryClient();
    qc.setQueryData(['grn', '?page=1'], ['grn']);
    await invalidateAfterWrite(qc, '/auth/login');
    await invalidateAfterWrite(qc, '/me/table-preferences/grn.list');
    expect(qc.getQueryState(['grn', '?page=1'])?.isInvalidated).toBe(false);
  });
});

describe('sign-out clears the session', () => {
  it('drops every query and mutation of the previous user', async () => {
    const qc = createAppQueryClient();
    qc.setQueryData(['lookups', 'options'], { DEPARTMENT: [{ id: 1 }] });
    qc.setQueryData(['purchase-orders', '?page=1'], ['secret-po']);
    qc.setQueryData(['settings'], { 'company.name': 'X' });
    await qc.getMutationCache().build(qc, { mutationFn: async () => 1 }).execute(undefined);
    expect(qc.getQueryCache().getAll()).toHaveLength(3);
    await clearSessionData(qc);
    expect(qc.getQueryCache().getAll()).toHaveLength(0);
    expect(qc.getMutationCache().getAll()).toHaveLength(0);
  });

  it('a query still on screen (another user signed in at once) is emptied and fetched again', async () => {
    const qc = createAppQueryClient();
    let user = 'A';
    const obs = new QueryObserver(qc, { queryKey: ['indents', '?page=1&pageSize=25'], queryFn: async () => [`rows of ${user}`] });
    const unsubscribe = obs.subscribe(() => {});
    await tick(1);
    expect(obs.getCurrentResult().data).toEqual(['rows of A']);
    user = 'B';
    await clearSessionData(qc);
    await tick(1);
    expect(obs.getCurrentResult().data).toEqual(['rows of B']);
    unsubscribe();
  });
});
