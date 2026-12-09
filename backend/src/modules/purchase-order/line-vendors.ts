/**
 * The optional Vendor 1, Vendor 2 and Final Vendor of a PO line (owner directive 8-Dec-2026, migration 150):
 * suppliers of the Supplier master the buyer compared for the line. None is required, the PO's supplier stays
 * the order's supplier, and they are neither printed nor written to the Google Sheets.
 *
 * On a save a line's vendor sent as a supplier id is checked (it must be in the Supplier master; a value the
 * line already holds is accepted unchanged), null clears it, and absent keeps the saved one (none for a new
 * line). Vendor 1 and Vendor 2 must be different suppliers.
 */
import { txQuery, type Queryable } from '../../db/index.js';
import { ValidationError } from '../../core/errors.js';

export interface LineVendors {
  vendor1: number | null;
  vendor2: number | null;
  finalVendor: number | null;
}

export const NO_VENDORS: LineVendors = { vendor1: null, vendor2: null, finalVendor: null };

export interface LineVendorInput {
  vendor1SupplierId?: number | null;
  vendor2SupplierId?: number | null;
  finalVendorSupplierId?: number | null;
}

/** The saved vendors of a line row (purchase_order_lines columns). */
export function savedVendorsOf(row: {
  vendor1_supplier_id?: number | string | null;
  vendor2_supplier_id?: number | string | null;
  final_vendor_supplier_id?: number | string | null;
}): LineVendors {
  const n = (v: number | string | null | undefined) => (v == null ? null : Number(v));
  return { vendor1: n(row.vendor1_supplier_id), vendor2: n(row.vendor2_supplier_id), finalVendor: n(row.final_vendor_supplier_id) };
}

/** The three column values (vendor1_supplier_id, vendor2_supplier_id, final_vendor_supplier_id) of a line. */
export function vendorParams(v: LineVendors | undefined): [number | null, number | null, number | null] {
  const x = v ?? NO_VENDORS;
  return [x.vendor1, x.vendor2, x.finalVendor];
}

/** Each line's vendors to store, checked; `saved(i)` gives the saved vendors of line i (null for a new line). */
export async function resolveLineVendors(
  tx: Queryable,
  lines: readonly LineVendorInput[],
  saved: (index: number) => LineVendors | null,
): Promise<LineVendors[]> {
  const out: LineVendors[] = [];
  const toCheck = new Map<number, string[]>();
  for (const [i, line] of lines.entries()) {
    const prev = saved(i) ?? NO_VENDORS;
    const pick = (sent: number | null | undefined, kept: number | null, field: string): number | null => {
      if (sent === undefined) return kept;
      if (sent === null) return null;
      const id = Number(sent);
      if (id !== kept) (toCheck.get(id) ?? toCheck.set(id, []).get(id)!).push(field);
      return id;
    };
    const v: LineVendors = {
      vendor1: pick(line.vendor1SupplierId, prev.vendor1, `lines.${i}.vendor1SupplierId`),
      vendor2: pick(line.vendor2SupplierId, prev.vendor2, `lines.${i}.vendor2SupplierId`),
      finalVendor: pick(line.finalVendorSupplierId, prev.finalVendor, `lines.${i}.finalVendorSupplierId`),
    };
    if (v.vendor1 != null && v.vendor1 === v.vendor2) {
      const message = `Line ${i + 1}: Vendor 1 and Vendor 2 are the same supplier. Choose a different Vendor 2, or leave it empty.`;
      throw ValidationError(message, [{ field: `lines.${i}.vendor2SupplierId`, message }]);
    }
    out.push(v);
  }
  if (toCheck.size > 0) {
    const ids = [...toCheck.keys()];
    const found = await txQuery<{ id: number | string }>(
      tx, 'SELECT id FROM suppliers WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL', [ids],
    );
    const known = new Set(found.map((r) => Number(r.id)));
    const issues = ids.filter((id) => !known.has(id)).flatMap((id) => toCheck.get(id)!.map((field) => ({
      field, message: 'This supplier is not in the Supplier master (it may have been deleted). Choose another supplier.',
    })));
    if (issues.length > 0) {
      throw ValidationError('A vendor chosen on a line is not in the Supplier master. Choose another supplier.', issues);
    }
  }
  return out;
}
