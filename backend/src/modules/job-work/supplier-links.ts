/**
 * Linking Job Work sheet rows to the Supplier Master (package p3-jw).
 *
 * Root cause of "Annexure-II cannot be printed: linked supplier (job worker) record, job worker
 * GSTIN, job worker state, job worker address are missing": the sheet ingest (sync-engine.ts)
 * stores the job worker only as typed text (vendor_name / supplier_name) and never a supplier_id,
 * so every sheet row reaches the print with no supplier record at all (all four fields missing).
 *
 * This tool proposes a link ONLY when the typed name equals (supplier_name_key: trim, collapse
 * spaces, upper case) the name of exactly one VERIFIED Supplier Master record, or of exactly one
 * record merged into a verified master record (a merge a user verified). Everything else is
 * listed and left alone: unmatched names (with look-alike candidates shown, never proposed),
 * names matching only an unverified sync-made record, and ambiguous names.
 * Dry run first; applying needs the typed confirmation and the dry run's selectionHash; one
 * audit row per job worker name plus one summary row. No GSTIN, state or address is ever copied
 * or typed in: they are read from the linked supplier record when a document is printed.
 */
import { createHash } from 'node:crypto';
import { txQuery, type Queryable } from '../../db/index.js';
import { ConflictError } from '../../core/errors.js';
import { auditIn, type AuditActor } from '../../core/audit.js';

export const SUPPLIER_LINK_CONFIRM = 'LINK JOB WORKERS';

export interface LinkPlanRow {
  nameKey: string;
  typedNames: string[];
  rows: { conversion: number; fms: number; rgp: number; total: number };
  status: 'PROPOSE' | 'UNMATCHED' | 'UNVERIFIED_ONLY' | 'AMBIGUOUS';
  method: 'EXACT_NAME' | 'VERIFIED_MERGE' | null;
  supplier: { id: number; name: string; code: string | null; gstin: string | null; state: string | null; address: string | null; missing: string[] } | null;
  candidates: { id: number; name: string; why: string }[];
}

export interface LinkPlan {
  rows: LinkPlanRow[];
  totals: { names: number; propose: number; proposeRows: number; unmatched: number; unverifiedOnly: number; ambiguous: number; rowsUnlinked: number };
  selectionHash: string;
}

const missingOf = (s: { gst_no: string | null; state: string | null; address: string | null }): string[] => {
  const m: string[] = [];
  if (!s.gst_no?.trim()) m.push('GSTIN');
  if (!s.state?.trim()) m.push('state');
  if (!s.address?.trim()) m.push('address');
  return m;
};

export async function planSupplierLinks(tx: Queryable): Promise<LinkPlan> {
  const groups = await txQuery<{ k: string; names: string[]; conversion: number; fms: number; rgp: number }>(
    tx,
    `SELECT k, array_agg(DISTINCT n ORDER BY n) AS names,
            COUNT(*) FILTER (WHERE m = 'conversion')::int AS conversion,
            COUNT(*) FILTER (WHERE m = 'fms')::int AS fms,
            COUNT(*) FILTER (WHERE m = 'rgp')::int AS rgp
       FROM (
         SELECT supplier_name_key(vendor_name) AS k, btrim(vendor_name) AS n, 'conversion' AS m FROM jw_conversion_outward WHERE supplier_id IS NULL
         UNION ALL SELECT supplier_name_key(vendor_name), btrim(vendor_name), 'fms' FROM jw_fms_outward WHERE supplier_id IS NULL
         UNION ALL SELECT supplier_name_key(supplier_name), btrim(supplier_name), 'rgp' FROM jw_gate_pass_outward WHERE supplier_id IS NULL
       ) x
      WHERE COALESCE(k, '') <> ''
      GROUP BY k ORDER BY k`,
  );
  const keys = groups.map((g) => g.k);
  const sups = keys.length === 0 ? [] : await txQuery<{
    k: string; id: string; supplier_name: string; supplier_code: string | null; gst_no: string | null; state: string | null; address: string | null;
    origin: string; verification_status: string; merged_into_supplier_id: string | null; deleted_at: unknown;
  }>(
    tx,
    `SELECT supplier_name_key(supplier_name) AS k, id::text, supplier_name, supplier_code, gst_no, state, address,
            origin, verification_status, merged_into_supplier_id::text, deleted_at
       FROM suppliers WHERE supplier_name_key(supplier_name) = ANY($1::text[])`,
    [keys],
  );
  const masters = await txQuery<{ id: string; supplier_name: string; supplier_code: string | null; gst_no: string | null; state: string | null; address: string | null }>(
    tx,
    `SELECT id::text, supplier_name, supplier_code, gst_no, state, address FROM suppliers
      WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL AND origin = 'MASTER' AND verification_status = 'VERIFIED' AND merged_into_supplier_id IS NULL`,
    [[...new Set(sups.map((s) => s.merged_into_supplier_id).filter(Boolean))]],
  );
  const masterById = new Map(masters.map((m) => [m.id, m]));
  // Look-alike candidates for names without a match (shown, never proposed).
  const loose = keys.length === 0 ? [] : await txQuery<{ k: string; id: string; supplier_name: string }>(
    tx,
    `SELECT g.k, s.id::text, s.supplier_name
       FROM unnest($1::text[]) AS g(k)
       JOIN suppliers s ON supplier_loose_key(s.supplier_name) = supplier_loose_key(g.k)
      WHERE s.deleted_at IS NULL AND s.origin = 'MASTER' AND s.verification_status = 'VERIFIED' AND supplier_name_key(s.supplier_name) <> g.k`,
    [keys],
  );
  const rows: LinkPlanRow[] = groups.map((g) => {
    const counts = { conversion: Number(g.conversion), fms: Number(g.fms), rgp: Number(g.rgp), total: Number(g.conversion) + Number(g.fms) + Number(g.rgp) };
    const same = sups.filter((s) => s.k === g.k && !s.deleted_at);
    const verified = same.filter((s) => s.origin === 'MASTER' && s.verification_status === 'VERIFIED' && !s.merged_into_supplier_id);
    const viaMerge = same.filter((s) => s.merged_into_supplier_id && masterById.has(s.merged_into_supplier_id)).map((s) => masterById.get(s.merged_into_supplier_id!)!);
    const targets = new Map<string, { id: string; supplier_name: string; supplier_code: string | null; gst_no: string | null; state: string | null; address: string | null; method: 'EXACT_NAME' | 'VERIFIED_MERGE' }>();
    for (const v of verified) targets.set(v.id, { ...v, method: 'EXACT_NAME' });
    for (const m of viaMerge) if (!targets.has(m.id)) targets.set(m.id, { ...m, method: 'VERIFIED_MERGE' });
    const candidates = loose.filter((l) => l.k === g.k).slice(0, 5).map((l) => ({ id: Number(l.id), name: l.supplier_name, why: 'similar name (not a match)' }));
    const base = { nameKey: g.k, typedNames: g.names, rows: counts, candidates };
    if (targets.size === 1) {
      const t = [...targets.values()][0]!;
      return {
        ...base, status: 'PROPOSE', method: t.method,
        supplier: { id: Number(t.id), name: t.supplier_name, code: t.supplier_code, gstin: t.gst_no?.trim() || null, state: t.state?.trim() || null, address: t.address?.trim() || null, missing: missingOf(t) },
      };
    }
    if (targets.size > 1) {
      return { ...base, status: 'AMBIGUOUS', method: null, supplier: null, candidates: [...targets.values()].map((t) => ({ id: Number(t.id), name: t.supplier_name, why: 'same name' })) };
    }
    if (same.length > 0) {
      return { ...base, status: 'UNVERIFIED_ONLY', method: null, supplier: null, candidates: same.map((s) => ({ id: Number(s.id), name: s.supplier_name, why: `unverified record (${s.origin})` })) };
    }
    return { ...base, status: 'UNMATCHED', method: null, supplier: null };
  });
  const propose = rows.filter((r) => r.status === 'PROPOSE');
  const selectionHash = createHash('sha256')
    .update(JSON.stringify(propose.map((r) => [r.nameKey, r.supplier!.id, r.rows.conversion, r.rows.fms, r.rows.rgp])))
    .digest('hex');
  return {
    rows,
    totals: {
      names: rows.length, propose: propose.length, proposeRows: propose.reduce((n, r) => n + r.rows.total, 0),
      unmatched: rows.filter((r) => r.status === 'UNMATCHED').length,
      unverifiedOnly: rows.filter((r) => r.status === 'UNVERIFIED_ONLY').length,
      ambiguous: rows.filter((r) => r.status === 'AMBIGUOUS').length,
      rowsUnlinked: rows.reduce((n, r) => n + r.rows.total, 0),
    },
    selectionHash,
  };
}

export async function applySupplierLinks(
  tx: Queryable, actor: AuditActor, expectedHash: string, excludeKeys: string[] = [],
): Promise<{ names: number; rows: number; linked: { nameKey: string; supplierId: number; supplierName: string; rows: number }[] }> {
  const plan = await planSupplierLinks(tx);
  if (plan.selectionHash !== expectedHash) {
    throw ConflictError('The job worker names or the Supplier Master changed since the dry run. Run the dry run again and confirm its figures.',
      { selectionHash: plan.selectionHash });
  }
  const skip = new Set(excludeKeys.map((k) => k.trim().toUpperCase()));
  const linked: { nameKey: string; supplierId: number; supplierName: string; rows: number }[] = [];
  for (const r of plan.rows) {
    if (r.status !== 'PROPOSE' || !r.supplier || skip.has(r.nameKey)) continue;
    const method = r.method!;
    const ids: Record<string, number[]> = {};
    for (const [module, table, col] of [
      ['conversion', 'jw_conversion_outward', 'vendor_name'], ['fms', 'jw_fms_outward', 'vendor_name'], ['rgp', 'jw_gate_pass_outward', 'supplier_name'],
    ] as const) {
      const upd = await txQuery<{ id: string }>(
        tx,
        `UPDATE ${table} SET supplier_id = $2, supplier_link_method = $3
          WHERE supplier_id IS NULL AND supplier_name_key(${col}) = $1 RETURNING id::text`,
        [r.nameKey, r.supplier.id, method],
      );
      ids[module] = upd.map((u) => Number(u.id));
    }
    const n = Object.values(ids).reduce((a, b) => a + b.length, 0);
    await auditIn(tx, {
      actor, action: 'UPDATE', entity: 'jw_supplier_link', entityId: r.supplier.id, entityLabel: r.typedNames.join(' / '),
      before: { supplier_id: null, typed_names: r.typedNames },
      after: { supplier_id: r.supplier.id, supplier_name: r.supplier.name, method, records: ids, supplier_missing: r.supplier.missing },
      message: `Job worker "${r.typedNames.join('" / "')}" linked to supplier ${r.supplier.name} (#${r.supplier.id}, ${method === 'EXACT_NAME' ? 'exact name' : 'verified merge'}) on ${n} outward row(s)` +
        `${r.supplier.missing.length ? `; the supplier master still lacks ${r.supplier.missing.join(', ')}` : ''}.`,
    });
    linked.push({ nameKey: r.nameKey, supplierId: r.supplier.id, supplierName: r.supplier.name, rows: n });
  }
  const rows = linked.reduce((n, l) => n + l.rows, 0);
  await auditIn(tx, {
    actor, action: 'UPDATE', entity: 'jw_supplier_link', entityLabel: 'Job Work supplier linking', result: 'SUCCESS',
    after: { names: linked.length, rows, excluded: [...skip], selectionHash: expectedHash, notProposed: plan.totals.names - plan.totals.propose },
    message: `Job Work supplier linking: ${linked.length} job worker name(s) linked on ${rows} outward row(s); ${plan.totals.names - plan.totals.propose} name(s) left unlinked (no exact verified match).`,
  });
  return { names: linked.length, rows, linked };
}
