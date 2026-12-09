import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashKey } from '@tanstack/react-query';
import { CHUNK_REGISTRY, PREFETCH_REGISTRY, chunkPlan, prefetchPlan, type Can } from './prefetchRegistry';
import { employeesQuery, itemSearchQuery, lookupsQuery, settingsQuery, supplierSearchQuery } from './masters';
import { STALE } from './queryPolicy';

/** The screens' own source text, read through Vite (the frontend's tsconfig has no Node types). */
const SOURCES = import.meta.glob<string>(['../pages/**/*.tsx', '../layout/*.tsx'], { query: '?raw', import: 'default', eager: true });
const src = (file: string): string => {
  const text = SOURCES[`../${file}`];
  if (text === undefined) throw new Error(`no such screen source: ${file}`);
  return text.replace(/\r\n/g, '\n');
};
const canOf = (perms: string[]): Can => (p) => perms.includes(p);

/** Every right any entry or route names, i.e. a Super Admin for the registry's purpose. */
const ALL = [
  'dashboard.view', 'dashboard.analyze', 'po.analyze', 'indent.analyze', 'grn.analyze', 'requisition.analyze',
  'indent.view', 'po.view', 'po.create', 'grn.view', 'grn.create', 'qc.view', 'requisition.view', 'requisition.issue',
  'requisition.approve', 'inventory.view', 'auto_indent.view', 'direct_issue.view', 'job_work.view', 'report.view',
  'supplier.view', 'item.view', 'lookup.view',
];

/** The bench Store User role (STORE_USER, 46 rights) as /auth/login returned it on 29-Nov. */
const STORE_USER = [
  'auto_indent.approve', 'auto_indent.view', 'dashboard.analyze', 'dashboard.export', 'dashboard.view', 'direct_issue.create',
  'direct_issue.export', 'direct_issue.print', 'direct_issue.view', 'grn.analyze', 'grn.approve', 'grn.create', 'grn.delete',
  'grn.edit', 'grn.export', 'grn.print', 'grn.view', 'indent.view', 'inventory.adjust', 'inventory.export', 'inventory.view',
  'item.create', 'item.delete', 'item.edit', 'item.view', 'job_work.admin', 'job_work.approve', 'job_work.create', 'job_work.edit',
  'job_work.export', 'job_work.issue', 'job_work.print', 'job_work.view', 'lookup.view', 'po.print', 'po.view', 'qc.approve',
  'qc.inspect', 'qc.view', 'requisition.analyze', 'requisition.create', 'requisition.edit', 'requisition.issue',
  'requisition.print', 'requisition.view', 'supplier.view',
];

afterEach(() => { vi.unstubAllGlobals(); });

describe('prefetch registry: the same keys as the screens', () => {
  it('each entry mirrors text that is still in its screen source', () => {
    const missing: string[] = [];
    for (const e of PREFETCH_REGISTRY) {
      if (!e.mirrors) continue;
      const text = src(e.mirrors.file);
      for (const piece of e.mirrors.contains) if (!text.includes(piece)) missing.push(`${e.id}: ${e.mirrors.file} lacks ${JSON.stringify(piece)}`);
    }
    expect(missing).toEqual([]);
  });

  it('every entry that is not a master hook mirrors a screen', () => {
    const masters = new Set(['lookups', 'users', 'settings', 'item-picker', 'supplier-picker']);
    expect(PREFETCH_REGISTRY.filter((e) => !masters.has(e.id) && !e.mirrors).map((e) => e.id)).toEqual([]);
  });

  it('the masters are the hooks\' own queries (lib/masters.ts)', () => {
    const byId = Object.fromEntries(PREFETCH_REGISTRY.map((e) => [e.id, e]));
    expect(hashKey(byId.lookups!.queryKey)).toBe(hashKey(lookupsQuery().queryKey));
    expect(hashKey(byId.users!.queryKey)).toBe(hashKey(employeesQuery().queryKey));
    expect(hashKey(byId.settings!.queryKey)).toBe(hashKey(settingsQuery().queryKey));
    // FilterBar / MasterSelect with nothing typed: useItemSearch('', …, 250, 0), useSupplierSearch('').
    expect(hashKey(byId['item-picker']!.queryKey)).toBe(hashKey(itemSearchQuery('', undefined, 250, 0).queryKey));
    expect(hashKey(byId['supplier-picker']!.queryKey)).toBe(hashKey(supplierSearchQuery('').queryKey));
    expect(byId.lookups!.staleTime).toBe(STALE.master);
    expect(byId['item-picker']!.staleTime).toBe(STALE.picker);
  });

  it('the Home card counts every pending line (p12: /grn/po-items/totals); the list keeps its own query', () => {
    const home = src('pages/Home.tsx');
    expect(home).toContain("queryKey: ['grn-po-items-pending', 'totals', qs({ view: 'pending'");
    const grnPending = PREFETCH_REGISTRY.find((e) => e.id === 'grn-pending')!;
    expect(grnPending.queryKey).toEqual(['grn-po-items-pending', '?view=pending&limit=5000']);
  });

  it('ids and keys are unique', () => {
    const ids = PREFETCH_REGISTRY.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    const hashes = PREFETCH_REGISTRY.map((e) => hashKey(e.queryKey));
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it('each fetch asks for the URL its key names, through the shared api client', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ success: true, data: [], meta: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    for (const e of PREFETCH_REGISTRY) await e.queryFn({});
    expect(urls).toHaveLength(PREFETCH_REGISTRY.length);
    expect(urls.every((u) => u.startsWith('/api/v1/'))).toBe(true);
    const at = (id: string) => urls[PREFETCH_REGISTRY.findIndex((e) => e.id === id)];
    expect(at('indents')).toBe('/api/v1/indents?page=1&pageSize=25');
    expect(at('po-all')).toBe('/api/v1/purchase-orders?page=1&pageSize=25&view=all');
    expect(at('po-pending-evidence')).toBe('/api/v1/purchase-orders/receipt-evidence/summary?view=pending');
    expect(at('inventory-stock')).toBe('/api/v1/inventory/stock?page=1&pageSize=25');
    expect(at('jw-conversion')).toBe('/api/v1/job-work/conversion/outward?page=1&pageSize=25&sortDir=desc');
    expect(at('docs-requisition')).toBe('/api/v1/documents/search?kind=requisition&limit=25');
    expect(at('dash-trends')).toBe('/api/v1/analytics/trends?granularity=month');
    expect(at('notifications')).toBe('/api/v1/notifications');
    // A list key built from a query string fetches exactly that query string.
    for (const [i, e] of PREFETCH_REGISTRY.entries()) {
      const last = e.queryKey[e.queryKey.length - 1];
      if (typeof last === 'string' && last.startsWith('?')) expect(urls[i]!.endsWith(last)).toBe(true);
    }
  });

  it('never asks for a whole register, a Google Sheets check or the GSTIN provider', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
    }));
    for (const e of PREFETCH_REGISTRY) await e.queryFn({});
    const banned = /requisition-queue|google-sync|google-db|system-health|gstin|\/sync|verify|backup|export|movement-decisions|fms-reconciliation/;
    expect(urls.filter((u) => banned.test(u))).toEqual([]);
    for (const u of urls) {
      const size = Number(new URL(u, 'http://x').searchParams.get('pageSize') ?? new URL(u, 'http://x').searchParams.get('limit') ?? 0);
      expect(size).toBeLessThanOrEqual(u.includes('/grn/po-items') ? 5000 : 500);
    }
  });
});

describe('prefetch plan: only what the user may open', () => {
  it('a user with every right gets every entry, masters first', () => {
    const plan = prefetchPlan(canOf(ALL));
    expect(plan).toHaveLength(PREFETCH_REGISTRY.length);
    expect(plan.slice(0, 3).map((e) => e.id)).toEqual(['lookups', 'users', 'settings']);
  });

  it('a user with no rights gets only what every signed-in user is answered', () => {
    expect(prefetchPlan(canOf([])).map((e) => e.id)).toEqual(['lookups', 'users', 'settings', 'notifications']);
    expect(chunkPlan(canOf([]))).toEqual([]);
  });

  it('the Store User: inventory, GRN, requisitions and job work, but no PO creation or HOD queue', () => {
    const ids = prefetchPlan(canOf(STORE_USER)).map((e) => e.id);
    for (const id of ['indents', 'po-all', 'grn', 'grn-pending', 'requisitions', 'req-store-queue', 'inventory-overview',
      'inventory-stock', 'auto-indents', 'direct-issues', 'jw-kpis', 'jw-annexure', 'dash-kpis', 'docs-grn', 'reports-catalog', 'items']) {
      expect(ids).toContain(id);
    }
    for (const id of ['po-awaiting', 'req-hod-queue']) expect(ids).not.toContain(id);
  });

  it('each right the server checks keeps its entries out without it', () => {
    const without = (p: string) => prefetchPlan(canOf(ALL.filter((x) => x !== p))).map((e) => e.id);
    expect(without('po.view')).not.toContain('po-all');
    expect(without('po.create')).not.toContain('po-awaiting');
    expect(without('grn.create')).not.toContain('grn-pending');
    expect(without('auto_indent.view')).not.toContain('auto-indents-stats');
    expect(without('inventory.view')).not.toContain('inv-rm-items');
    expect(without('dashboard.view')).not.toContain('dash-kpis');
    expect(without('dashboard.analyze')).not.toContain('dash-exceptions');
    expect(without('requisition.analyze')).not.toContain('req-summary');
    expect(without('job_work.view')).not.toContain('jw-annexure');
    expect(without('item.view')).not.toContain('item-picker');
    expect(without('supplier.view')).not.toContain('supplier-picker');
    expect(without('lookup.view')).not.toContain('lookup-categories');
  });

  it('route code follows the same rights', () => {
    expect(chunkPlan(canOf(['po.view'])).map((c) => c.id)).toEqual(['po', 'documents', 'reports']);
    expect(CHUNK_REGISTRY.length).toBeGreaterThan(10);
  });
});
