/**
 * Item Master propagation to open documents (SRS §34 + 8-Dec directive).
 *
 * When an existing item is updated in Item Master (UI or Google Sync), its
 * identity and master descriptor fields (`item_code`, `item_description`,
 * `item_specification`, `uom_id`) must reflect consistently on all OPEN / DRAFT /
 * pending documents matched strictly by exact `item_id` — NEVER by description.
 *
 * Historical protection:
 * - Closed, completed, short-closed, cancelled or fully received indents, POs,
 *   requisitions and POSTED/CANCELLED GRNs remain untouched.
 * - Rates, quantities, discounts, GST, stock ledger balances and financial
 *   totals are NEVER modified here.
 */
import { txQuery, txQueryOne, type Queryable } from '../db/index.js';

export interface ItemPropagationInput {
  itemCode: string;
  itemDescription: string;
  itemSpecification?: string | null;
  itemName?: string | null;
  uomId?: number | null;
  mainGroupId?: number | null;
}

export interface ItemPropagationCounts {
  indentLines: number;
  poLines: number;
  draftGrnLines: number;
  requisitionLines: number;
  qcInspections: number;
}

/**
 * Propagate Item Master identity/descriptor/UOM edits to all open lines linked
 * by exact `item_id`, without touching closed/completed documents or financials.
 */
export async function propagateItemToOpenDocuments(
  tx: Queryable,
  itemId: number,
  input: ItemPropagationInput,
): Promise<ItemPropagationCounts> {
  const uomRow = input.uomId != null
    ? await txQueryOne<{ code: string }>(tx, 'SELECT code FROM lookups WHERE id = $1', [input.uomId])
    : null;
  const uomCode = uomRow?.code ?? null;

  const mgRow = input.mainGroupId != null
    ? await txQueryOne<{ name: string }>(tx, 'SELECT name FROM lookups WHERE id = $1', [input.mainGroupId])
    : null;
  const mainGroupName = mgRow?.name ?? null;

  const qcName = (input.itemName ?? '').trim() || input.itemDescription;
  const spec = input.itemSpecification ?? null;

  // 1. Open Indent Lines (draft, pending approval, or approved with qty still to order)
  const indentRows = await txQuery<{ id: number }>(
    tx,
    `UPDATE purchase_indent_lines l
        SET item_code = $2,
            item_description = $3,
            item_specification = COALESCE($4, l.item_specification),
            uom_id = COALESCE($5, l.uom_id),
            updated_at = now()
       FROM purchase_indent_headers h
      WHERE l.indent_id = h.id
        AND l.item_id = $1
        AND l.is_closed = FALSE
        AND (l.approval_status IS NULL OR l.approval_status <> 'REJECTED')
        AND h.status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED')
        AND (
          h.status IN ('DRAFT', 'PENDING_APPROVAL')
          OR EXISTS (
            SELECT 1 FROM v_indent_line_balance v
             WHERE v.indent_line_id = l.id AND v.open_pending_qty > 0
          )
        )
        AND (
          l.item_code IS DISTINCT FROM $2
          OR l.item_description IS DISTINCT FROM $3
          OR ($4::text IS NOT NULL AND l.item_specification IS DISTINCT FROM $4::text)
          OR ($5::bigint IS NOT NULL AND l.uom_id IS DISTINCT FROM $5::bigint)
        )
      RETURNING l.id`,
    [itemId, input.itemCode, input.itemDescription, spec, input.uomId ?? null],
  );

  // 2. Open PO Lines (draft, open or partially received lines still awaiting receipt; rates/tax/qty untouched)
  const poRows = await txQuery<{ id: number }>(
    tx,
    `UPDATE purchase_order_lines pol
        SET item_code = $2,
            item_description = $3,
            item_specification = COALESCE($4, pol.item_specification),
            uom_id = COALESCE($5, pol.uom_id),
            updated_at = now()
       FROM purchase_order_headers poh
      WHERE pol.po_id = poh.id
        AND pol.item_id = $1
        AND pol.is_closed = FALSE
        AND poh.status IN ('DRAFT', 'OPEN', 'PARTIALLY_RECEIVED')
        AND (
          poh.status = 'DRAFT'
          OR (
            pol.po_qty - COALESCE((
              SELECT SUM(COALESCE(gl.accepted_qty, GREATEST(gl.grn_qty - COALESCE(gl.rejected_qty, 0), 0)))
                FROM grn_lines gl
                JOIN grn_headers gh ON gh.id = gl.grn_id
               WHERE gl.po_line_id = pol.id
                 AND gh.status = 'POSTED'
                 AND gl.voided_at IS NULL
            ), 0)
          ) > 0
        )
        AND (
          pol.item_code IS DISTINCT FROM $2
          OR pol.item_description IS DISTINCT FROM $3
          OR ($4::text IS NOT NULL AND pol.item_specification IS DISTINCT FROM $4::text)
          OR ($5::bigint IS NOT NULL AND pol.uom_id IS DISTINCT FROM $5::bigint)
        )
      RETURNING pol.id`,
    [itemId, input.itemCode, input.itemDescription, spec, input.uomId ?? null],
  );

  // 3. Draft GRN Lines only (posted/cancelled GRNs and stock ledger movements remain immutable snapshots)
  const draftGrnRows = await txQuery<{ id: number }>(
    tx,
    `UPDATE grn_lines gl
        SET item_code = $2,
            item_description = $3,
            uom_id = COALESCE($4, gl.uom_id),
            updated_at = now()
       FROM grn_headers gh
      WHERE gl.grn_id = gh.id
        AND gl.item_id = $1
        AND gh.status = 'DRAFT'
        AND gl.voided_at IS NULL
        AND (
          gl.item_code IS DISTINCT FROM $2
          OR gl.item_description IS DISTINCT FROM $3
          OR ($4::bigint IS NOT NULL AND gl.uom_id IS DISTINCT FROM $4::bigint)
        )
      RETURNING gl.id`,
    [itemId, input.itemCode, input.itemDescription, input.uomId ?? null],
  );

  // 4. Open Requisition Lines (not short-closed, header open and still awaiting issue)
  const reqRows = await txQuery<{ id: number }>(
    tx,
    `UPDATE requisition_lines rl
        SET item_code = $2,
            item_description = $3,
            main_group_name = COALESCE($4, rl.main_group_name),
            uom_id = COALESCE($5, rl.uom_id),
            updated_at = now()
       FROM requisition_headers rh
      WHERE rl.requisition_id = rh.id
        AND rl.item_id = $1
        AND rl.short_closed_at IS NULL
        AND rh.status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'PARTIALLY_ISSUED')
        AND (
          rh.status IN ('DRAFT', 'PENDING_APPROVAL')
          OR EXISTS (
            SELECT 1 FROM v_requisition_line_balance vb
             WHERE vb.requisition_line_id = rl.id AND vb.pending_qty > 0
          )
        )
        AND (
          rl.item_code IS DISTINCT FROM $2
          OR rl.item_description IS DISTINCT FROM $3
          OR ($4::text IS NOT NULL AND rl.main_group_name IS DISTINCT FROM $4::text)
          OR ($5::bigint IS NOT NULL AND rl.uom_id IS DISTINCT FROM $5::bigint)
        )
      RETURNING rl.id`,
    [itemId, input.itemCode, input.itemDescription, mainGroupName, input.uomId ?? null],
  );

  // 5. Open QC Inspections
  const qcRows = await txQuery<{ id: number }>(
    tx,
    `UPDATE qc_inspections qi
        SET item_code = $2,
            item_name = $3,
            uom_id = COALESCE($4, qi.uom_id),
            uom_code = COALESCE($5, qi.uom_code),
            updated_at = now()
      WHERE qi.item_id = $1
        AND qi.status IN ('PENDING_QC', 'QC_IN_PROGRESS', 'ON_HOLD')
        AND (
          qi.item_code IS DISTINCT FROM $2
          OR qi.item_name IS DISTINCT FROM $3
          OR ($4::bigint IS NOT NULL AND qi.uom_id IS DISTINCT FROM $4::bigint)
          OR ($5::text IS NOT NULL AND qi.uom_code IS DISTINCT FROM $5::text)
        )
      RETURNING qi.id`,
    [itemId, input.itemCode, qcName, input.uomId ?? null, uomCode],
  );

  return {
    indentLines: indentRows.length,
    poLines: poRows.length,
    draftGrnLines: draftGrnRows.length,
    requisitionLines: reqRows.length,
    qcInspections: qcRows.length,
  };
}
