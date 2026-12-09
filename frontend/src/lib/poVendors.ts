/**
 * The optional Vendor 1, Vendor 2 and Final Vendor of a purchase order line (owner directive 8-Dec-2026,
 * migration 150): suppliers of the Supplier master the buyer compared for the item. None is required, the
 * PO's supplier stays the order's supplier, and they are neither printed nor written to the Google Sheets.
 * A line from an indent line with a URS starts with the URS's suppliers (editable).
 */

export interface VendorRef {
  id: number;
  name: string;
}

export interface LineVendorsDraft {
  vendor1: VendorRef | null;
  vendor2: VendorRef | null;
  finalVendor: VendorRef | null;
}

export const noVendors = (): LineVendorsDraft => ({ vendor1: null, vendor2: null, finalVendor: null });

export function hasVendors(v: LineVendorsDraft | null | undefined): boolean {
  return Boolean(v && (v.vendor1 || v.vendor2 || v.finalVendor));
}

function refOf(id: unknown, name: unknown): VendorRef | null {
  if (id == null || id === '') return null;
  const n = Number(id);
  if (!Number.isFinite(n) || n <= 0) return null;
  return { id: n, name: name == null || String(name).trim() === '' ? `Supplier #${n}` : String(name) };
}

/** A saved line's vendors, as GET /purchase-orders/:id returns them. */
export function vendorsFromServer(line: Record<string, unknown>): LineVendorsDraft {
  return {
    vendor1: refOf(line.vendor1_supplier_id, line.vendor1_supplier_name),
    vendor2: refOf(line.vendor2_supplier_id, line.vendor2_supplier_name),
    finalVendor: refOf(line.final_vendor_supplier_id, line.final_vendor_supplier_name),
  };
}

/** What GET /indents/eligible-lines says of an indent line's URS suppliers. */
export interface UrsSupplierFields {
  urs_supplier1_id?: number | string | null;
  urs_supplier1_name?: string | null;
  urs_supplier2_id?: number | string | null;
  urs_supplier2_name?: string | null;
  urs_final_supplier_id?: number | string | null;
  urs_final_supplier_name?: string | null;
}

/**
 * The vendors a PO line drawn from these indent lines starts with: the suppliers of the first of them
 * (oldest first, as given) whose URS names any. Vendor 2 is left empty when it is Vendor 1.
 */
export function vendorsFromUrs(rows: readonly UrsSupplierFields[]): LineVendorsDraft {
  const row = rows.find((r) => r.urs_supplier1_id != null || r.urs_supplier2_id != null || r.urs_final_supplier_id != null);
  if (!row) return noVendors();
  const vendor1 = refOf(row.urs_supplier1_id, row.urs_supplier1_name);
  const vendor2 = refOf(row.urs_supplier2_id, row.urs_supplier2_name);
  return {
    vendor1,
    vendor2: vendor2 && vendor1 && vendor2.id === vendor1.id ? null : vendor2,
    finalVendor: refOf(row.urs_final_supplier_id, row.urs_final_supplier_name),
  };
}

/** The line's vendor fields of the PO save (null = none). */
export function vendorsPayload(v: LineVendorsDraft | null | undefined): {
  vendor1SupplierId: number | null; vendor2SupplierId: number | null; finalVendorSupplierId: number | null;
} {
  return {
    vendor1SupplierId: v?.vendor1?.id ?? null,
    vendor2SupplierId: v?.vendor2?.id ?? null,
    finalVendorSupplierId: v?.finalVendor?.id ?? null,
  };
}

/** Why the vendors cannot be kept as chosen, or null. */
export function vendorsProblem(v: LineVendorsDraft): string | null {
  if (v.vendor1 && v.vendor2 && v.vendor1.id === v.vendor2.id) {
    return 'Vendor 1 and Vendor 2 are the same supplier. Choose a different Vendor 2, or leave it empty.';
  }
  return null;
}

/** "V1: A · V2: B · Final: A" ('' for none). */
export function vendorsSummary(v: LineVendorsDraft | null | undefined): string {
  if (!v) return '';
  return [
    v.vendor1 ? `V1: ${v.vendor1.name}` : null,
    v.vendor2 ? `V2: ${v.vendor2.name}` : null,
    v.finalVendor ? `Final: ${v.finalVendor.name}` : null,
  ].filter(Boolean).join(' · ');
}

/** The vendor fields the server names in a save's issues (lines.<n>.<field>). */
export const VENDOR_FIELDS = ['vendor1SupplierId', 'vendor2SupplierId', 'finalVendorSupplierId'] as const;

/** The first issue the server gave for line n's vendors, if any. */
export function vendorIssue(errors: Readonly<Record<string, string>>, n: number): string | undefined {
  if (n < 0) return undefined;
  for (const f of VENDOR_FIELDS) {
    const e = errors[`lines.${n}.${f}`];
    if (e) return e;
  }
  return undefined;
}
