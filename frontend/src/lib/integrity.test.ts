import { describe, it, expect } from 'vitest';
import {
  countText, entityLink, groupChecks, severityTone, statusMeta, summaryLine,
  type IntegrityCheckResult, type IntegrityReport,
} from './integrity';

const check = (o: Partial<IntegrityCheckResult>): IntegrityCheckResult => ({
  code: 'X', area: 'grns', label: 'A check', severity: 'MEDIUM', unit: 'lines', cause: 'c', decides: 'd',
  ref: null, invariant: false, verified: true, status: 'OK', count: 0, samples: [], note: null, durationMs: 1, ...o,
});

describe('integrity report rules', () => {
  it('a check that did not run shows no count, never 0', () => {
    expect(countText(check({ count: null, status: 'NOT_VERIFIED', verified: false }))).toBe('—');
    expect(countText(check({ count: null, status: 'ERROR', verified: false }))).toBe('—');
    expect(countText(check({ count: 0 }))).toBe('0');
    expect(countText(check({ count: 6561 }))).toBe('6,561');
    expect(statusMeta(check({ status: 'NOT_VERIFIED' })).label).toBe('Not verified');
    expect(statusMeta(check({ status: 'ERROR' }))).toEqual({ label: 'Could not run', tone: 'danger' });
    expect(statusMeta(check({ status: 'OK' })).label).toBe('Clean');
  });

  it('severity tones', () => {
    expect(severityTone('HIGH')).toBe('danger');
    expect(severityTone('MEDIUM')).toBe('warning');
    expect(severityTone('LOW')).toBe('neutral');
  });

  it('sample links open the document screens', () => {
    expect(entityLink('grn', 12)).toBe('/grn/12');
    expect(entityLink('po', 3)).toBe('/purchase-orders/3');
    expect(entityLink('indent', 4)).toBe('/indents/4');
    expect(entityLink('requisition', 5)).toBe('/requisitions/5');
    expect(entityLink('item', 6)).toBe('/masters/items/6');
    expect(entityLink('sync_error', 99)).toBe('/admin/sync');
    expect(entityLink('inventory_item', 1)).toBe('/inventory');
    expect(entityLink('grn', null)).toBeNull();
    expect(entityLink(null, 1)).toBeNull();
    expect(entityLink('something_else', 1)).toBeNull();
  });

  it('groups by area in a fixed order, problems first, and never hides a check that did not run', () => {
    const checks = [
      check({ code: 'G_OK', area: 'grns', status: 'OK' }),
      check({ code: 'G_LOW', area: 'grns', status: 'FINDINGS', severity: 'LOW', count: 50 }),
      check({ code: 'G_HIGH_SMALL', area: 'grns', status: 'FINDINGS', severity: 'HIGH', count: 2 }),
      check({ code: 'G_HIGH_BIG', area: 'grns', status: 'FINDINGS', severity: 'HIGH', count: 6561 }),
      check({ code: 'G_SHEET', area: 'grns', status: 'NOT_VERIFIED', verified: false, count: null }),
      check({ code: 'G_ERR', area: 'grns', status: 'ERROR', verified: false, count: null }),
      check({ code: 'I_OK', area: 'items', status: 'OK' }),
    ];
    const g = groupChecks(checks, { showClean: false });
    expect(g.map((x) => x.area)).toEqual(['items', 'grns']);
    expect(g[0]!.checks).toEqual([]);
    expect(g[0]!.hiddenClean).toBe(1);
    expect(g[1]!.checks.map((c) => c.code)).toEqual(['G_ERR', 'G_HIGH_BIG', 'G_HIGH_SMALL', 'G_LOW', 'G_SHEET']);
    expect(g[1]!.hiddenClean).toBe(1);

    const all = groupChecks(checks, { showClean: true, area: 'grns' });
    expect(all).toHaveLength(1);
    expect(all[0]!.checks.map((c) => c.code).at(-1)).toBe('G_OK');
  });

  it('the summary says what was not verified', () => {
    const r = {
      generatedAt: '2026-11-24T03:33:00Z', schemaVersion: '046_x', checks: [], notVerified: [],
      summary: { checks: 97, verified: 86, withFindings: 60, clean: 26, notVerified: 11, failed: 0, invariantFailures: 3 },
    } satisfies IntegrityReport;
    expect(summaryLine(r)).toBe('86 of 97 checks run against the database, 60 with findings, 26 clean, 11 not verified (need the Google sheets).');
    expect(summaryLine({ ...r, summary: { ...r.summary, failed: 2 } })).toContain('2 could not run');
  });
});
