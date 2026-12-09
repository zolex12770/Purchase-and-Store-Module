import { describe, expect, it } from 'vitest';
import { scrub } from '../core/audit.js';

// Review finding (3-Dec): PGlite returns DATE / TIMESTAMP columns as JS Date objects and scrub() rebuilt every object
// from Object.entries(), so each date in an audit snapshot was stored as {} (a permanent delete's restore snapshot
// lost po_date, grn_date, created_at ...).
describe('audit scrub keeps values that have their own JSON form', () => {
  it('stores a Date as its ISO instant, also inside rows of a snapshot', () => {
    const d = new Date('2026-03-31T18:30:00.000Z'); // 1-Apr-2026 00:00 IST
    const out = JSON.parse(JSON.stringify(scrub({
      tables: { purchase_order_headers: [{ id: 1, po_no: 'Z/RM/00275', po_date: d, created_at: d }] },
    }))) as { tables: { purchase_order_headers: Array<Record<string, unknown>> } };
    expect(out.tables.purchase_order_headers[0]).toEqual({
      id: 1, po_no: 'Z/RM/00275', po_date: '2026-03-31T18:30:00.000Z', created_at: '2026-03-31T18:30:00.000Z',
    });
  });

  it('keeps an invalid Date as null and still redacts sensitive keys', () => {
    const out = scrub({ when: new Date('nope'), password: 'x', nested: { token: 'y', ok: 1 } }) as Record<string, unknown>;
    expect(out.when).toBeNull();
    expect(out.password).toBe('[redacted]');
    expect(out.nested).toEqual({ token: '[redacted]', ok: 1 });
  });

  it('uses toJSON of other objects (e.g. a decimal) instead of their internal fields', () => {
    const decimalLike = { d: [1, 2], e: 0, s: 1, toJSON: () => '12.5000' };
    expect(scrub({ qty: decimalLike })).toEqual({ qty: '12.5000' });
  });
});
