/**
 * Inward Material Logbook (QC) & Inward Material FMS synchronization + workflow service.
 *
 * Responsibilities:
 * 1. Real-time ERP hooks:
 *    - When a GRN is posted (`syncGrnPostToLogbookAndFms`), auto-creates/updates
 *      `qc_inward_logbook` + `qc_inward_logbook_trips` (preserving all earlier trips'
 *      receipt-wise scores untouched) AND creates `inward_material_fms` tracking rows.
 *    - When QC makes or amends a decision (`syncQcDecisionToLogbookAndFms`), updates the
 *      exact trip's QC quantities & quality score + cumulative Logbook stats AND
 *      synchronizes FMS Steps 04/05/07/11.
 * 2. Historical Google Sheet Importer (`importHistoricalQcSheets`):
 *    - Imports ALL historical rows from `New Inward Material Logbook(QC)` and
 *      `INWARD MATERIAL FMS` tabs of reference sheet `1v-r7cdHsnWBPJhe7RgaNYgnl5T7kPhvAIIf58-q770g`
 *      idempotently (`ON CONFLICT DO NOTHING` on source row), preserving original
 *      sheet scores alongside receipt-wise computed scores.
 */
import fs from 'node:fs';
import { withTransaction, query, queryOne, txQuery, txQueryOne, type Queryable } from '../../db/index.js';
import { googleKeyFile } from '../../config/google.js';
import { env } from '../../config/env.js';
import { toDateOnly } from '../../domain/numbering.js';
import {
  scoreLogbookTrips, addDaysIso, computeQualityScorePct, round2, type TripScoreInput,
} from '../../domain/qc-scoring.js';

export const QC_REFERENCE_SHEET_ID = '1v-r7cdHsnWBPJhe7RgaNYgnl5T7kPhvAIIf58-q770g';

const MONTHS: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

export function parseFlexibleDate(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw.toISOString().slice(0, 10);
  const s = String(raw).trim();
  if (!s || /^(not rcv|not applicable|na|-|nil)$/i.test(s)) return null;
  // ISO YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  // Excel serial number (e.g. 45386)
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const serial = Math.floor(Number(s));
    const d = new Date(Date.UTC(1899, 11, 30) + serial * 86_400_000);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  }
  // D-MMM-YYYY or DD-MMM-YYYY (e.g. 4-Apr-2024, 15-Apr-2026)
  const m1 = /^(\d{1,2})[-/\s]([A-Za-z]{3})[-/\s](\d{2,4})/.exec(s);
  if (m1) {
    const mon = MONTHS[m1[2]!.toLowerCase()];
    if (mon) {
      const yr = m1[3]!.length === 2 ? `20${m1[3]}` : m1[3]!;
      return `${yr}-${mon}-${m1[1]!.padStart(2, '0')}`;
    }
  }
  // DD/MM/YYYY [time]
  const m2 = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})/.exec(s);
  if (m2) {
    const d = Number(m2[1]);
    const m = Number(m2[2]);
    const yr = m2[3]!.length === 2 ? `20${m2[3]}` : m2[3]!;
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${yr}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }
  return null;
}

export function parseFlexibleTimestamp(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s || /^(not rcv|not applicable|na|-|nil)$/i.test(s)) return null;
  const isoDate = parseFlexibleDate(s);
  if (!isoDate) return null;
  const tm = /(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i.exec(s);
  if (!tm) return `${isoDate}T00:00:00+05:30`;
  let h = Number(tm[1]);
  const min = Number(tm[2]);
  const sec = Number(tm[3] ?? 0);
  const ampm = tm[4]?.toUpperCase();
  if (ampm === 'PM' && h < 12) h += 12;
  if (ampm === 'AM' && h === 12) h = 0;
  return `${isoDate}T${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}+05:30`;
}

export function parseFlexNum(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim().replace(/,/g, '');
  if (!s || /^(not rcv|not applicable|close|na|-|#div\/0!|#value!|#ref!)$/i.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export async function getRetentionDays(db?: Queryable): Promise<number> {
  const row = db
    ? await txQueryOne<{ value: unknown }>(db, `SELECT value FROM app_settings WHERE key = 'qc.fms.sample_retention_days'`)
    : await queryOne<{ value: unknown }>(`SELECT value FROM app_settings WHERE key = 'qc.fms.sample_retention_days'`);
  const raw = row?.value;
  const n = Number(typeof raw === 'string' ? raw.replace(/"/g, '') : raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 90;
}

export function deriveQualityStatusLabel(qcStatus: string, holdQty: number, rejectedQty: number): string {
  if (qcStatus === 'QC_PASSED') return 'QC OK';
  if (qcStatus === 'ACCEPTED_WITH_DEVIATION') return rejectedQty > 0 ? 'QC PARTIAL REJECT' : 'APPROVED ON DEVIATION';
  if (qcStatus === 'QC_FAILED') return 'REJECTED';
  if (qcStatus === 'REWORK') return 'REWORK (DECISION PENDING)';
  if (qcStatus === 'ON_HOLD' || holdQty > 0) return 'HOLD (DECISION PENDING)';
  if (qcStatus === 'NOT_APPLICABLE') return 'WITHOUT INSPECTION';
  return 'PENDING QC';
}

/**
 * Computes FMS step workflow pointer (current_step, pending_with_role, overall_status)
 * uniformly from row state.
 */
export function computeFmsWorkflowState(row: {
  step2_status: string;
  tc_verification_status: string;
  qc_result: string;
  abnormality_status: string;
  deviation_status: string;
  erp_final_status: string;
  vehicle_status: string;
  invoice_shared_to_store_status: string;
  return_dispatch_status: string;
  disposal_status: string;
}): { currentStep: number; pendingWithRole: string; overallStatus: string } {
  if (row.step2_status === 'PENDING') {
    return { currentStep: 2, pendingWithRole: 'STORE', overallStatus: 'PENDING' };
  }
  if (row.tc_verification_status === 'PENDING') {
    return { currentStep: 3, pendingWithRole: 'QC', overallStatus: 'IN_PROGRESS' };
  }
  if (row.qc_result === 'PENDING') {
    return { currentStep: 4, pendingWithRole: 'QC', overallStatus: 'IN_PROGRESS' };
  }
  if (row.abnormality_status === 'PENDING') {
    return { currentStep: 5, pendingWithRole: 'QC', overallStatus: 'IN_PROGRESS' };
  }
  if (row.deviation_status === 'PENDING' || row.deviation_status === 'SUBMITTED') {
    return {
      currentStep: 6,
      pendingWithRole: row.deviation_status === 'SUBMITTED' ? 'QUALITY_MANAGER' : 'QC',
      overallStatus: 'IN_PROGRESS',
    };
  }
  if (row.erp_final_status === 'PENDING') {
    return { currentStep: 7, pendingWithRole: 'QC', overallStatus: 'IN_PROGRESS' };
  }
  if (row.erp_final_status === 'HOLD') {
    return { currentStep: 7, pendingWithRole: 'QUALITY_MANAGER', overallStatus: 'HOLD' };
  }
  if (row.erp_final_status === 'REJECT') {
    if (row.vehicle_status === 'PENDING' || row.vehicle_status === 'NOT_APPLICABLE') {
      return { currentStep: 8, pendingWithRole: 'PURCHASE', overallStatus: 'REJECTED' };
    }
    if (row.invoice_shared_to_store_status !== 'SHARED' && row.invoice_shared_to_store_status !== 'NOT_APPLICABLE') {
      return { currentStep: 9, pendingWithRole: 'ACCOUNTS', overallStatus: 'REJECTED' };
    }
    if (row.return_dispatch_status !== 'RETURNED' && row.return_dispatch_status !== 'NOT_APPLICABLE') {
      return { currentStep: 10, pendingWithRole: 'STORE', overallStatus: 'REJECTED' };
    }
    if (row.disposal_status === 'PENDING' || row.disposal_status === 'RETAINED') {
      return { currentStep: 11, pendingWithRole: 'QC', overallStatus: 'REJECTED' };
    }
    return { currentStep: 11, pendingWithRole: 'COMPLETED', overallStatus: 'COMPLETED' };
  }
  // ACCEPT / APPROVED ON DEVIATION
  if (row.disposal_status === 'PENDING' || row.disposal_status === 'RETAINED') {
    return { currentStep: 11, pendingWithRole: 'QC', overallStatus: 'IN_PROGRESS' };
  }
  return { currentStep: 11, pendingWithRole: 'COMPLETED', overallStatus: 'COMPLETED' };
}

/**
 * Auto-creates/updates `qc_inward_logbook`, `qc_inward_logbook_trips`, and
 * `inward_material_fms` when a GRN is posted (or its lines edited while open).
 */
export async function syncGrnPostToLogbookAndFms(tx: Queryable, grnId: number, userId?: number | null): Promise<void> {
  const grn = await txQueryOne<{
    id: number; grn_no: string; grn_date: string; supplier_id: number | null; supplier_name: string;
    invoice_no: string | null; invoice_date: string | null; status: string;
  }>(
    tx,
    `SELECT gh.id, gh.grn_no, gh.grn_date, gh.supplier_id, COALESCE(s.supplier_name, '') AS supplier_name,
            gh.invoice_no, gh.invoice_date, gh.status
       FROM grn_headers gh
       LEFT JOIN suppliers s ON s.id = gh.supplier_id
      WHERE gh.id = $1`,
    [grnId],
  );
  if (!grn || grn.status !== 'POSTED') return;

  const lines = await txQuery<{
    id: number; line_no: number; po_line_id: number | null; item_id: number; item_code: string;
    item_description: string; grn_qty: string; accepted_qty: string | null; rejected_qty: string | null;
    rate: string; tc_availability: string; qc_required: boolean; uom_code: string;
    material_type: string; main_group: string; po_id: number | null; po_no: string;
    po_date: string | null; po_qty: string | null; expected_delivery_date: string | null;
    qc_id: number | null; qc_status: string | null; qc_accepted: string | null; qc_rejected: string | null;
  }>(
    tx,
    `SELECT gl.id, gl.line_no, gl.po_line_id, gl.item_id, gl.item_code,
            COALESCE(NULLIF(i.item_name, ''), gl.item_description) AS item_description,
            gl.grn_qty, gl.accepted_qty, gl.rejected_qty, gl.rate,
            COALESCE(gl.tc_availability, '') AS tc_availability,
            COALESCE(gl.qc_required, i.qc_required, FALSE) AS qc_required,
            COALESCE(u.code, '') AS uom_code,
            COALESCE(it.name, mg.name, '') AS material_type,
            COALESCE(mg.name, '') AS main_group,
            pol.po_id, COALESCE(poh.po_no, '') AS po_no, poh.po_date, pol.po_qty,
            COALESCE(pol.delivery_date, poh.delivery_date) AS expected_delivery_date,
            qi.id AS qc_id, qi.status AS qc_status, qi.accepted_qty AS qc_accepted, qi.rejected_qty AS qc_rejected
       FROM grn_lines gl
       JOIN items i ON i.id = gl.item_id
       LEFT JOIN lookups u ON u.id = gl.uom_id
       LEFT JOIN lookups it ON it.id = i.item_type_id
       LEFT JOIN lookups mg ON mg.id = i.main_group_id
       LEFT JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
       LEFT JOIN purchase_order_headers poh ON poh.id = pol.po_id
       LEFT JOIN LATERAL (
         SELECT q.id, q.status, q.accepted_qty, q.rejected_qty
           FROM qc_inspections q WHERE q.grn_line_id = gl.id AND q.status <> 'CANCELLED'
          ORDER BY q.id DESC LIMIT 1
       ) qi ON TRUE
      WHERE gl.grn_id = $1 AND gl.voided_at IS NULL
      ORDER BY gl.line_no`,
    [grnId],
  );

  const grnDateIso = toDateOnly(grn.grn_date);
  const poDateIso = (d: string | null) => (d ? toDateOnly(d) : null);
  const retentionDays = await getRetentionDays(tx);

  for (const l of lines) {
    // 1. Logbook upsert & trip scoring for all inward receipts with PO OR QC requirement
    if (l.qc_required || l.po_line_id != null) {
      await upsertLogbookAndTripForGrnLine(tx, {
        grnId: grn.id,
        grnNo: grn.grn_no,
        grnDate: grnDateIso,
        invoiceNo: grn.invoice_no ?? '',
        supplierId: grn.supplier_id,
        supplierName: grn.supplier_name,
        grnLineId: l.id,
        poId: l.po_id,
        poLineId: l.po_line_id,
        poNo: l.po_no || grn.grn_no,
        poDate: poDateIso(l.po_date),
        expectedDeliveryDate: poDateIso(l.expected_delivery_date),
        poQty: Number(l.po_qty ?? l.grn_qty),
        itemId: l.item_id,
        itemCode: l.item_code,
        itemName: l.item_description,
        materialType: l.material_type,
        uomCode: l.uom_code,
        receivedQty: Number(l.grn_qty),
        qcInspectionId: l.qc_id,
        qcStatus: l.qc_required ? (l.qc_status ?? 'PENDING_QC') : 'NOT_APPLICABLE',
        acceptedQty: l.qc_required
          ? (['QC_PASSED', 'ACCEPTED_WITH_DEVIATION'].includes(l.qc_status ?? '') ? Number(l.qc_accepted ?? 0) : 0)
          : Number(l.accepted_qty ?? l.grn_qty),
        rejectedQty: l.qc_required ? Number(l.qc_rejected ?? 0) : Number(l.rejected_qty ?? 0),
        holdQty: l.qc_status === 'ON_HOLD' ? Number(l.grn_qty) : 0,
        issueRemarks: '',
        inspectionDate: null,
      });
    }

    // 2. Auto-create / update Inward Material FMS row for QC-required items (or when inspection exists)
    if (l.qc_required || l.qc_id != null) {
      const existingFms = await txQueryOne<{ id: number }>(
        tx, 'SELECT id FROM inward_material_fms WHERE grn_line_id = $1', [l.id],
      );
      if (!existingFms) {
        const dt = new Date(grnDateIso + 'T00:00:00Z');
        const monthLbl = dt.toLocaleString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' }).replace(' ', '-');
        const wkNum = Math.min(5, Math.ceil(dt.getUTCDate() / 7));
        const wkLbl = `${monthLbl.split('-')[0]} - Wk${wkNum}`;
        const fms = await txQueryOne<{ id: number }>(
          tx,
          `INSERT INTO inward_material_fms (
             source_origin, month_label, week_label, material_type,
             grn_id, grn_line_id, qc_inspection_id, po_id, po_line_id,
             grn_no, grn_date, supplier_id, supplier_name, bill_no, bill_date,
             item_id, item_code, item_name, po_no, po_date, main_group,
             order_qty, uom_code, base_qty, rate, received_qty,
             tc_availability, step1_completed_at, step1_by,
             step2_status, tc_verification_status, qc_result, abnormality_status, deviation_status,
             erp_final_status, retention_days, current_step, pending_with_role, overall_status,
             sla_due_at
           ) VALUES (
             'ERP', $1, $2, $3,
             $4, $5, $6, $7, $8,
             $9, $10, $11, $12, $13, $14,
             $15, $16, $17, $18, $19, $20,
             $21, $22, $21, $23, $24,
             $25, now(), $26,
             'PENDING', 'PENDING', 'PENDING', 'PENDING', 'PENDING',
             'PENDING', $27, 2, 'STORE', 'PENDING', now() + interval '2 hours'
           ) RETURNING id`,
          [
            monthLbl, wkLbl, l.material_type || l.main_group || 'Raw material',
            grn.id, l.id, l.qc_id, l.po_id, l.po_line_id,
            grn.grn_no, grnDateIso, grn.supplier_id, grn.supplier_name,
            grn.invoice_no ?? '', grn.invoice_date ? toDateOnly(grn.invoice_date) : null,
            l.item_id, l.item_code, l.item_description, l.po_no || '', poDateIso(l.po_date), l.main_group || '',
            Number(l.po_qty ?? l.grn_qty), l.uom_code, Number(l.rate || 0), Number(l.grn_qty),
            l.tc_availability || 'PENDING', userId ?? null, retentionDays,
          ],
        );
        if (fms) {
          await tx.query(
            `INSERT INTO inward_fms_history (fms_id, step_no, action, actor_user_id, actor_role, remarks)
             VALUES ($1, 1, 'AUTO_CREATED_ON_GRN_POST', $2, 'STORE', $3)`,
            [fms.id, userId ?? null, `Step 01 auto-created from posted GRN ${grn.grn_no} (${l.item_code})`],
          );
        }
      } else {
        await tx.query(
          `UPDATE inward_material_fms
              SET qc_inspection_id = COALESCE($2, qc_inspection_id),
                  received_qty = $3, updated_at = now()
            WHERE id = $1`,
          [existingFms.id, l.qc_id, Number(l.grn_qty)],
        );
      }
    }
  }
}

interface LogbookLinePayload {
  grnId: number;
  grnNo: string;
  grnDate: string;
  invoiceNo: string;
  supplierId: number | null;
  supplierName: string;
  grnLineId: number;
  poId: number | null;
  poLineId: number | null;
  poNo: string;
  poDate: string | null;
  expectedDeliveryDate: string | null;
  poQty: number;
  itemId: number;
  itemCode: string;
  itemName: string;
  materialType: string;
  uomCode: string;
  receivedQty: number;
  qcInspectionId: number | null;
  qcStatus: string;
  acceptedQty: number;
  rejectedQty: number;
  holdQty: number;
  issueRemarks: string;
  inspectionDate: string | null;
}

/**
 * Inserts/updates a Logbook header + its receipt trip row.
 * KEY INVARIANT: Previous trips' receipt-wise scores (`otd_score_pct`, `qty_score_pct`,
 * `quality_score_pct`, `overall_score_pct`) are NEVER overwritten when a new trip arrives!
 * Only the target `grnLineId` trip's score + cumulative PO/item summary are updated.
 */
async function upsertLogbookAndTripForGrnLine(tx: Queryable, p: LogbookLinePayload): Promise<number> {
  let lb = p.poLineId
    ? await txQueryOne<{ id: number }>(
        tx, `SELECT id FROM qc_inward_logbook WHERE source_origin = 'ERP' AND po_line_id = $1 LIMIT 1`, [p.poLineId],
      )
    : await txQueryOne<{ id: number }>(
        tx,
        `SELECT l.id FROM qc_inward_logbook l
           JOIN qc_inward_logbook_trips t ON t.logbook_id = l.id
          WHERE t.grn_line_id = $1 LIMIT 1`,
        [p.grnLineId],
      );

  const expectedDate = p.expectedDeliveryDate || addDaysIso(p.poDate, 20);

  if (!lb) {
    lb = await txQueryOne<{ id: number }>(
      tx,
      `INSERT INTO qc_inward_logbook (
         source_tag, source_origin, material_type, po_id, po_line_id, po_no, po_date,
         supplier_id, supplier_name, customer_name, item_id, item_code, item_name,
         po_qty, uom_code, invoice_no, expected_delivery_date, quality_status
       ) VALUES (
         $1, 'ERP', $2, $3, $4, $5, $6,
         $7, $8, '-', $9, $10, $11,
         $12, $13, $14, $15, $16
       ) RETURNING id`,
      [
        p.grnNo, p.materialType, p.poId, p.poLineId, p.poNo, p.poDate,
        p.supplierId, p.supplierName, p.itemId, p.itemCode, p.itemName,
        p.poQty, p.uomCode, p.invoiceNo, expectedDate,
        deriveQualityStatusLabel(p.qcStatus, p.holdQty, p.rejectedQty),
      ],
    );
  } else {
    await tx.query(
      `UPDATE qc_inward_logbook
          SET material_type = COALESCE(NULLIF($2, ''), material_type),
              po_qty = GREATEST($3::numeric, 0),
              item_name = COALESCE(NULLIF($4, ''), item_name),
              expected_delivery_date = COALESCE($5, expected_delivery_date),
              invoice_no = CASE WHEN invoice_no = '' THEN $6
                                WHEN $6 <> '' AND position($6 in invoice_no) = 0 THEN invoice_no || ', ' || $6
                                ELSE invoice_no END,
              updated_at = now()
        WHERE id = $1`,
      [lb!.id, p.materialType, p.poQty, p.itemName, expectedDate, p.invoiceNo],
    );
  }

  const logbookId = lb!.id;

  // Check if this GRN line already owns a trip row
  const existingTrip = await txQueryOne<{ id: number; trip_no: number }>(
    tx, 'SELECT id, trip_no FROM qc_inward_logbook_trips WHERE grn_line_id = $1', [p.grnLineId],
  );

  let targetTripNo: number;
  if (existingTrip) {
    targetTripNo = existingTrip.trip_no;
    await tx.query(
      `UPDATE qc_inward_logbook_trips
          SET qc_inspection_id = COALESCE($2, qc_inspection_id),
              invoice_no = COALESCE(NULLIF($3, ''), invoice_no),
              received_date = COALESCE($4, received_date),
              received_qty = $5, accepted_qty = $6, rejected_qty = $7, hold_qty = $8,
              inspection_date = COALESCE($9, inspection_date),
              quality_status = $10,
              issue_remarks = COALESCE(NULLIF($11, ''), issue_remarks),
              updated_at = now()
        WHERE id = $1`,
      [
        existingTrip.id, p.qcInspectionId, p.invoiceNo, p.grnDate,
        p.receivedQty, p.acceptedQty, p.rejectedQty, p.holdQty,
        p.inspectionDate, deriveQualityStatusLabel(p.qcStatus, p.holdQty, p.rejectedQty),
        p.issueRemarks,
      ],
    );
  } else {
    const maxRow = await txQueryOne<{ m: number }>(
      tx, 'SELECT COALESCE(MAX(trip_no), 0)::int AS m FROM qc_inward_logbook_trips WHERE logbook_id = $1', [logbookId],
    );
    targetTripNo = Number(maxRow?.m ?? 0) + 1;
    await tx.query(
      `INSERT INTO qc_inward_logbook_trips (
         logbook_id, trip_no, grn_id, grn_line_id, qc_inspection_id, grn_no, invoice_no,
         received_date, received_qty, accepted_qty, rejected_qty, hold_qty,
         inspection_date, quality_status, issue_remarks, expected_delivery_date, source_origin
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'ERP')`,
      [
        logbookId, targetTripNo, p.grnId, p.grnLineId, p.qcInspectionId, p.grnNo, p.invoiceNo,
        p.grnDate, p.receivedQty, p.acceptedQty, p.rejectedQty, p.holdQty,
        p.inspectionDate, deriveQualityStatusLabel(p.qcStatus, p.holdQty, p.rejectedQty),
        p.issueRemarks, expectedDate,
      ],
    );
  }

  // Recompute target trip score (preserving earlier trips' locked scores!) + cumulative score
  await recomputeLogbookScores(tx, logbookId, targetTripNo);
  return logbookId;
}

/**
 * Recomputes ONLY `onlyTripNo` (or all trips if `onlyTripNo === null`) AND the cumulative row
 * on `qc_inward_logbook`, ensuring previous trips retain their own historical scores untouched.
 */
export async function recomputeLogbookScores(
  tx: Queryable, logbookId: number, onlyTripNo: number | null,
): Promise<void> {
  const header = await txQueryOne<{
    po_qty: string; po_date: string | null; expected_delivery_date: string | null;
  }>(tx, 'SELECT po_qty, po_date, expected_delivery_date FROM qc_inward_logbook WHERE id = $1', [logbookId]);
  if (!header) return;

  const trips = await txQuery<{
    id: number; trip_no: number; received_date: string | null; received_qty: string;
    accepted_qty: string; rejected_qty: string; hold_qty: string; expected_delivery_date: string | null;
    inspection_date: string | null; quality_status: string; issue_remarks: string;
  }>(
    tx,
    `SELECT id, trip_no, received_date, received_qty, accepted_qty, rejected_qty, hold_qty,
            expected_delivery_date, inspection_date, quality_status, issue_remarks
       FROM qc_inward_logbook_trips WHERE logbook_id = $1 ORDER BY trip_no ASC`,
    [logbookId],
  );
  if (trips.length === 0) return;

  const poQty = Number(header.po_qty || 0);
  const poDateIso = header.po_date ? toDateOnly(header.po_date) : null;
  const expIso = header.expected_delivery_date ? toDateOnly(header.expected_delivery_date) : null;

  const inputs: TripScoreInput[] = trips.map((t) => ({
    tripNo: Number(t.trip_no),
    receivedDate: t.received_date ? toDateOnly(t.received_date) : null,
    receivedQty: Number(t.received_qty || 0),
    acceptedQty: Number(t.accepted_qty || 0),
    rejectedQty: Number(t.rejected_qty || 0),
    holdQty: Number(t.hold_qty || 0),
    expectedDeliveryDate: t.expected_delivery_date ? toDateOnly(t.expected_delivery_date) : expIso,
    poDate: poDateIso,
    poQty,
  }));

  const { tripScores, cumulative } = scoreLogbookTrips(poQty, poDateIso, expIso, inputs);

  for (let i = 0; i < trips.length; i++) {
    const tr = trips[i]!;
    if (onlyTripNo !== null && Number(tr.trip_no) !== onlyTripNo) continue;
    const sc = tripScores[i]!;
    await tx.query(
      `UPDATE qc_inward_logbook_trips
          SET expected_delivery_date = $2, delivery_delay_days = $3, otd_score_pct = $4,
              cum_received_qty = $5, cum_accepted_qty = $6,
              pending_after_trip_qty = $7, pending_after_trip_pct = $8,
              qty_score_pct = $9, rejected_ppm = $10, rejection_pct = $11,
              quality_score_pct = $12, overall_score_pct = $13, month_code = $14,
              updated_at = now()
        WHERE id = $1`,
      [
        tr.id, sc.expectedDeliveryDate, sc.deliveryDelayDays, sc.otdScorePct,
        sc.cumReceivedQty, sc.cumAcceptedQty, sc.pendingAfterTripQty, sc.pendingAfterTripPct,
        sc.qtyScorePct, sc.rejectedPpm, sc.rejectionPct, sc.qualityScorePct, sc.overallScorePct,
        sc.monthCode,
      ],
    );
  }

  const latestTrip = trips[trips.length - 1]!;
  const anyRejected = trips.some((t) => /REJECT/i.test(t.quality_status));
  const anyHold = trips.some((t) => /HOLD/i.test(t.quality_status));
  const aggStatus = anyRejected && cumulative.acceptableQty === 0
    ? 'REJECTED'
    : anyHold
      ? 'HOLD (DECISION PENDING)'
      : (latestTrip.quality_status || 'QC OK');
  const latestInspDate = [...trips].reverse().find((t) => t.inspection_date)?.inspection_date ?? null;
  const issues = trips.map((t) => t.issue_remarks).filter(Boolean).join(' | ');

  await tx.query(
    `UPDATE qc_inward_logbook
        SET inspection_date = COALESCE($2, inspection_date),
            expected_delivery_date = $3,
            total_qty_received_date = $4,
            delivery_delay_days = $5,
            otd_score_pct = $6,
            total_received_qty = $7,
            pending_qty = $8,
            pending_qty_pct = $9,
            qty_score_pct = $10,
            rejected_rework_qty = $11,
            hold_qty = $12,
            acceptable_qty = $13,
            rejected_ppm = $14,
            rejection_pct = $15,
            quality_score_pct = $16,
            overall_score_pct = $17,
            quality_status = $18,
            issue_remarks = CASE WHEN $19 <> '' THEN $19 ELSE issue_remarks END,
            month_code = $20,
            updated_at = now()
      WHERE id = $1`,
    [
      logbookId, latestInspDate, cumulative.expectedDeliveryDate, cumulative.totalQtyReceivedDate,
      cumulative.deliveryDelayDays, cumulative.otdScorePct, cumulative.totalReceivedQty,
      cumulative.pendingQty, cumulative.pendingQtyPct, cumulative.qtyScorePct,
      cumulative.rejectedReworkQty, cumulative.holdQty, cumulative.acceptableQty,
      cumulative.rejectedPpm, cumulative.rejectionPct, cumulative.qualityScorePct,
      cumulative.overallScorePct, aggStatus, issues, cumulative.monthCode,
    ],
  );
}

/**
 * Syncs a QC inspection decision (`/decide`, `/change-decision`, or FMS Step 07) into both
 * `qc_inward_logbook` (trip + cumulative scores) and `inward_material_fms`.
 */
export async function syncQcDecisionToLogbookAndFms(
  tx: Queryable,
  qcInspectionId: number,
  actor: { id: number; employeeName: string; role?: string },
): Promise<void> {
  const qi = await txQueryOne<{
    id: number; grn_id: number; grn_line_id: number | null; grn_no: string;
    item_id: number; item_code: string; item_name: string; supplier_id: number | null;
    supplier_name: string; received_qty: string; accepted_qty: string; rejected_qty: string;
    hold_qty: string; status: string; inspection_date: string | null;
    inspection_report_url: string; remarks: string; rejection_reason: string;
    abnormality_notes: string; uom_code: string;
    grn_date: string; invoice_no: string | null;
    po_id: number | null; po_line_id: number | null; po_no: string | null;
    po_date: string | null; po_qty: string | null; expected_delivery_date: string | null;
    material_type: string | null;
  }>(
    tx,
    `SELECT qi.id, qi.grn_id, qi.grn_line_id, qi.grn_no, qi.item_id, qi.item_code, qi.item_name,
            qi.supplier_id, qi.supplier_name, qi.received_qty, qi.accepted_qty, qi.rejected_qty,
            COALESCE(qi.hold_qty, 0) AS hold_qty, qi.status, qi.inspection_date,
            COALESCE(qi.inspection_report_url, '') AS inspection_report_url,
            COALESCE(qi.remarks, '') AS remarks, COALESCE(qi.rejection_reason, '') AS rejection_reason,
            COALESCE(qi.abnormality_notes, '') AS abnormality_notes, qi.uom_code,
            gh.grn_date, gh.invoice_no,
            pol.po_id, gl.po_line_id, poh.po_no, poh.po_date, pol.po_qty,
            COALESCE(pol.delivery_date, poh.delivery_date) AS expected_delivery_date,
            COALESCE(it.name, mg.name, '') AS material_type
       FROM qc_inspections qi
       JOIN grn_headers gh ON gh.id = qi.grn_id
       LEFT JOIN grn_lines gl ON gl.id = qi.grn_line_id
       LEFT JOIN items i ON i.id = qi.item_id
       LEFT JOIN lookups it ON it.id = i.item_type_id
       LEFT JOIN lookups mg ON mg.id = i.main_group_id
       LEFT JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
       LEFT JOIN purchase_order_headers poh ON poh.id = pol.po_id
      WHERE qi.id = $1`,
    [qcInspectionId],
  );
  if (!qi || !qi.grn_line_id) return;

  const rcvQty = Number(qi.received_qty || 0);
  const accQty = Number(qi.accepted_qty || 0);
  const rejQty = Number(qi.rejected_qty || 0);
  const hldQty = qi.status === 'ON_HOLD'
    ? Math.max(0, round2(rcvQty - accQty - rejQty))
    : Number(qi.hold_qty || 0);
  const inspDate = qi.inspection_date ? toDateOnly(qi.inspection_date) : toDateOnly(new Date());

  await upsertLogbookAndTripForGrnLine(tx, {
    grnId: qi.grn_id,
    grnNo: qi.grn_no,
    grnDate: toDateOnly(qi.grn_date),
    invoiceNo: qi.invoice_no ?? '',
    supplierId: qi.supplier_id,
    supplierName: qi.supplier_name,
    grnLineId: qi.grn_line_id,
    poId: qi.po_id,
    poLineId: qi.po_line_id,
    poNo: qi.po_no || qi.grn_no,
    poDate: qi.po_date ? toDateOnly(qi.po_date) : null,
    expectedDeliveryDate: qi.expected_delivery_date ? toDateOnly(qi.expected_delivery_date) : null,
    poQty: Number(qi.po_qty ?? rcvQty),
    itemId: qi.item_id,
    itemCode: qi.item_code,
    itemName: qi.item_name,
    materialType: qi.material_type ?? '',
    uomCode: qi.uom_code,
    receivedQty: rcvQty,
    qcInspectionId: qi.id,
    qcStatus: qi.status,
    acceptedQty: accQty,
    rejectedQty: rejQty,
    holdQty: hldQty,
    issueRemarks: [qi.rejection_reason, qi.abnormality_notes, qi.remarks].filter(Boolean).join(' — '),
    inspectionDate: inspDate,
  });

  // Sync FMS record for this GRN line if present
  const fms = await txQueryOne<Record<string, unknown>>(
    tx, 'SELECT * FROM inward_material_fms WHERE grn_line_id = $1 FOR UPDATE', [qi.grn_line_id],
  );
  if (!fms) return;

  const retentionDays = Number(fms.retention_days ?? (await getRetentionDays(tx)));
  let qcResult = String(fms.qc_result ?? 'PENDING');
  let erpFinal = String(fms.erp_final_status ?? 'PENDING');
  let retDate = fms.sample_retention_date ? toDateOnly(String(fms.sample_retention_date)) : null;

  if (qi.status === 'QC_PASSED' || qi.status === 'ACCEPTED_WITH_DEVIATION') {
    qcResult = 'ACCEPTED';
    erpFinal = 'ACCEPT';
    retDate = retDate ?? addDaysIso(inspDate, retentionDays);
  } else if (qi.status === 'QC_FAILED') {
    qcResult = 'REJECTED';
    erpFinal = 'REJECT';
    retDate = retDate ?? addDaysIso(inspDate, retentionDays);
  } else if (qi.status === 'ON_HOLD' || qi.status === 'REWORK') {
    qcResult = 'HOLD';
    erpFinal = 'HOLD';
  } else if (qi.status === 'QC_IN_PROGRESS') {
    qcResult = 'PENDING';
  }

  const step2Status = String(fms.step2_status) === 'PENDING' ? 'COMPLETED' : String(fms.step2_status);
  const tcVerifStatus = String(fms.tc_verification_status) === 'PENDING' ? 'NOT_APPLICABLE' : String(fms.tc_verification_status);
  const abnDesc = qi.abnormality_notes || qi.rejection_reason || String(fms.abnormality_desc || '');
  const abnStatus = abnDesc ? 'RECORDED' : (qi.status === 'QC_PASSED' ? 'NOT_APPLICABLE' : String(fms.abnormality_status));
  const devStatus = String(fms.deviation_status) === 'PENDING' && qi.status === 'QC_PASSED'
    ? 'NOT_APPLICABLE'
    : (qi.status === 'ACCEPTED_WITH_DEVIATION' && String(fms.deviation_status) === 'PENDING' ? 'APPROVED' : String(fms.deviation_status));
  const vehStatus = erpFinal === 'REJECT' && String(fms.vehicle_status) === 'NOT_APPLICABLE' ? 'PENDING' : String(fms.vehicle_status);
  const invStatus = erpFinal === 'REJECT' && String(fms.invoice_shared_to_store_status) === 'NOT_APPLICABLE' ? 'PENDING' : String(fms.invoice_shared_to_store_status);
  const dispStatus = erpFinal === 'REJECT' && String(fms.return_dispatch_status) === 'NOT_APPLICABLE' ? 'PENDING' : String(fms.return_dispatch_status);
  const disposalStatus = String(fms.disposal_status);

  const wf = computeFmsWorkflowState({
    step2_status: step2Status,
    tc_verification_status: tcVerifStatus,
    qc_result: qcResult,
    abnormality_status: abnStatus,
    deviation_status: devStatus,
    erp_final_status: erpFinal,
    vehicle_status: vehStatus,
    invoice_shared_to_store_status: invStatus,
    return_dispatch_status: dispStatus,
    disposal_status: disposalStatus,
  });

  await tx.query(
    `UPDATE inward_material_fms
        SET qc_inspection_id = $2,
            step2_status = $3,
            tc_verification_status = $4,
            qc_inspected_at = COALESCE(qc_inspected_at, now()),
            inspection_report_url = COALESCE(NULLIF($5, ''), inspection_report_url),
            qc_result = $6,
            qc_accepted_qty = $7,
            qc_rejected_qty = $8,
            qc_hold_qty = $9,
            step4_by = $10,
            abnormality_status = $11,
            abnormality_desc = $12,
            deviation_status = $13,
            erp_final_status = $14,
            erp_final_updated_at = CASE WHEN $14 IN ('ACCEPT','HOLD','REJECT') THEN now() ELSE erp_final_updated_at END,
            erp_final_by = $10,
            erp_final_by_name = $15,
            vehicle_status = $16,
            invoice_shared_to_store_status = $17,
            return_dispatch_status = $18,
            sample_retention_date = $19,
            current_step = $20,
            pending_with_role = $21,
            overall_status = $22,
            updated_at = now()
      WHERE id = $1`,
    [
      fms.id, qi.id, step2Status, tcVerifStatus, qi.inspection_report_url,
      qcResult, accQty, rejQty, hldQty, actor.id,
      abnStatus, abnDesc, devStatus, erpFinal, actor.employeeName,
      vehStatus, invStatus, dispStatus, retDate,
      wf.currentStep, wf.pendingWithRole, wf.overallStatus,
    ],
  );
}

/**
 * Reads & imports historical rows idempotently from both tabs of the reference Google Sheet.
 */
export async function importHistoricalQcSheets(spreadsheetId = QC_REFERENCE_SHEET_ID): Promise<{
  logbookRead: number;
  logbookInserted: number;
  logbookTripsInserted: number;
  fmsRead: number;
  fmsInserted: number;
}> {
  const { google } = await import('googleapis');
  const keyFile = googleKeyFile();
  const auth = keyFile && fs.existsSync(keyFile)
    ? new google.auth.GoogleAuth({ keyFile, scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'] })
    : undefined;
  const sheets = google.sheets({ version: 'v4', ...(auth ? { auth: auth as never } : { auth: env.GOOGLE_API_KEY }) });

  const [lbRes, fmsRes] = await Promise.all([
    sheets.spreadsheets.values.get({ spreadsheetId, range: "'New Inward Material Logbook(QC)'!A1:AM", valueRenderOption: 'FORMATTED_VALUE' }),
    sheets.spreadsheets.values.get({ spreadsheetId, range: "'INWARD MATERIAL FMS'!A1:AR", valueRenderOption: 'FORMATTED_VALUE' }),
  ]);

  const lbRows = lbRes.data.values ?? [];
  const fmsRows = fmsRes.data.values ?? [];

  let logbookRead = 0;
  let logbookInserted = 0;
  let logbookTripsInserted = 0;
  let fmsRead = 0;
  let fmsInserted = 0;

  // Lookup existing item/supplier maps in memory for quick enrichment (preserving raw sheet strings regardless!)
  const itemsList = await query<{ id: number; item_code: string }>('SELECT id, item_code FROM items WHERE deleted_at IS NULL');
  const itemByCode = new Map(itemsList.map((i) => [i.item_code.trim().toUpperCase(), i.id]));
  const suppliersList = await query<{ id: number; supplier_name: string }>('SELECT id, supplier_name FROM suppliers');
  const supByName = new Map(suppliersList.map((s) => [s.supplier_name.trim().toUpperCase(), s.id]));

  await withTransaction(async (tx) => {
    // 1. Historical Logbook migration (rows 2..N -> index 1..end)
    for (let idx = 1; idx < lbRows.length; idx++) {
      const r = lbRows[idx] ?? [];
      const tag = String(r[0] ?? '').trim();
      const poNo = String(r[2] ?? '').trim();
      const itemCode = String(r[7] ?? '').trim();
      const supplierName = String(r[5] ?? '').trim();
      if (!poNo && !itemCode && !supplierName) continue;
      logbookRead += 1;
      const sourceRowNo = idx + 1;

      const poDate = parseFlexibleDate(r[3]);
      const inspDate = parseFlexibleDate(r[4]);
      const poQty = parseFlexNum(r[9]) ?? 0;
      const rejQty = parseFlexNum(r[22]) ?? 0;
      const expDate = parseFlexibleDate(r[25]) ?? addDaysIso(poDate, 20);
      const qStatus = String(r[24] ?? '').trim() || 'QC OK';
      const issue = String(r[23] ?? '').trim();
      const invoiceNo = String(r[11] ?? '').trim();
      const sheetOtd = parseFlexNum(r[28]);
      const sheetTotRcv = parseFlexNum(r[29]) ?? 0;
      const sheetPendingRaw = String(r[30] ?? '').trim();
      const sheetQty = parseFlexNum(r[32]);
      const sheetQual = parseFlexNum(r[36]);
      const sheetOverall = parseFlexNum(r[37]);

      // Extract trips 1..5 (columns M/N=12/13, O/P=14/15, Q/R=16/17, S/T=18/19, U/V=20/21)
      const trips: TripScoreInput[] = [];
      const tripCols: Array<[number, number]> = [[12, 13], [14, 15], [16, 17], [18, 19], [20, 21]];
      for (let tIdx = 0; tIdx < tripCols.length; tIdx++) {
        const [dCol, qCol] = tripCols[tIdx]!;
        const td = parseFlexibleDate(r[dCol]);
        const tq = parseFlexNum(r[qCol]);
        if ((td !== null || tq !== null) && (tq ?? 0) > 0) {
          trips.push({
            tripNo: trips.length + 1,
            receivedDate: td,
            receivedQty: tq ?? 0,
            acceptedQty: tq ?? 0,
            rejectedQty: 0,
            holdQty: 0,
            expectedDeliveryDate: expDate,
            poDate,
            poQty,
          });
        }
      }
      // Distribute total rejected/hold onto the last trip for historical breakdown while summing accurately
      if (trips.length > 0 && rejQty > 0) {
        let rem = rejQty;
        for (let i = trips.length - 1; i >= 0 && rem > 0; i--) {
          const take = Math.min(trips[i]!.receivedQty, rem);
          trips[i]!.rejectedQty = take;
          trips[i]!.acceptedQty = Math.max(0, round2(trips[i]!.receivedQty - take));
          rem = round2(rem - take);
        }
        if (rem > 0) trips[trips.length - 1]!.rejectedQty = round2(trips[trips.length - 1]!.rejectedQty + rem);
      }

      const scored = scoreLogbookTrips(poQty, poDate, expDate, trips);
      const isHoldRow = /hold/i.test(qStatus);
      const acceptableFinal = isHoldRow ? 0 : scored.cumulative.acceptableQty;
      const diffFlag = sheetOverall !== null && scored.cumulative.overallScorePct !== null
        && Math.abs(sheetOverall - scored.cumulative.overallScorePct) > 2;

      const ins = await txQueryOne<{ id: number }>(
        tx,
        `INSERT INTO qc_inward_logbook (
           source_tag, source_row_no, source_origin, material_type,
           po_no, po_date, inspection_date, supplier_id, supplier_name, customer_name,
           item_id, item_code, item_name, po_qty, uom_code, invoice_no,
           expected_delivery_date, total_qty_received_date, delivery_delay_days, otd_score_pct,
           total_received_qty, pending_qty, pending_qty_pct, qty_score_pct,
           rejected_rework_qty, hold_qty, acceptable_qty, rejected_ppm, rejection_pct,
           quality_score_pct, overall_score_pct, quality_status, issue_remarks, month_code,
           sheet_otd_score_pct, sheet_qty_score_pct, sheet_quality_score_pct, sheet_overall_score_pct,
           sheet_pending_raw, score_reconciled_diff, raw_sheet_json
         ) VALUES (
           $1, $2, 'GOOGLE_SHEET', $3,
           $4, $5, $6, $7, $8, $9,
           $10, $11, $12, $13, $14, $15,
           $16, $17, $18, $19,
           $20, $21, $22, $23,
           $24, $25, $26, $27, $28,
           $29, $30, $31, $32, $33,
           $34, $35, $36, $37,
           $38, $39, $40
         ) ON CONFLICT (source_row_no) WHERE source_origin = 'GOOGLE_SHEET' AND source_row_no IS NOT NULL DO NOTHING
         RETURNING id`,
        [
          tag, sourceRowNo, String(r[1] ?? '').trim(),
          poNo, poDate, inspDate, supByName.get(supplierName.toUpperCase()) ?? null, supplierName,
          String(r[6] ?? '-').trim() || '-', itemByCode.get(itemCode.toUpperCase()) ?? null, itemCode,
          String(r[8] ?? '').trim(), poQty, String(r[10] ?? '').trim(), invoiceNo,
          expDate, scored.cumulative.totalQtyReceivedDate, scored.cumulative.deliveryDelayDays,
          scored.cumulative.otdScorePct ?? sheetOtd,
          scored.cumulative.totalReceivedQty || sheetTotRcv,
          scored.cumulative.pendingQty, scored.cumulative.pendingQtyPct,
          scored.cumulative.qtyScorePct ?? sheetQty,
          rejQty, isHoldRow ? sheetTotRcv : 0, acceptableFinal,
          scored.cumulative.rejectedPpm, scored.cumulative.rejectionPct,
          scored.cumulative.qualityScorePct ?? sheetQual,
          scored.cumulative.overallScorePct ?? sheetOverall,
          qStatus, issue, String(r[38] ?? '').trim() || scored.cumulative.monthCode,
          sheetOtd, sheetQty, sheetQual, sheetOverall, sheetPendingRaw, diffFlag,
          JSON.stringify(r),
        ],
      );

      if (ins) {
        logbookInserted += 1;
        for (let ti = 0; ti < trips.length; ti++) {
          const tr = trips[ti]!;
          const sc = scored.tripScores[ti]!;
          await tx.query(
            `INSERT INTO qc_inward_logbook_trips (
               logbook_id, trip_no, invoice_no, received_date, received_qty,
               accepted_qty, rejected_qty, hold_qty, inspection_date, quality_status,
               issue_remarks, expected_delivery_date, delivery_delay_days, otd_score_pct,
               cum_received_qty, cum_accepted_qty, pending_after_trip_qty, pending_after_trip_pct,
               qty_score_pct, rejected_ppm, rejection_pct, quality_score_pct, overall_score_pct,
               month_code, source_origin
             ) VALUES (
               $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,'GOOGLE_SHEET'
             ) ON CONFLICT (logbook_id, trip_no) DO NOTHING`,
            [
              ins.id, tr.tripNo, invoiceNo, tr.receivedDate, tr.receivedQty,
              tr.acceptedQty, tr.rejectedQty, isHoldRow ? tr.receivedQty : 0,
              inspDate, qStatus, issue, sc.expectedDeliveryDate, sc.deliveryDelayDays,
              sc.otdScorePct, sc.cumReceivedQty, sc.cumAcceptedQty, sc.pendingAfterTripQty,
              sc.pendingAfterTripPct, sc.qtyScorePct, sc.rejectedPpm, sc.rejectionPct,
              sc.qualityScorePct, sc.overallScorePct, sc.monthCode,
            ],
          );
          logbookTripsInserted += 1;
        }
      }
    }

    // 2. Historical Inward Material FMS migration (rows 10..N -> index 9..end)
    for (let idx = 9; idx < fmsRows.length; idx++) {
      const r = fmsRows[idx] ?? [];
      const grnNo = String(r[4] ?? '').trim();
      const itemCode = String(r[9] ?? '').trim();
      if (!grnNo && !itemCode) continue;
      fmsRead += 1;
      const sourceRowNo = idx + 1;

      const tcAvail = String(r[20] ?? '').trim() || 'PENDING';
      const sampleTs = parseFlexibleTimestamp(r[21]);
      const step2Status = sampleTs ? 'COMPLETED' : 'PENDING';
      const tcSepTs = parseFlexibleTimestamp(r[22]);
      const tcVerifRaw = String(r[23] ?? '').trim().toUpperCase();
      const tcVerifStatus = tcVerifRaw === 'ACCEPTED' || tcVerifRaw === 'REJECTED' || tcVerifRaw === 'NOT APPLICABLE'
        ? tcVerifRaw.replace(/\s+/g, '_') : 'PENDING';
      const inspTs = parseFlexibleTimestamp(r[25]);
      const qStatusRaw = String(r[27] ?? '').trim().toUpperCase();
      const qcRes = qStatusRaw === 'ACCEPTED' ? 'ACCEPTED'
        : qStatusRaw === 'REJECTED' ? 'REJECTED'
        : qStatusRaw === 'NOT APPLICABLE' ? 'NOT_APPLICABLE' : 'PENDING';
      const abnDesc = String(r[28] ?? '').trim();
      const abnStatus = abnDesc ? 'RECORDED' : (qcRes !== 'PENDING' ? 'NOT_APPLICABLE' : 'PENDING');
      const devRaw = String(r[29] ?? '').trim().toUpperCase();
      const devStatus = devRaw.startsWith('ACCEP') || devRaw === 'APPROVED' ? 'APPROVED'
        : devRaw === 'REJECTED' ? 'REJECTED'
        : devRaw === 'SUBMITTED' ? 'SUBMITTED'
        : devRaw === 'NOT APPLICABLE' ? 'NOT_APPLICABLE' : 'PENDING';
      const erpRaw = String(r[32] ?? '').trim().toUpperCase();
      const erpFinal = erpRaw.startsWith('ACCEP') || erpRaw.includes('DEVIATION') ? 'ACCEPT'
        : erpRaw === 'REJECTED' ? 'REJECT'
        : erpRaw === 'HOLD' ? 'HOLD' : 'PENDING';
      const recQty = parseFlexNum(r[18]) ?? 0;
      const accQty = erpFinal === 'ACCEPT' ? recQty : 0;
      const rejQty = erpFinal === 'REJECT' ? recQty : 0;
      const hldQty = erpFinal === 'HOLD' ? recQty : 0;

      const vehRaw = String(r[34] ?? '').trim().toUpperCase();
      const vehStatus = erpFinal === 'REJECT'
        ? (vehRaw === 'ARRANGED' ? 'ARRANGED' : 'PENDING')
        : 'NOT_APPLICABLE';
      const invShareRaw = String(r[39] ?? '').trim().toUpperCase();
      const invStatus = erpFinal === 'REJECT'
        ? (invShareRaw === 'SHARED' ? 'SHARED' : 'PENDING')
        : 'NOT_APPLICABLE';
      const dispRetRaw = String(r[41] ?? '').trim();
      const retDispatchStatus = erpFinal === 'REJECT'
        ? (dispRetRaw || parseFlexibleTimestamp(r[40]) ? 'RETURNED' : 'PENDING')
        : 'NOT_APPLICABLE';
      const disposalDate = parseFlexibleDate(r[43]);
      const retDate = parseFlexibleDate(r[42]);
      const disposalStatus = disposalDate ? 'DISPOSED' : (retDate ? 'RETAINED' : (erpFinal === 'ACCEPT' ? 'PENDING' : 'NOT_APPLICABLE'));

      const wf = computeFmsWorkflowState({
        step2_status: step2Status,
        tc_verification_status: tcVerifStatus,
        qc_result: qcRes,
        abnormality_status: abnStatus,
        deviation_status: devStatus,
        erp_final_status: erpFinal,
        vehicle_status: vehStatus,
        invoice_shared_to_store_status: invStatus,
        return_dispatch_status: retDispatchStatus,
        disposal_status: disposalStatus,
      });

      const supName = String(r[6] ?? '').trim();
      const ins = await txQueryOne<{ id: number }>(
        tx,
        `INSERT INTO inward_material_fms (
           source_sno, source_row_no, source_origin, month_label, week_label, material_type,
           grn_no, grn_date, supplier_id, supplier_name, bill_no, bill_date,
           item_id, item_code, item_name, po_no, po_date, main_group,
           order_qty, uom_code, base_qty, rate, received_qty,
           tc_availability, sample_submitted_at, step2_status,
           tc_received_separately_at, tc_verification_status, tc_abnormality_desc,
           qc_inspected_at, inspection_report_url, qc_result,
           qc_accepted_qty, qc_rejected_qty, qc_hold_qty,
           abnormality_status, abnormality_desc,
           deviation_status, deviation_submitted_at, deviation_reject_reason,
           erp_final_status, erp_final_updated_at,
           vehicle_status, vehicle_no, vehicle_expected_arrival_at,
           return_invoice_no, return_invoice_at, invoice_shared_to_store_status,
           material_returned_at, return_dispatch_status,
           sample_retention_date, actual_disposal_date, disposal_status,
           current_step, pending_with_role, overall_status, raw_sheet_json
         ) VALUES (
           $1,$2,'GOOGLE_SHEET',$3,$4,$5,
           $6,$7,$8,$9,$10,$11,
           $12,$13,$14,$15,$16,$17,
           $18,$19,$20,$21,$22,
           $23,$24,$25,
           $26,$27,$28,
           $29,$30,$31,
           $32,$33,$34,
           $35,$36,
           $37,$38,$39,
           $40,$41,
           $42,$43,$44,
           $45,$46,$47,
           $48,$49,
           $50,$51,$52,
           $53,$54,$55,$56
         ) ON CONFLICT (source_row_no) WHERE source_origin = 'GOOGLE_SHEET' AND source_row_no IS NOT NULL DO NOTHING
         RETURNING id`,
        [
          String(r[1] ?? '').trim(), sourceRowNo,
          String(r[2] ?? '').trim(), String(r[3] ?? '').trim(),
          String(r[0] ?? r[19] ?? '').trim(),
          grnNo, parseFlexibleDate(r[5]), supByName.get(supName.toUpperCase()) ?? null, supName,
          String(r[7] ?? '').trim(), parseFlexibleDate(r[8]),
          itemByCode.get(itemCode.toUpperCase()) ?? null, itemCode, String(r[10] ?? '').trim(),
          String(r[11] ?? '').trim(), parseFlexibleDate(r[12]), String(r[13] ?? '').trim(),
          parseFlexNum(r[14]) ?? 0, String(r[15] ?? '').trim(), parseFlexNum(r[16]) ?? 0,
          parseFlexNum(r[17]) ?? 0, recQty,
          tcAvail, sampleTs, step2Status,
          tcSepTs, tcVerifStatus, String(r[24] ?? '').trim(),
          inspTs, String(r[26] ?? '').trim(), qcRes,
          accQty, rejQty, hldQty,
          abnStatus, abnDesc,
          devStatus, parseFlexibleTimestamp(r[30]), String(r[31] ?? '').trim(),
          erpFinal, parseFlexibleTimestamp(r[33]),
          vehStatus, String(r[35] ?? '').trim(), parseFlexibleTimestamp(r[36]),
          String(r[37] ?? '').trim(), parseFlexibleTimestamp(r[38]), invStatus,
          parseFlexibleTimestamp(r[40]), retDispatchStatus,
          retDate, disposalDate, disposalStatus,
          wf.currentStep, wf.pendingWithRole, wf.overallStatus, JSON.stringify(r),
        ],
      );
      if (ins) fmsInserted += 1;
    }
  });

  return { logbookRead, logbookInserted, logbookTripsInserted, fmsRead, fmsInserted };
}

/**
 * Runs idempotent historical Google Sheet import once on startup if either
 * `qc_inward_logbook` or `inward_material_fms` has zero migrated sheet rows yet.
 */
export async function ensureHistoricalQcImported(): Promise<{
  logbookRead: number; logbookInserted: number; logbookTripsInserted: number; fmsRead: number; fmsInserted: number;
} | null> {
  const [lb, fms] = await Promise.all([
    queryOne<{ n: number }>(`SELECT COUNT(*)::int AS n FROM qc_inward_logbook WHERE source_origin = 'GOOGLE_SHEET'`),
    queryOne<{ n: number }>(`SELECT COUNT(*)::int AS n FROM inward_material_fms WHERE source_origin = 'GOOGLE_SHEET'`),
  ]);
  if ((lb?.n ?? 0) > 0 && (fms?.n ?? 0) > 0) return null;
  const kf = googleKeyFile();
  if (!((kf && fs.existsSync(kf)) || (env.GOOGLE_API_KEY && env.GOOGLE_API_KEY.trim()))) return null;
  return importHistoricalQcSheets();
}
