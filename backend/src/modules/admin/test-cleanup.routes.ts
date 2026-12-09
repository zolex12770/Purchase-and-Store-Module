/**
 * Admin AI / Test-Record Identification, Cleanup & Occupied Sequence Repair.
 * Mounted at /api/v1/admin/data-management/test-records (Super Admin only).
 *
 * Strictly preserves genuine sheet-imported rows (created_by IS NULL without seed_tag)
 * and genuine employee records without explicit test markers or exclusive test lineage.
 */
import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction, txQuery, txQueryOne } from '../../db/index.js';
import { asyncHandler, sendOk, validateBody } from '../../core/http.js';
import { auditIn, actorFrom } from '../../core/audit.js';
import { BusinessRuleError, ValidationError } from '../../core/errors.js';
import { requireSuperAdmin } from '../../auth/middleware.js';
import { BATCH_ORDER, permanentlyDeleteIn, type PermanentDeleteType } from './permanent-delete.js';
import { financialYearOfPeriodKey } from '../../domain/numbering.js';

const router = Router();
router.use(requireSuperAdmin());

export type CleanupEntity =
  | 'indents'
  | 'purchase_orders'
  | 'grn'
  | 'requisitions'
  | 'direct_issues'
  | 'items'
  | 'suppliers';

const CLEANUP_ENTITIES: readonly CleanupEntity[] = [
  'indents', 'purchase_orders', 'grn', 'requisitions', 'direct_issues', 'items', 'suppliers',
];

const TEST_TEXT_REGEX =
  '(\\y(e2e|playwright|smoke|dummy)\\y|pw-|concurrent race|scenario\\s+\\d+|split test|limit test|\\[test\\]|auto[-_ ]?test|verification test)';

export interface TestCandidate {
  key: string;
  entity: CleanupEntity;
  id: number;
  docNo: string;
  docDate: string | null;
  status: string;
  summary: string;
  matchedReason: string;
  createdByName: string | null;
  alreadyCancelled: boolean;
  dependenciesCount: number;
  canHardDelete: boolean;
  blockingReasons: string[];
}

export interface SequenceHealthRow {
  docType: string;
  periodKey: string;
  prefix: string;
  padding: number;
  /** The financial year of a permanent counter (period_key `<prefix>|<FY>`, migration 120); null for any other key. */
  financialYear: string | null;
  currentNext: number;
  /** The highest number of the series, within the counter's financial year when it names one. */
  maxExisting: number;
  /** p7-del: only up — GREATEST(currentNext, maxExisting + 1); a counter is never lowered. */
  recommendedNext: number;
  /** Numbers issued above the highest existing document (deleted since): never reissued. */
  gapCount: number;
}

async function detectTestCandidates(): Promise<TestCandidate[]> {
  const candidates: TestCandidate[] = [];
  const seenKeys = new Set<string>();
  const indentFlaggedIds = new Set<number>();
  const poFlaggedIds = new Set<number>();

  // 1. Purchase Indents
  const indents = await query<{
    id: number; indent_no: string; indent_date: string; status: string; remarks: string | null;
    seed_tag: string | null; created_by: number | null; created_by_name: string | null; po_count: string;
  }>(
    `SELECT h.id, h.indent_no, h.indent_date::text AS indent_date, h.status, h.remarks, h.seed_tag,
            h.created_by, u.employee_name AS created_by_name,
            (SELECT COUNT(*) FROM po_indent_sources s WHERE s.indent_id = h.id)::text AS po_count
       FROM purchase_indent_headers h
       LEFT JOIN users u ON u.id = h.created_by
      WHERE h.seed_tag IN ('demo', 'test')
         OR (h.created_by IS NOT NULL AND (
              COALESCE(h.remarks, '') ~* $1
           OR COALESCE(h.rejection_reason, '') ~* $1
           OR COALESCE(h.close_reason, '') ~* $1
           OR EXISTS (
                SELECT 1 FROM purchase_indent_lines l
                 WHERE l.indent_id = h.id
                   AND (COALESCE(l.item_description, '') ~* $1 OR COALESCE(l.remarks, '') ~* $1)
              )
         ))
      ORDER BY h.id DESC`,
    [TEST_TEXT_REGEX],
  );
  for (const r of indents) {
    const id = Number(r.id);
    indentFlaggedIds.add(id);
    const poCount = Number(r.po_count ?? 0);
    const key = `indents:${id}`;
    seenKeys.add(key);
    candidates.push({
      key, entity: 'indents', id, docNo: r.indent_no, docDate: r.indent_date, status: r.status,
      summary: (r.remarks ?? '').trim() || 'Test indent',
      matchedReason: r.seed_tag ? `seed_tag=${r.seed_tag}` : 'Test/E2E marker in indent remarks or line',
      createdByName: r.created_by_name,
      alreadyCancelled: r.status === 'CANCELLED',
      dependenciesCount: poCount,
      canHardDelete: poCount === 0,
      blockingReasons: poCount > 0 ? [`Linked to ${poCount} PO source(s) (select linked test POs too to cascade-delete).`] : [],
    });
  }

  // 2. Purchase Orders (direct marker OR created in ERP exclusively from flagged test indents)
  const pos = await query<{
    id: number; po_no: string; po_date: string; status: string; remarks: string | null;
    seed_tag: string | null; created_by: number | null; created_by_name: string | null;
    grn_count: string; direct_match: boolean; source_indent_ids: number[] | null;
  }>(
    `SELECT h.id, h.po_no, h.po_date::text AS po_date, h.status, h.remarks, h.seed_tag,
            h.created_by, u.employee_name AS created_by_name,
            (SELECT COUNT(*) FROM grn_headers g WHERE g.po_id = h.id)::text AS grn_count,
            (h.seed_tag IN ('demo', 'test')
              OR (h.created_by IS NOT NULL AND (
                    COALESCE(h.remarks, '') ~* $1
                 OR COALESCE(h.close_reason, '') ~* $1
                 OR EXISTS (
                      SELECT 1 FROM purchase_order_lines l
                       WHERE l.po_id = h.id
                         AND (COALESCE(l.item_description, '') ~* $1 OR COALESCE(l.remarks, '') ~* $1)
                    )
              ))) AS direct_match,
            (SELECT array_agg(DISTINCT s.indent_id)
               FROM po_indent_sources s
               JOIN purchase_order_lines l ON l.id = s.po_line_id
              WHERE l.po_id = h.id) AS source_indent_ids
       FROM purchase_order_headers h
       LEFT JOIN users u ON u.id = h.created_by
      WHERE h.seed_tag IN ('demo', 'test')
         OR h.created_by IS NOT NULL
      ORDER BY h.id DESC`,
    [TEST_TEXT_REGEX],
  );
  for (const r of pos) {
    const id = Number(r.id);
    const srcs = (r.source_indent_ids ?? []).map(Number).filter((x) => Number.isFinite(x));
    const fromTestIndent = !r.direct_match && srcs.length > 0 && srcs.every((sid) => indentFlaggedIds.has(sid));
    if (!r.direct_match && !fromTestIndent) continue;
    poFlaggedIds.add(id);
    const grnCount = Number(r.grn_count ?? 0);
    const key = `purchase_orders:${id}`;
    seenKeys.add(key);
    candidates.push({
      key, entity: 'purchase_orders', id, docNo: r.po_no, docDate: r.po_date, status: r.status,
      summary: (r.remarks ?? '').trim() || (fromTestIndent ? 'Created from flagged test indent(s)' : 'Test PO'),
      matchedReason: r.seed_tag ? `seed_tag=${r.seed_tag}` : r.direct_match ? 'Test/E2E marker' : 'Derived from flagged test indent(s)',
      createdByName: r.created_by_name,
      alreadyCancelled: r.status === 'CANCELLED',
      dependenciesCount: grnCount,
      canHardDelete: grnCount === 0,
      blockingReasons: grnCount > 0 ? [`Linked to ${grnCount} GRN(s).`] : [],
    });
  }

  // 3. GRNs (direct marker OR created in ERP from flagged test POs)
  const grns = await query<{
    id: number; grn_no: string; grn_date: string; status: string; remarks: string | null;
    seed_tag: string | null; created_by: number | null; created_by_name: string | null;
    po_id: number | null; stock_count: string; qc_count: string; direct_match: boolean;
  }>(
    `SELECT h.id, h.grn_no, h.grn_date::text AS grn_date, h.status, h.remarks, h.seed_tag,
            h.created_by, u.employee_name AS created_by_name, h.po_id,
            (SELECT COUNT(*) FROM stock_ledger sl
              WHERE (sl.reference_type = 'GRN' AND sl.reference_id = h.id)
                 OR sl.grn_line_id IN (SELECT gl.id FROM grn_lines gl WHERE gl.grn_id = h.id))::text AS stock_count,
            (SELECT COUNT(*) FROM qc_inspections q WHERE q.grn_id = h.id)::text AS qc_count,
            (h.seed_tag IN ('demo', 'test')
              OR (h.created_by IS NOT NULL AND (
                    COALESCE(h.remarks, '') ~* $1
                 OR EXISTS (
                      SELECT 1 FROM grn_lines l
                       WHERE l.grn_id = h.id
                         AND (COALESCE(l.item_description, '') ~* $1 OR COALESCE(l.remarks, '') ~* $1)
                    )
              ))) AS direct_match
       FROM grn_headers h
       LEFT JOIN users u ON u.id = h.created_by
      WHERE h.seed_tag IN ('demo', 'test')
         OR h.created_by IS NOT NULL
      ORDER BY h.id DESC`,
    [TEST_TEXT_REGEX],
  );
  for (const r of grns) {
    const id = Number(r.id);
    const fromTestPo = !r.direct_match && r.po_id != null && poFlaggedIds.has(Number(r.po_id));
    if (!r.direct_match && !fromTestPo) continue;
    const stockCount = Number(r.stock_count ?? 0);
    const qcCount = Number(r.qc_count ?? 0);
    const blockers: string[] = [];
    if (stockCount > 0) blockers.push(`Has ${stockCount} posted stock_ledger row(s)`);
    if (qcCount > 0) blockers.push(`Has ${qcCount} QC inspection(s)`);
    const key = `grn:${id}`;
    seenKeys.add(key);
    candidates.push({
      key, entity: 'grn', id, docNo: r.grn_no, docDate: r.grn_date, status: r.status,
      summary: (r.remarks ?? '').trim() || (fromTestPo ? 'Received against flagged test PO' : 'Test GRN'),
      matchedReason: r.seed_tag ? `seed_tag=${r.seed_tag}` : r.direct_match ? 'Test/E2E marker' : 'Linked to flagged test PO',
      createdByName: r.created_by_name,
      alreadyCancelled: r.status === 'CANCELLED',
      dependenciesCount: stockCount + qcCount,
      canHardDelete: blockers.length === 0,
      blockingReasons: blockers,
    });
  }

  // 4. Requisitions
  const reqs = await query<{
    id: number; requisition_no: string; requisition_date: string; status: string; remarks: string | null;
    created_by_name: string | null; issue_count: string; stock_count: string;
  }>(
    `SELECT h.id, h.requisition_no, h.requisition_date::text AS requisition_date, h.status, h.remarks,
            u.employee_name AS created_by_name,
            (SELECT COUNT(*) FROM requisition_issues ri WHERE ri.requisition_id = h.id)::text AS issue_count,
            (SELECT COUNT(*) FROM stock_ledger sl
              WHERE sl.txn_type IN ('REQUISITION_ISSUE', 'REQUISITION_REVERSAL')
                AND sl.reference_type = 'REQUISITION' AND sl.reference_id = h.id)::text AS stock_count
       FROM requisition_headers h
       LEFT JOIN users u ON u.id = h.created_by
      WHERE h.created_by IS NOT NULL
        AND (
          COALESCE(h.remarks, '') ~* $1
          OR EXISTS (SELECT 1 FROM requisition_lines l WHERE l.requisition_id = h.id AND COALESCE(l.item_description, '') ~* $1)
        )
      ORDER BY h.id DESC`,
    [TEST_TEXT_REGEX],
  );
  for (const r of reqs) {
    const id = Number(r.id);
    const deps = Number(r.issue_count ?? 0) + Number(r.stock_count ?? 0);
    const key = `requisitions:${id}`;
    seenKeys.add(key);
    candidates.push({
      key, entity: 'requisitions', id, docNo: r.requisition_no, docDate: r.requisition_date, status: r.status,
      summary: (r.remarks ?? '').trim() || 'Test requisition',
      matchedReason: 'Test/E2E marker in requisition',
      createdByName: r.created_by_name,
      alreadyCancelled: r.status === 'CANCELLED',
      dependenciesCount: deps,
      canHardDelete: deps === 0,
      blockingReasons: deps > 0 ? ['Has posted issue slip(s) / stock ledger entries'] : [],
    });
  }

  // 5. Direct issues
  const dirs = await query<{
    id: number; issue_no: string; issue_date: string; status: string; remarks: string | null;
    purpose: string | null; created_by_name: string | null; stock_count: string;
  }>(
    `SELECT h.id, h.issue_no, h.issue_date::text AS issue_date, h.status, h.remarks, h.purpose,
            u.employee_name AS created_by_name,
            (SELECT COUNT(*) FROM stock_ledger sl
              WHERE sl.reference_type = 'DIRECT_ISSUE' AND sl.reference_id = h.id)::text AS stock_count
       FROM direct_issue_headers h
       LEFT JOIN users u ON u.id = h.created_by
      WHERE h.created_by IS NOT NULL
        AND (COALESCE(h.remarks, '') ~* $1 OR COALESCE(h.purpose, '') ~* $1)
      ORDER BY h.id DESC`,
    [TEST_TEXT_REGEX],
  );
  for (const r of dirs) {
    const id = Number(r.id);
    const sc = Number(r.stock_count ?? 0);
    const key = `direct_issues:${id}`;
    seenKeys.add(key);
    candidates.push({
      key, entity: 'direct_issues', id, docNo: r.issue_no, docDate: r.issue_date, status: r.status,
      summary: (r.purpose || r.remarks || '').trim() || 'Test direct issue',
      matchedReason: 'Test/E2E marker in direct issue',
      createdByName: r.created_by_name,
      alreadyCancelled: r.status === 'CANCELLED',
      dependenciesCount: sc,
      canHardDelete: sc === 0,
      blockingReasons: sc > 0 ? [`Has ${sc} posted stock_ledger row(s)`] : [],
    });
  }

  // 6. Items & Suppliers tagged demo/test or explicit test codes created in ERP
  const items = await query<{
    id: number; item_code: string; item_description: string; created_at: string; is_active: boolean;
    deleted_at: string | null; seed_tag: string | null; created_by_name: string | null; ref_count: string;
  }>(
    `SELECT i.id, i.item_code, i.item_description, i.created_at::date::text AS created_at,
            i.is_active, i.deleted_at::text AS deleted_at, i.seed_tag, u.employee_name AS created_by_name,
            ((SELECT COUNT(*) FROM purchase_indent_lines WHERE item_id = i.id)
             + (SELECT COUNT(*) FROM purchase_order_lines WHERE item_id = i.id)
             + (SELECT COUNT(*) FROM grn_lines WHERE item_id = i.id)
             + (SELECT COUNT(*) FROM requisition_lines WHERE item_id = i.id)
             + (SELECT COUNT(*) FROM stock_ledger WHERE item_id = i.id))::text AS ref_count
       FROM items i
       LEFT JOIN users u ON u.id = i.created_by
      WHERE i.seed_tag IN ('demo', 'test')
         OR (i.created_by IS NOT NULL AND (i.item_code ~* $1 OR COALESCE(i.item_description, '') ~* $1))
      ORDER BY i.id DESC`,
    [TEST_TEXT_REGEX],
  );
  for (const r of items) {
    const id = Number(r.id);
    const refs = Number(r.ref_count ?? 0);
    const key = `items:${id}`;
    seenKeys.add(key);
    candidates.push({
      key, entity: 'items', id, docNo: r.item_code, docDate: r.created_at,
      status: r.deleted_at ? 'DELETED' : r.is_active ? 'ACTIVE' : 'INACTIVE',
      summary: r.item_description,
      matchedReason: r.seed_tag ? `seed_tag=${r.seed_tag}` : 'Test/E2E marker in item',
      createdByName: r.created_by_name,
      alreadyCancelled: Boolean(r.deleted_at) || !r.is_active,
      dependenciesCount: refs,
      canHardDelete: refs === 0,
      blockingReasons: refs > 0 ? [`Referenced in ${refs} transaction/ledger row(s)`] : [],
    });
  }

  const suppliers = await query<{
    id: number; supplier_code: string | null; supplier_name: string; created_at: string; is_active: boolean;
    deleted_at: string | null; seed_tag: string | null; created_by_name: string | null; ref_count: string;
  }>(
    `SELECT s.id, s.supplier_code, s.supplier_name, s.created_at::date::text AS created_at,
            s.is_active, s.deleted_at::text AS deleted_at, s.seed_tag, u.employee_name AS created_by_name,
            ((SELECT COUNT(*) FROM purchase_order_headers WHERE supplier_id = s.id)
             + (SELECT COUNT(*) FROM grn_headers WHERE supplier_id = s.id))::text AS ref_count
       FROM suppliers s
       LEFT JOIN users u ON u.id = s.created_by
      WHERE s.seed_tag IN ('demo', 'test')
         OR (s.created_by IS NOT NULL AND (COALESCE(s.supplier_code, '') ~* $1 OR s.supplier_name ~* $1))
      ORDER BY s.id DESC`,
    [TEST_TEXT_REGEX],
  );
  for (const r of suppliers) {
    const id = Number(r.id);
    const refs = Number(r.ref_count ?? 0);
    const key = `suppliers:${id}`;
    seenKeys.add(key);
    candidates.push({
      key, entity: 'suppliers', id, docNo: r.supplier_code || `#${id}`, docDate: r.created_at,
      status: r.deleted_at ? 'DELETED' : r.is_active ? 'ACTIVE' : 'INACTIVE',
      summary: r.supplier_name,
      matchedReason: r.seed_tag ? `seed_tag=${r.seed_tag}` : 'Test/E2E marker in supplier',
      createdByName: r.created_by_name,
      alreadyCancelled: Boolean(r.deleted_at) || !r.is_active,
      dependenciesCount: refs,
      canHardDelete: refs === 0,
      blockingReasons: refs > 0 ? [`Referenced in ${refs} PO/GRN header(s)`] : [],
    });
  }

  return candidates;
}

const SEQ_META: Record<'INDENT' | 'PO' | 'GRN', { table: string; column: string }> = {
  INDENT: { table: 'purchase_indent_headers', column: 'indent_no' },
  PO: { table: 'purchase_order_headers', column: 'po_no' },
  GRN: { table: 'grn_headers', column: 'grn_no' },
};

/**
 * The highest existing number of a counter's series: within the counter's financial year when its
 * period_key names one (`<prefix>|<FY>`, migration 120: the registers restart every 1 April, so FY
 * 2025-26's ZI/RM/0277 says nothing about FY 2026-27's counter), else over every document of the series.
 */
function maxExistingQuery(docType: string, prefix: string, periodKey: string): { sql: string; params: unknown[] } {
  const meta = SEQ_META[docType as 'INDENT' | 'PO' | 'GRN'];
  const escPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const fy = financialYearOfPeriodKey(periodKey);
  return {
    sql: `SELECT MAX(CAST(substring(${meta.column} from ${prefix.length + 1}) AS INTEGER)) AS max_num
            FROM ${meta.table}
           WHERE ${meta.column} LIKE $1 || '%'
             AND ${meta.column} ~ $2${fy ? ' AND financial_year = $3' : ''}`,
    params: fy ? [prefix, `^${escPrefix}[0-9]+$`, fy] : [prefix, `^${escPrefix}[0-9]+$`],
  };
}

async function inspectDocumentSequences(): Promise<SequenceHealthRow[]> {
  const rows = await query<{
    doc_type: string; period_key: string; prefix: string; padding: number; next_value: number;
  }>(
    `SELECT doc_type, period_key, prefix, padding, next_value
       FROM document_sequences
      WHERE doc_type IN ('INDENT', 'PO', 'GRN')
      ORDER BY doc_type, prefix`,
  );
  const out: SequenceHealthRow[] = [];
  for (const r of rows) {
    if (!SEQ_META[r.doc_type as 'INDENT' | 'PO' | 'GRN']) continue;
    const q = maxExistingQuery(r.doc_type, r.prefix, r.period_key);
    const maxRow = await queryOne<{ max_num: number | null }>(q.sql, q.params);
    const maxExisting = Number(maxRow?.max_num ?? 0);
    const currentNext = Number(r.next_value);
    // p7-del (3-Dec-2026): only up. A counter above the highest existing number stays where it is: the numbers
    // between were issued and their documents deleted (e.g. ZI/RM next 280, highest 0277: 0278 and 0279 were
    // issued), and lowering it would issue them again.
    const recommendedNext = Math.max(currentNext, maxExisting + 1, 1);
    out.push({
      docType: r.doc_type,
      periodKey: r.period_key,
      prefix: r.prefix,
      padding: Number(r.padding),
      financialYear: financialYearOfPeriodKey(r.period_key),
      currentNext,
      maxExisting,
      recommendedNext,
      gapCount: Math.max(0, currentNext - Math.max(1, maxExisting + 1)),
    });
  }
  return out;
}

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const entity = typeof req.query.entity === 'string' && req.query.entity ? req.query.entity : 'all';
    const status = typeof req.query.status === 'string' && req.query.status ? req.query.status : 'all';
    const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';

    const [all, sequences] = await Promise.all([detectTestCandidates(), inspectDocumentSequences()]);
    const filtered = all.filter((c) => {
      if (entity !== 'all' && c.entity !== entity) return false;
      if (status === 'open' && c.alreadyCancelled) return false;
      if (status === 'cancelled' && !c.alreadyCancelled) return false;
      if (search) {
        const hay = `${c.docNo} ${c.summary} ${c.matchedReason} ${c.createdByName ?? ''}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    sendOk(res, {
      records: filtered,
      sequences,
      counts: {
        total: filtered.length,
        activeOrOpen: filtered.filter((c) => !c.alreadyCancelled).length,
        cancelled: filtered.filter((c) => c.alreadyCancelled).length,
        deletable: filtered.filter((c) => c.canHardDelete).length,
      },
    });
  }),
);

const itemRefSchema = z.object({
  entity: z.enum(CLEANUP_ENTITIES as [CleanupEntity, ...CleanupEntity[]]),
  id: z.coerce.number().int().positive(),
});

router.post(
  '/bulk-cancel',
  validateBody(z.object({
    items: z.array(itemRefSchema).min(1, 'Select at least one test record.').max(1000),
    reason: z.string().trim().max(500).optional().default(''),
  })),
  asyncHandler(async (req, res) => {
    const { items, reason } = req.body as { items: { entity: CleanupEntity; id: number }[]; reason: string };
    const actor = actorFrom(req);
    const flagged = await detectTestCandidates();
    const byKey = new Map(flagged.map((c) => [c.key, c]));

    const targets = items.map((it) => {
      const match = byKey.get(`${it.entity}:${it.id}`);
      if (!match) {
        throw BusinessRuleError(`Record ${it.entity} #${it.id} is not flagged as a test record and cannot be bulk-cancelled here.`);
      }
      return match;
    });

    let cancelled = 0;
    await withTransaction(async (tx) => {
      for (const t of targets) {
        if (t.alreadyCancelled) continue;
        if (t.entity === 'indents') {
          await tx.query(
            `UPDATE purchase_indent_headers SET status = 'CANCELLED', updated_at = now(), updated_by = $2
              WHERE id = $1 AND status <> 'CANCELLED'`,
            [t.id, req.user!.id],
          );
        } else if (t.entity === 'purchase_orders') {
          await tx.query(
            `UPDATE purchase_order_headers SET status = 'CANCELLED', updated_at = now(), updated_by = $2
              WHERE id = $1 AND status <> 'CANCELLED'`,
            [t.id, req.user!.id],
          );
        } else if (t.entity === 'grn') {
          if (t.status !== 'DRAFT') {
            throw BusinessRuleError(`Posted GRN ${t.docNo} cannot be bulk-cancelled here; use GRN reversal/cancel.`);
          }
          await tx.query(
            `UPDATE grn_headers SET status = 'CANCELLED', updated_at = now(), updated_by = $2 WHERE id = $1`,
            [t.id, req.user!.id],
          );
        } else if (t.entity === 'requisitions') {
          await tx.query(
            `UPDATE requisition_headers SET status = 'CANCELLED', updated_at = now(), updated_by = $2
              WHERE id = $1 AND status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED')`,
            [t.id, req.user!.id],
          );
        } else if (t.entity === 'items' || t.entity === 'suppliers') {
          await tx.query(
            `UPDATE ${t.entity} SET is_active = FALSE, updated_at = now(), updated_by = $2 WHERE id = $1`,
            [t.id, req.user!.id],
          );
        } else {
          continue;
        }
        cancelled += 1;
        await auditIn(tx, {
          actor, action: 'CANCEL', entity: `admin.test_cleanup.${t.entity}`, entityId: t.id, entityLabel: t.docNo,
          before: { status: t.status }, after: { status: 'CANCELLED', reason }, message: `Test-record cleanup cancel: ${reason}`,
        });
      }
      if (cancelled > 0) {
        await auditIn(tx, {
          actor, action: 'CANCEL', entity: 'admin.test_cleanup', entityLabel: `${cancelled} test record(s)`,
          after: { count: cancelled, keys: targets.map((t) => t.key), reason },
          message: `Bulk-cancelled ${cancelled} AI/test record(s): ${reason}`,
        });
      }
    });

    sendOk(res, { cancelled, message: `Cancelled ${cancelled} test record(s).` });
  }),
);

/** The test-record entities that are documents, and their permanent-delete type. */
const CLEANUP_DOCUMENT_TYPES: Partial<Record<CleanupEntity, PermanentDeleteType>> = {
  grn: 'grn', purchase_orders: 'po', indents: 'indent', requisitions: 'requisition', direct_issues: 'direct-issue',
};

/**
 * Dependants first, in the permanent-delete batch's order (BATCH_ORDER): a direct issue that drew on a GRN's
 * MLN goes before that GRN (whose guard refuses while any issue drew on it), then GRNs, POs, indents and
 * requisitions; the masters the documents name (items, suppliers) last.
 */
export const DELETE_ORDER: readonly CleanupEntity[] = [
  ...BATCH_ORDER.flatMap((type) => CLEANUP_ENTITIES.filter((e) => CLEANUP_DOCUMENT_TYPES[e] === type)),
  'items', 'suppliers',
];

router.post(
  '/bulk-delete',
  validateBody(z.object({
    items: z.array(itemRefSchema).min(1, 'Select at least one test record.').max(1000),
    reason: z.string().trim().max(500).optional().default(''),
    confirm: z.string(),
    /** p7-del: test data whose numbers belong to genuine sheet documents: tombstones allow re-import. */
    allowReimport: z.boolean().default(false),
  })),
  asyncHandler(async (req, res) => {
    const { items, reason, confirm, allowReimport } = req.body as {
      items: { entity: CleanupEntity; id: number }[]; reason: string; confirm: string; allowReimport: boolean;
    };
    if (confirm !== 'DELETE TEST RECORDS') {
      throw ValidationError('Type "DELETE TEST RECORDS" to confirm permanent removal.');
    }
    const actor = actorFrom(req);
    const flagged = await detectTestCandidates();
    const byKey = new Map(flagged.map((c) => [c.key, c]));

    const selected = new Map<string, TestCandidate>();
    for (const it of items) {
      const k = `${it.entity}:${it.id}`;
      const match = byKey.get(k);
      if (!match) {
        throw BusinessRuleError(`Record ${it.entity} #${it.id} is not flagged as a test record and is protected from bulk test deletion.`);
      }
      selected.set(k, match);
    }

    const sorted = [...selected.values()].sort(
      (a, b) => DELETE_ORDER.indexOf(a.entity) - DELETE_ORDER.indexOf(b.entity) || a.id - b.id,
    );

    const deletedKeys: string[] = [];
    await withTransaction(async (tx) => {
      for (const t of sorted) {
        const docType = CLEANUP_DOCUMENT_TYPES[t.entity];
        if (docType) {
          // p7-del: the one permanent-delete mechanism (dependency guard, stock rule, full snapshot in the
          // audit log, tombstone). DELETE_ORDER deletes direct issues, then GRNs, POs and indents, so a selected chain goes.
          await permanentlyDeleteIn(tx, docType, t.id, {
            actor, reason, confirmNo: null, via: 'Test-record cleanup (bulk delete)', allowReimport,
          });
        } else if (t.entity === 'items') {
          const snap = await txQueryOne(tx, 'SELECT * FROM items WHERE id = $1', [t.id]);
          await tx.query('DELETE FROM items WHERE id = $1', [t.id]);
          await auditIn(tx, {
            actor, action: 'DELETE', entity: 'admin.test_cleanup.items', entityId: t.id, entityLabel: t.docNo,
            before: snap, message: `Permanently deleted test Item ${t.docNo}: ${reason}`,
          });
        } else if (t.entity === 'suppliers') {
          const snap = await txQueryOne(tx, 'SELECT * FROM suppliers WHERE id = $1', [t.id]);
          await tx.query('DELETE FROM suppliers WHERE id = $1', [t.id]);
          await auditIn(tx, {
            actor, action: 'DELETE', entity: 'admin.test_cleanup.suppliers', entityId: t.id, entityLabel: t.docNo,
            before: snap, message: `Permanently deleted test Supplier ${t.docNo}: ${reason}`,
          });
        }
        deletedKeys.push(t.key);
      }

      await auditIn(tx, {
        actor, action: 'DELETE', entity: 'admin.test_cleanup', entityLabel: `${deletedKeys.length} test record(s)`,
        after: { count: deletedKeys.length, keys: deletedKeys, reason },
        message: `Permanently deleted ${deletedKeys.length} AI/test record(s): ${reason}`,
      });
    });

    sendOk(res, { deleted: deletedKeys.length, keys: deletedKeys, message: `Permanently deleted ${deletedKeys.length} test record(s).` });
  }),
);

router.post(
  '/repair-sequences',
  validateBody(z.object({
    dryRun: z.boolean().default(true),
    confirm: z.string().optional(),
    reason: z.string().trim().max(500).optional(),
  })),
  asyncHandler(async (req, res) => {
    const { dryRun, confirm, reason } = req.body as { dryRun: boolean; confirm?: string; reason?: string };
    const current = await inspectDocumentSequences();
    const changes = current.filter((s) => s.currentNext !== s.recommendedNext);

    if (dryRun) {
      sendOk(res, {
        dryRun: true,
        sequences: current,
        changesCount: changes.length,
        message: changes.length === 0
          ? 'Every document sequence is above the highest existing document number. Counters are never lowered: a number once issued is not issued again.'
          : `${changes.length} sequence counter(s) are not above the highest existing document number and can be raised (counters are never lowered).`,
      });
      return;
    }

    if (confirm !== 'REPAIR SEQUENCES') {
      throw ValidationError('Type "REPAIR SEQUENCES" to align document sequences.');
    }

    const actor = actorFrom(req);
    const applied: { docType: string; prefix: string; financialYear: string | null; before: number; after: number }[] = [];
    await withTransaction(async (tx) => {
      for (const s of changes) {
        const locked = await txQueryOne<{ next_value: number }>(
          tx, 'SELECT next_value FROM document_sequences WHERE doc_type = $1 AND period_key = $2 FOR UPDATE',
          [s.docType, s.periodKey],
        );
        if (!locked) continue;
        const q = maxExistingQuery(s.docType, s.prefix, s.periodKey);
        const maxRow = await txQueryOne<{ max_num: number | null }>(tx, q.sql, q.params);
        // Only up (p7-del): never below the counter as it stands, so no issued number is reissued.
        const nextVal = Math.max(Number(locked.next_value), Number(maxRow?.max_num ?? 0) + 1, 1);
        if (nextVal > Number(locked.next_value)) {
          await tx.query(
            `UPDATE document_sequences SET next_value = $3, updated_at = now() WHERE doc_type = $1 AND period_key = $2`,
            [s.docType, s.periodKey, nextVal],
          );
          applied.push({ docType: s.docType, prefix: s.prefix, financialYear: s.financialYear, before: Number(locked.next_value), after: nextVal });
        }
      }
      if (applied.length > 0) {
        await auditIn(tx, {
          actor, action: 'UPDATE', entity: 'document_sequences', entityLabel: `${applied.length} sequence(s)`,
          after: { applied, reason: reason || 'Aligned after test-record cleanup' },
          message: `Repaired ${applied.length} document sequence counter(s) after cleanup.`,
        });
      }
    });

    sendOk(res, {
      dryRun: false,
      repaired: applied.length,
      applied,
      sequences: await inspectDocumentSequences(),
      message: `Raised ${applied.length} document sequence counter(s) to the highest existing number + 1 (none lowered).`,
    });
  }),
);

export default router;
