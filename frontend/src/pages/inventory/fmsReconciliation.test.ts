import { describe, it, expect } from 'vitest';
import { BUCKET_META, CATEGORY_OPTIONS, RECON_BUCKETS, apiFilters, bucketSub, type ReconSummary } from './fmsReconciliation';

const summary = (over: Partial<ReconSummary['detail']> = {}): ReconSummary => ({
  erpRecords: { lines: 10, keys: 9, qty: 1190 },
  fmsRecords: { rows: 9, keys: 6, qty: 1154 },
  buckets: Object.fromEntries(RECON_BUCKETS.map((k) => [k, { count: 0, erpQty: 0, fmsQty: 0 }])) as ReconSummary['buckets'],
  detail: {
    erpDuplicateKeys: 1, fmsDuplicateKeys: 2, untrackedErpOnlyKeys: 3, noReferenceWithCandidate: 4,
    pendingQuarantine: 5, pendingErp: 6, failedSyncErrors: 7, failedQuarantine: 8, totalRows: 15, ...over,
  },
  scope: { fmsTabs: [], grnTabCategories: ['RM', 'GENERAL'] },
  generatedAt: '2026-11-28T09:00:00Z',
  elapsedMs: 10,
});

describe('FMS reconciliation helpers', () => {
  it('labels every bucket the API serves, each once', () => {
    expect(RECON_BUCKETS).toEqual([
      'matched', 'qty_mismatch', 'missing_erp', 'missing_fms', 'duplicates', 'no_reference',
      'double_posted', 'pending', 'completed', 'failed',
    ]);
    const labels = RECON_BUCKETS.map((k) => BUCKET_META[k].label);
    expect(new Set(labels).size).toBe(labels.length);
    for (const k of RECON_BUCKETS) expect(BUCKET_META[k].explain.length, k).toBeGreaterThan(20);
    expect(CATEGORY_OPTIONS.map((o) => o.value)).toEqual(['ALL', 'RM', 'GENERAL', 'TRADING', 'FG', 'WIP']);
  });

  it('sends only the filters that are set', () => {
    expect(apiFilters({ category: 'ALL', from: '', to: '', search: '  ' })).toEqual({});
    expect(apiFilters({ category: 'RM', from: '2026-11-01', to: '2026-11-30', search: ' ZG/RM ' }))
      .toEqual({ category: 'RM', from: '2026-11-01', to: '2026-11-30', search: 'ZG/RM' });
  });

  it('explains what each tile count is made of', () => {
    const s = summary();
    s.buckets.qty_mismatch = { count: 1, erpQty: 50, fmsQty: 40.5 };
    s.buckets.matched = { count: 4, erpQty: 142, fmsQty: 142 };
    const n = (v: number) => String(v);
    expect(bucketSub(undefined, 'matched', n)).toBeUndefined();
    expect(bucketSub(s, 'qty_mismatch', n)).toBe('ERP 50 vs FMS 40.5');
    expect(bucketSub(s, 'duplicates', n)).toBe('2 FMS · 1 ERP keys');
    expect(bucketSub(s, 'no_reference', n)).toBe('4 with a candidate GRN');
    expect(bucketSub(s, 'pending', n)).toBe('6 ERP · 5 awaiting verification');
    expect(bucketSub(s, 'failed', n)).toBe('7 sync errors · 8 quarantined');
    expect(bucketSub(s, 'missing_fms', n)).toBe('3 more of untracked categories');
    expect(bucketSub(s, 'matched', n, (v) => `${v} kg`)).toBe('Qty 142 kg');
    expect(bucketSub(s, 'completed', n)).toBeUndefined();
  });
});
