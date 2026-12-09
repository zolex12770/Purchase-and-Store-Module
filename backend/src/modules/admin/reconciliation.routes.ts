/**
 * Enterprise Indent, PO, GRN, Requisition & Inventory Reconciliation Engine
 *
 * Provides transactional line-level reconciliation, audit reports,
 * and automated waterfall reallocation of PO sources across multi-line indents.
 */
import { Router } from 'express';
import { z } from 'zod';
import {
  query,
  queryOne,
  withTransaction,
  txQuery,
  txQueryOne,
  SqlBuilder,
} from '../../db/index.js';
import {
  asyncHandler,
  sendOk,
  sendPage,
  validateBody,
  validateQuery,
  parsedQuery,
  listQuerySchema,
  offsetOf,
} from '../../core/http.js';
import { requirePermission } from '../../auth/middleware.js';
import { auditIn, actorFrom } from '../../core/audit.js';
import { dec, toQty } from '../../domain/money.js';

const router = Router();
router.use(requirePermission('po.create'));

/* ── 1. Indent <-> PO Line Reconciliation Report (SRS §11, §12) ───────────── */

const reportQuerySchema = listQuerySchema.extend({
  indentNo: z.string().trim().optional(),
  itemCode: z.string().trim().optional(),
  status: z.enum(['ALL', 'OPEN', 'PARTIALLY_ORDERED', 'FULLY_ORDERED', 'OVER_ORDERED', 'DISCREPANT']).default('ALL'),
});

router.get(
  '/indent-po/report',
  validateQuery(reportQuerySchema),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<z.infer<typeof reportQuerySchema>>(res);

    // 1. Fetch all indent lines with calculated balance
    const b = new SqlBuilder();
    if (q.indentNo) {
      const p = b.push(`%${q.indentNo.toLowerCase()}%`);
      b.addRaw(`lower(v.indent_no) LIKE ${p}`);
    }
    if (q.itemCode) {
      const p = b.push(`%${q.itemCode.toLowerCase()}%`);
      b.addRaw(`lower(v.item_code) LIKE ${p}`);
    }
    if (q.search) {
      const p = b.push(`%${q.search.toLowerCase()}%`);
      b.addRaw(`(lower(v.indent_no) LIKE ${p} OR lower(v.item_code) LIKE ${p} OR lower(v.item_description) LIKE ${p})`);
    }

    if (q.status === 'OPEN') {
      b.addRaw("v.line_status = 'OPEN'");
    } else if (q.status === 'PARTIALLY_ORDERED') {
      b.addRaw("v.line_status = 'PARTIALLY_ORDERED'");
    } else if (q.status === 'FULLY_ORDERED') {
      b.addRaw("v.line_status = 'FULLY_ORDERED'");
    } else if (q.status === 'OVER_ORDERED') {
      b.addRaw('v.ordered_qty > v.indent_qty');
    } else if (q.status === 'DISCREPANT') {
      b.addRaw(`(
        v.ordered_qty > v.indent_qty
        OR (
          v.ordered_qty = 0 AND EXISTS (
            SELECT 1 FROM purchase_indent_lines other_l
             WHERE other_l.indent_id = v.indent_id
               AND other_l.item_id = v.item_id
               AND other_l.id <> v.indent_line_id
               AND EXISTS (SELECT 1 FROM po_indent_sources s WHERE s.indent_line_id = other_l.id)
          )
        )
      )`);
    }

    const countRow = await queryOne<{ n: string }>(
      `SELECT COUNT(*) AS n FROM v_indent_line_balance v ${b.where()}`,
      b.params,
    );

    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));

    const lines = await query<{
      indent_line_id: number;
      indent_id: number;
      indent_no: string;
      indent_date: string;
      line_no: number;
      item_id: number;
      item_code: string;
      item_description: string;
      indent_qty: string;
      ordered_qty: string;
      pending_qty: string;
      line_status: string;
      is_eligible_for_po: boolean;
      uom_code: string;
    }>(
      `SELECT v.indent_line_id, v.indent_id, v.indent_no, v.indent_date, v.line_no,
              v.item_id, v.item_code, v.item_description,
              v.indent_qty, v.ordered_qty, v.pending_qty, v.line_status,
              v.is_eligible_for_po, u.code AS uom_code
         FROM v_indent_line_balance v
         LEFT JOIN lookups u ON u.id = v.uom_id
         ${b.where()}
        ORDER BY v.indent_no ASC, v.line_no ASC
        LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );

    // Fetch linked PO details for these lines
    const lineIds = lines.map((l) => l.indent_line_id);
    const sourceRows = lineIds.length > 0
      ? await query<{
          indent_line_id: number;
          po_id: number;
          po_no: string;
          po_date: string;
          po_status: string;
          consumed_qty: string;
          po_line_no: number;
          supplier_name: string;
        }>(
          `SELECT pis.indent_line_id, poh.id AS po_id, poh.po_no, poh.po_date,
                  poh.status AS po_status, pis.consumed_qty, pol.line_no AS po_line_no,
                  s.supplier_name
             FROM po_indent_sources pis
             JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
             JOIN purchase_order_headers poh ON poh.id = pol.po_id
             LEFT JOIN suppliers s ON s.id = poh.supplier_id
            WHERE pis.indent_line_id = ANY($1::bigint[])
              AND poh.status <> 'CANCELLED'
            ORDER BY poh.po_date ASC, poh.id ASC`,
          [lineIds],
        )
      : [];

    const sourcesByLine = new Map<number, typeof sourceRows>();
    for (const src of sourceRows) {
      if (!sourcesByLine.has(src.indent_line_id)) {
        sourcesByLine.set(src.indent_line_id, []);
      }
      sourcesByLine.get(src.indent_line_id)!.push(src);
    }

    const report = lines.map((l) => {
      const linked = sourcesByLine.get(l.indent_line_id) || [];
      const totalPoQty = linked.reduce((sum, p) => sum + Number(p.consumed_qty), 0);
      const indentQty = Number(l.indent_qty);
      const pendingQty = Number(l.pending_qty);

      let discrepancyStatus = 'RECONCILED';
      if (totalPoQty > indentQty) {
        discrepancyStatus = 'OVER_ORDERED';
      } else if (totalPoQty === 0 && l.is_eligible_for_po) {
        discrepancyStatus = 'AWAITING_PO';
      } else if (pendingQty > 0) {
        discrepancyStatus = 'PARTIALLY_ORDERED';
      }

      return {
        indentLineId: l.indent_line_id,
        indentId: l.indent_id,
        indentNo: l.indent_no,
        indentDate: l.indent_date,
        lineNo: l.line_no,
        itemId: l.item_id,
        itemCode: l.item_code,
        itemDescription: l.item_description,
        uom: l.uom_code,
        indentQty,
        totalPoQty,
        pendingQty,
        lineStatus: l.line_status,
        isEligibleForPo: l.is_eligible_for_po,
        discrepancyStatus,
        linkedPOs: linked.map((p) => ({
          poId: p.po_id,
          poNo: p.po_no,
          poDate: p.po_date,
          poStatus: p.po_status,
          consumedQty: Number(p.consumed_qty),
          supplierName: p.supplier_name,
        })),
      };
    });

    sendPage(res, report, Number(countRow?.n ?? 0), q.page, q.pageSize);
  }),
);

/* ── 2. Automatic Historical Waterfall Reallocation & Repair Engine ───────── */

router.post(
  '/indent-po/repair',
  requirePermission('system.admin'),
  validateBody(z.object({
    dryRun: z.boolean().default(false),
    targetIndentNo: z.string().trim().optional(),
  })),
  asyncHandler(async (req, res) => {
    const { dryRun, targetIndentNo } = req.body as { dryRun: boolean; targetIndentNo?: string };

    // 1. Identify all indents with multi-line items or over-ordered lines
    const candidateQuery = `
      SELECT DISTINCT h.id AS indent_id, h.indent_no
        FROM purchase_indent_headers h
        JOIN purchase_indent_lines l ON l.indent_id = h.id
       WHERE h.status <> 'CANCELLED'
         ${targetIndentNo ? 'AND upper(h.indent_no) = upper($1)' : ''}
         AND (
           -- Has over-ordered lines
           EXISTS (
             SELECT 1 FROM v_indent_line_balance v
              WHERE v.indent_id = h.id AND v.ordered_qty > v.indent_qty
           )
           -- OR has duplicate lines for the same item where at least one line is ordered
           OR EXISTS (
             SELECT 1 FROM purchase_indent_lines l2
              WHERE l2.indent_id = h.id
                AND l2.item_id = l.item_id
                AND l2.id <> l.id
                AND EXISTS (SELECT 1 FROM po_indent_sources s WHERE s.indent_line_id IN (l.id, l2.id))
           )
         )
       ORDER BY h.indent_no ASC
    `;
    const candidateIndents = await query<{ indent_id: number; indent_no: string }>(
      candidateQuery,
      targetIndentNo ? [targetIndentNo] : [],
    );

    if (dryRun) {
      sendOk(res, {
        dryRun: true,
        candidateIndentsCount: candidateIndents.length,
        candidateIndents: candidateIndents.map((ci) => ci.indent_no),
        message: `${candidateIndents.length} indent(s) identified for waterfall reallocation.`,
      });
      return;
    }

    const reallocatedIndents: {
      indentNo: string;
      itemCode: string;
      linesBefore: { lineNo: number; indentQty: number; orderedBefore: number }[];
      linesAfter: { lineNo: number; indentQty: number; orderedAfter: number; pendingAfter: number }[];
      reconciled: boolean;
    }[] = [];

    let totalSourcesUpdated = 0;
    let totalDanglingLinesClosed = 0;

    await withTransaction(async (tx) => {
      for (const cand of candidateIndents) {
        // Fetch all lines for this indent
        const indLines = await txQuery<{
          id: number;
          line_no: number;
          item_id: number;
          item_code: string;
          indent_qty: string;
        }>(
          tx,
          `SELECT id, line_no, item_id, item_code, indent_qty
             FROM purchase_indent_lines
            WHERE indent_id = $1
            ORDER BY item_id ASC, line_no ASC, id ASC`,
          [cand.indent_id],
        );

        // Group lines by item_id
        const linesByItem = new Map<number, typeof indLines>();
        for (const line of indLines) {
          if (!linesByItem.has(line.item_id)) {
            linesByItem.set(line.item_id, []);
          }
          linesByItem.get(line.item_id)!.push(line);
        }

        for (const [itemId, linesForThisItem] of linesByItem.entries()) {
          const lineIds = linesForThisItem.map((l) => l.id);

          // Get all PO lines linked to ANY line of this item on this indent
          const linkedPoLines = await txQuery<{
            source_id: number;
            po_line_id: number;
            po_id: number;
            consumed_qty: string;
            po_qty: string;
            po_date: string;
            po_line_no: number;
          }>(
            tx,
            `SELECT pis.id AS source_id, pis.po_line_id, pol.po_id,
                    pis.consumed_qty, pol.po_qty, poh.po_date, pol.line_no AS po_line_no
               FROM po_indent_sources pis
               JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
               JOIN purchase_order_headers poh ON poh.id = pol.po_id
              WHERE pis.indent_line_id = ANY($1::bigint[])
                AND poh.status <> 'CANCELLED'
              ORDER BY poh.po_date ASC, pol.po_id ASC, pol.line_no ASC, pol.id ASC`,
            [lineIds],
          );

          if (linkedPoLines.length === 0) continue;

          // Also capture pre-repair ordered balance
          const preBalance = await txQuery<{ indent_line_id: number; ordered_qty: string }>(
            tx,
            `SELECT pis.indent_line_id, SUM(pis.consumed_qty) AS ordered_qty
               FROM po_indent_sources pis
              WHERE pis.indent_line_id = ANY($1::bigint[])
              GROUP BY pis.indent_line_id`,
            [lineIds],
          );
          const preMap = new Map(preBalance.map((pb) => [pb.indent_line_id, Number(pb.ordered_qty)]));

          // Deduplicate PO lines (in case the same PO line was recorded multiple times)
          const distinctPoLines = new Map<number, { po_line_id: number; po_qty: number }>();
          for (const pl of linkedPoLines) {
            if (!distinctPoLines.has(pl.po_line_id)) {
              distinctPoLines.set(pl.po_line_id, {
                po_line_id: pl.po_line_id,
                po_qty: Number(pl.po_qty || pl.consumed_qty),
              });
            }
          }

          // Delete current unbalanced po_indent_sources for this indent + item
          await tx.query(
            'DELETE FROM po_indent_sources WHERE indent_line_id = ANY($1::bigint[])',
            [lineIds],
          );

          // Waterfall allocation:
          // Remaining capacity of each indent line
          const lineCapacities = linesForThisItem.map((l) => ({
            id: l.id,
            lineNo: l.line_no,
            indentQty: Number(l.indent_qty),
            remainingCap: Number(l.indent_qty),
            allocatedQty: 0,
          }));

          const poLineList = Array.from(distinctPoLines.values());

          for (const pol of poLineList) {
            let qtyToAllocate = pol.po_qty;

            for (const cap of lineCapacities) {
              if (qtyToAllocate <= 0) break;
              if (cap.remainingCap > 0) {
                const alloc = Math.min(qtyToAllocate, cap.remainingCap);
                await tx.query(
                  `INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty)
                   VALUES ($1, $2, $3, $4)
                   ON CONFLICT (po_line_id, indent_line_id)
                   DO UPDATE SET consumed_qty = po_indent_sources.consumed_qty + $4`,
                  [pol.po_line_id, cap.id, cand.indent_id, alloc],
                );
                cap.remainingCap -= alloc;
                cap.allocatedQty += alloc;
                qtyToAllocate -= alloc;
                totalSourcesUpdated++;
              }
            }

            // If PO quantity exceeds total capacity across all lines, allocate overflow to the last line
            if (qtyToAllocate > 0) {
              const lastCap = lineCapacities[lineCapacities.length - 1];
              await tx.query(
                `INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty)
                 VALUES ($1, $2, $3, $4)
                 ON CONFLICT (po_line_id, indent_line_id)
                 DO UPDATE SET consumed_qty = po_indent_sources.consumed_qty + $4`,
                [pol.po_line_id, lastCap.id, cand.indent_id, qtyToAllocate],
              );
              lastCap.allocatedQty += qtyToAllocate;
              totalSourcesUpdated++;
            }
          }

          // Check if any formerly dangling open lines are now closed
          for (const cap of lineCapacities) {
            const wasZeroBefore = (preMap.get(cap.id) || 0) === 0;
            const isFilledNow = cap.remainingCap <= 0;
            if (wasZeroBefore && isFilledNow) {
              totalDanglingLinesClosed++;
            }
          }

          reallocatedIndents.push({
            indentNo: cand.indent_no,
            itemCode: linesForThisItem[0].item_code,
            linesBefore: linesForThisItem.map((l) => ({
              lineNo: l.line_no,
              indentQty: Number(l.indent_qty),
              orderedBefore: preMap.get(l.id) || 0,
            })),
            linesAfter: lineCapacities.map((c) => ({
              lineNo: c.lineNo,
              indentQty: c.indentQty,
              orderedAfter: c.allocatedQty,
              pendingAfter: Math.max(0, c.indentQty - c.allocatedQty),
            })),
            reconciled: lineCapacities.every((c) => c.remainingCap <= 0 || c.allocatedQty === 0),
          });
        }
      }

      await auditIn(tx, {
        actor: actorFrom(req),
        action: 'UPDATE',
        entity: 'po_indent_sources',
        entityLabel: 'Waterfall Reallocation & Line Reconciliation',
        message: `Waterfall reallocated PO sources across ${candidateIndents.length} indents. Closed ${totalDanglingLinesClosed} previously dangling indent lines.`,
      });
    });

    // Re-verify candidate lines after repair
    const remainingOverOrdered = await queryOne<{ n: string }>(
      'SELECT COUNT(*) AS n FROM v_indent_line_balance WHERE ordered_qty > indent_qty',
    );
    const newEligibleCount = await queryOne<{ n: string }>(
      'SELECT COUNT(*) AS n FROM v_indent_line_balance WHERE is_eligible_for_po = TRUE',
    );

    sendOk(res, {
      success: true,
      indentsProcessed: candidateIndents.length,
      itemGroupsReconciled: reallocatedIndents.length,
      totalSourcesUpdated,
      totalDanglingLinesClosed,
      remainingOverOrderedLines: Number(remainingOverOrdered?.n ?? 0),
      newEligibleLinesCount: Number(newEligibleCount?.n ?? 0),
      sampleReconciled: reallocatedIndents.slice(0, 10),
      message: `Waterfall reconciliation completed successfully. Closed ${totalDanglingLinesClosed} false-open indent lines.`,
    });
  }),
);

/* ── 3. PO <-> GRN Line Reconciliation Summary (SRS §13, §14) ─────────────── */

router.get(
  '/po-grn/audit',
  asyncHandler(async (_req, res) => {
    const summary = await queryOne<{
      totalPoLines: string;
      completedPoLines: string;
      partiallyReceivedLines: string;
      awaitingReceiptLines: string;
      overReceivedLines: string;
      unlinkedGrnLines: string;
    }>(`
      SELECT
        COUNT(*)::int AS "totalPoLines",
        COUNT(CASE WHEN v.line_status = 'COMPLETED' THEN 1 END)::int AS "completedPoLines",
        COUNT(CASE WHEN v.line_status = 'PARTIALLY_RECEIVED' THEN 1 END)::int AS "partiallyReceivedLines",
        COUNT(CASE WHEN v.line_status = 'AWAITING_RECEIPT' THEN 1 END)::int AS "awaitingReceiptLines",
        COUNT(CASE WHEN v.received_qty > v.po_qty THEN 1 END)::int AS "overReceivedLines",
        (SELECT COUNT(*)::int FROM grn_lines gl WHERE gl.po_line_id IS NULL) AS "unlinkedGrnLines"
      FROM v_po_line_balance v
    `);

    sendOk(res, summary);
  }),
);

/* ── 4. Requisition <-> Inventory Issue Reconciliation Summary (SRS §36, §37) ─ */

router.get(
  '/requisition-inventory/audit',
  asyncHandler(async (_req, res) => {
    const summary = await queryOne<{
      totalRequisitions: string;
      approvedRequisitions: string;
      issuedRequisitions: string;
      partiallyIssuedRequisitions: string;
      ledgerMismatches: string;
    }>(`
      SELECT
        COUNT(*)::int AS "totalRequisitions",
        COUNT(CASE WHEN rh.status = 'APPROVED' THEN 1 END)::int AS "approvedRequisitions",
        COUNT(CASE WHEN rh.status = 'ISSUED' THEN 1 END)::int AS "issuedRequisitions",
        COUNT(CASE WHEN rh.status = 'PARTIALLY_ISSUED' THEN 1 END)::int AS "partiallyIssuedRequisitions",
        (
          SELECT COUNT(*)::int
            FROM requisition_issues ri
           WHERE round(
             (SELECT COALESCE(SUM(ril.issue_qty), 0) FROM requisition_issue_lines ril WHERE ril.requisition_issue_id = ri.id), 4
           ) <> round(
             (SELECT COALESCE(SUM(sl.outward_qty), 0) FROM stock_ledger sl WHERE sl.reference_type = 'REQUISITION_ISSUE' AND sl.reference_id = ri.id), 4
           )
        ) AS "ledgerMismatches"
      FROM requisition_headers rh
    `);

    sendOk(res, summary);
  }),
);

export default router;
