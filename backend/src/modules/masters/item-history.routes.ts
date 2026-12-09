/**
 * Item history by context (Release 1, WP-UI1; maps/shared-ui.md section 1).
 *
 * `GET /items/:id/history?context=indent|po|grn|requisition|direct_issue&limit=10`
 *
 * The screen that opens the history decides what it is for, and the SERVER picks the
 * sections, so a context never even queries what it must not show:
 *   indent        -> the indent lines only ("indent me sirf indent");
 *   po            -> everything: indent, PO, GRN, QC, requisition, issue, stock lots, movement;
 *   grn           -> PO (open lines first), previous receipts, QC, receipt lots (MLN);
 *   requisition   -> requisitions (requested / approved / issued / pending), issues;
 *   direct_issue  -> stock lots the store can issue from (the MLN FIFO list), issues.
 *
 * Every section keeps its own permission gate. The PO section and every purchase rate go
 * only to po.view / dashboard.analyze holders (the rule `GET /items/:id` applies), and a
 * section the user may not see is left out, never sent as zeros. `GET /items/:id` is not
 * changed: the Item Master detail drawer keeps its contract.
 *
 * GRN receipts are read with LEFT JOINs to the PO tables: 84 % of the GRN lines (the
 * store-sheet receipts) carry no PO line, and the old INNER JOIN dropped them all. Their
 * supplier comes from the GRN header and their PO number shows as empty.
 */
import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne, getDatabase } from '../../db/index.js';
import { asyncHandler, sendOk, validateQuery, parsedQuery, idParam } from '../../core/http.js';
import { NotFoundError } from '../../core/errors.js';
import { requirePermission } from '../../auth/middleware.js';
import { getEligibleMlnsForItem } from '../../domain/stock.js';
import { toQty } from '../../domain/money.js';

const router = Router();

export const HISTORY_CONTEXTS = ['indent', 'po', 'grn', 'requisition', 'direct_issue'] as const;
export type HistoryContext = (typeof HISTORY_CONTEXTS)[number];

export type HistorySectionKey =
  | 'indent' | 'po' | 'grn' | 'qc' | 'requisition' | 'issue' | 'stock' | 'movement' | 'receipt';

/** The sections each context shows, in the order they are shown. Gates may drop some. */
export const CONTEXT_SECTIONS: Record<HistoryContext, HistorySectionKey[]> = {
  indent: ['indent'],
  po: ['indent', 'po', 'grn', 'qc', 'requisition', 'issue', 'stock', 'movement'],
  grn: ['po', 'grn', 'qc', 'receipt'],
  requisition: ['requisition', 'issue'],
  direct_issue: ['stock', 'issue'],
};

const SECTION_TITLES: Record<HistorySectionKey, string> = {
  indent: 'Indent history',
  po: 'Purchase order history',
  grn: 'GRN receipts',
  qc: 'Quality check',
  requisition: 'Requisition history',
  issue: 'Issue history (requisition and direct issues)',
  stock: 'Stock lots (MLN) available to issue',
  movement: 'Stock movement',
  receipt: 'Receipt lots (MLN)',
};

/** Ledger entries the Google sheets wrote to bring the ERP's stock in line, not real movements. */
const ALIGNMENT_TYPES = ['SHEET_SYNC', 'STOCK_ALIGNMENT'];

const historyQuerySchema = z.object({
  context: z.enum(HISTORY_CONTEXTS, {
    errorMap: () => ({ message: `context must be one of: ${HISTORY_CONTEXTS.join(', ')}.` }),
  }),
  // "All" on the screen is 500: an unbounded list would let one very active item load
  // thousands of rows into a drawer. Each section's total says how many there are.
  limit: z.coerce.number().int().min(1).max(500).default(10),
  hideAlignment: z.enum(['true', 'false']).default('true'),
});

interface Section {
  key: HistorySectionKey;
  title: string;
  /** Every matching record, not only the rows sent. */
  total: number;
  rows: Record<string, unknown>[];
  /** Plain-language note the screen shows under the title. */
  note?: string;
}

interface SummaryItem {
  key: string;
  label: string;
  value: string | null;
  unit: 'qty' | 'money' | 'date' | 'count';
}

type Row = Record<string, unknown>;

/** Splits the window-function total off the rows. */
function withTotal(rows: Row[]): { rows: Row[]; total: number } {
  const total = rows.length ? Number(rows[0]!.total_count ?? 0) : 0;
  return { rows: rows.map(({ total_count: _t, ...r }) => r), total };
}

interface Gates {
  purchase: boolean;
  requisition: boolean;
  directIssue: boolean;
}

function gatesFor(permissions: Set<string>): Gates {
  return {
    // The rule of GET /items/:id (item.routes.ts seesPurchaseValues).
    purchase: permissions.has('po.view') || permissions.has('dashboard.analyze'),
    requisition: permissions.has('requisition.view'),
    directIssue: permissions.has('direct_issue.view') || permissions.has('inventory.view'),
  };
}

/** May this user see this section at all? */
function allowed(key: HistorySectionKey, g: Gates): boolean {
  switch (key) {
    case 'po': return g.purchase;
    case 'requisition': return g.requisition;
    case 'issue': return g.requisition || g.directIssue;
    default: return true;
  }
}

async function indentSection(itemId: number, limit: number): Promise<Omit<Section, 'key' | 'title'>> {
  // No estimated rate: the indent view is quantities and status only.
  return withTotal(await query(
    `SELECT v.indent_line_id, v.indent_id, v.indent_no, v.indent_date, it.name AS indent_type_name,
            v.indent_qty, v.ordered_qty, v.pending_qty, v.line_status, v.indent_status,
            COUNT(*) OVER ()::int AS total_count
       FROM v_indent_line_balance v
       LEFT JOIN lookups it ON it.id = v.indent_type_id
      WHERE v.item_id = $1
      ORDER BY v.indent_date DESC, v.indent_line_id DESC
      LIMIT $2`,
    [itemId, limit],
  ));
}

async function poSection(itemId: number, limit: number, openFirst: boolean): Promise<Omit<Section, 'key' | 'title'>> {
  // One row per PO LINE (an order can hold the item on several lines), keyed on po_line_id.
  return withTotal(await query(
    `SELECT b.po_line_id, b.po_id, b.po_no, b.po_date, b.po_status, b.supplier_id, s.supplier_name,
            b.po_qty, b.final_rate, b.received_qty, b.open_pending_qty, b.line_status,
            COUNT(*) OVER ()::int AS total_count
       FROM v_po_line_balance b
       JOIN suppliers s ON s.id = b.supplier_id
      WHERE b.item_id = $1 AND b.po_status <> 'CANCELLED'
      ORDER BY ${openFirst ? '(b.open_pending_qty > 0) DESC,' : ''} b.po_date DESC, b.po_line_id DESC
      LIMIT $2`,
    [itemId, limit],
  ));
}

async function grnSection(itemId: number, limit: number): Promise<Omit<Section, 'key' | 'title'>> {
  return withTotal(await query(
    `SELECT gl.id AS grn_line_id, gh.id AS grn_id, gh.grn_no, gh.grn_date, gh.status AS grn_status,
            gl.grn_qty, gl.invoice_qty, gl.accepted_qty, gl.rejected_qty, gl.batch_no, gl.receipt_location,
            gl.po_line_id, pol.po_id, poh.po_no, gh.supplier_id, s.supplier_name, m.mln_no,
            COUNT(*) OVER ()::int AS total_count
       FROM grn_lines gl
       JOIN grn_headers gh ON gh.id = gl.grn_id
       LEFT JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
       LEFT JOIN purchase_order_headers poh ON poh.id = pol.po_id
       LEFT JOIN suppliers s ON s.id = gh.supplier_id
       LEFT JOIN grn_line_mlns m ON m.grn_line_id = gl.id
      WHERE gl.item_id = $1 AND gh.status <> 'CANCELLED'
        AND gl.voided_at IS NULL -- a line removed from its GRN (migration 147) is not a receipt
      ORDER BY gh.grn_date DESC, gl.id DESC
      LIMIT $2`,
    [itemId, limit],
  ));
}

async function qcSection(itemId: number, limit: number): Promise<Omit<Section, 'key' | 'title'>> {
  // A receipt counts here when it went through, or is waiting for, quality check, or
  // when it records a rejection. Most store receipts never did: an empty section is honest.
  return withTotal(await query(
    `SELECT gl.id AS grn_line_id, gh.id AS grn_id, gh.grn_no, gh.grn_date, gh.qc_status AS grn_qc_status,
            gl.qc_required, gl.grn_qty, gl.accepted_qty, gl.rejected_qty,
            q.id AS inspection_id, q.status AS inspection_status, q.inspection_date, q.inspector_name,
            q.accepted_qty AS inspected_accepted_qty, q.rejected_qty AS inspected_rejected_qty, q.rejection_reason,
            COUNT(*) OVER ()::int AS total_count
       FROM grn_lines gl
       JOIN grn_headers gh ON gh.id = gl.grn_id
       LEFT JOIN LATERAL (
         SELECT qi.* FROM qc_inspections qi
          WHERE qi.grn_line_id = gl.id
          ORDER BY qi.id DESC LIMIT 1
       ) q ON TRUE
      WHERE gl.item_id = $1 AND gh.status <> 'CANCELLED'
        AND gl.voided_at IS NULL -- a line removed from its GRN (migration 147) is not a receipt
        AND (gl.qc_required IS TRUE OR gh.qc_status <> 'NOT_APPLICABLE'
             OR COALESCE(gl.rejected_qty, 0) > 0 OR q.id IS NOT NULL)
      ORDER BY gh.grn_date DESC, gl.id DESC
      LIMIT $2`,
    [itemId, limit],
  ));
}

async function requisitionSection(itemId: number, limit: number): Promise<Omit<Section, 'key' | 'title'>> {
  return withTotal(await query(
    `SELECT v.requisition_line_id, v.requisition_id, v.requisition_no, v.requisition_date,
            v.requested_qty, v.approved_qty, v.issued_qty, v.pending_qty, v.line_status,
            rh.employee_name, rh.department_name, hb.hod_status, hb.store_status,
            COUNT(*) OVER ()::int AS total_count
       FROM v_requisition_line_balance v
       JOIN requisition_headers rh ON rh.id = v.requisition_id
       JOIN v_requisition_header_balance hb ON hb.requisition_id = rh.id
      WHERE v.item_id = $1 AND v.requisition_status <> 'CANCELLED'
      ORDER BY v.requisition_date DESC, v.requisition_line_id DESC
      LIMIT $2`,
    [itemId, limit],
  ));
}

async function issueSection(itemId: number, limit: number, g: Gates): Promise<Omit<Section, 'key' | 'title'>> {
  // Requisition issues and direct issues in one list. A reversed slip / cancelled direct
  // issue gave nothing out and is left out (the ledger keeps both of its entries).
  const parts: string[] = [];
  if (g.requisition) {
    parts.push(
      `SELECT 'R-' || ril.id AS row_key, 'REQUISITION' AS issue_kind, ril.id AS line_id, ri.id AS document_id,
              ri.issue_slip_no AS issue_no, ri.issue_date, rh.requisition_no AS reference_no,
              ril.issue_qty, su.employee_name AS issued_by_name, rh.employee_name AS recipient_name
         FROM requisition_issue_lines ril
         JOIN requisition_issues ri ON ri.id = ril.requisition_issue_id
         JOIN requisition_headers rh ON rh.id = ri.requisition_id
         LEFT JOIN users su ON su.id = ri.store_user_id
        WHERE ril.item_id = $1 AND ri.status = 'POSTED'`,
    );
  }
  if (g.directIssue) {
    parts.push(
      `SELECT 'D-' || dil.id AS row_key, 'DIRECT' AS issue_kind, dil.id AS line_id, dh.id AS document_id,
              dh.issue_no, dh.issue_date, NULL::text AS reference_no,
              dil.issue_qty, cu.employee_name AS issued_by_name, dh.recipient_name
         FROM direct_issue_lines dil
         JOIN direct_issue_headers dh ON dh.id = dil.direct_issue_id
         LEFT JOIN users cu ON cu.id = dh.created_by
        WHERE dil.item_id = $1 AND dh.status = 'ISSUED'`,
    );
  }
  if (!parts.length) return { rows: [], total: 0 };
  return withTotal(await query(
    `SELECT x.*, COUNT(*) OVER ()::int AS total_count
       FROM (${parts.join(' UNION ALL ')}) x
      ORDER BY x.issue_date DESC, x.issue_kind, x.line_id DESC
      LIMIT $2`,
    [itemId, limit],
  ));
}

/**
 * Exactly the lots the store may issue from, in FIFO order (the list GET /items/:id/mlns
 * and the issue screens use), so the history never disagrees with the issue screen.
 */
async function stockSection(itemId: number, limit: number): Promise<Omit<Section, 'key' | 'title'> & { all: Row[] }> {
  const db = await getDatabase();
  const all = (await getEligibleMlnsForItem(db, itemId)) as unknown as Row[];
  return { rows: all.slice(0, limit), total: all.length, all };
}

async function movementSection(
  itemId: number, limit: number, hideAlignment: boolean,
): Promise<Omit<Section, 'key' | 'title'>> {
  // stock_ledger is the item's one movement record: inventory-screen movements are
  // written there too (INVENTORY_*), so inventory_transactions is not added on top.
  const filter = hideAlignment ? `AND l.txn_type <> ALL($3::text[])` : '';
  const params: unknown[] = hideAlignment ? [itemId, limit, ALIGNMENT_TYPES] : [itemId, limit];
  const out = withTotal(await query(
    `SELECT l.id AS ledger_id, l.txn_date, l.txn_type, l.reference_type, l.reference_no, l.mln_no,
            l.inward_qty, l.outward_qty, l.balance_qty, u.employee_name AS created_by_name,
            COUNT(*) OVER ()::int AS total_count
       FROM stock_ledger l
       LEFT JOIN users u ON u.id = l.created_by
      WHERE l.item_id = $1 ${filter}
      ORDER BY l.txn_date DESC, l.id DESC
      LIMIT $2`,
    params,
  ));
  let note: string | undefined;
  if (hideAlignment) {
    const [hidden] = await query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM stock_ledger WHERE item_id = $1 AND txn_type = ANY($2::text[])`,
      [itemId, ALIGNMENT_TYPES],
    );
    const n = Number(hidden?.n ?? 0);
    if (n > 0) {
      note = `${n} entr${n === 1 ? 'y' : 'ies'} written by the Google sheet stock alignment ${n === 1 ? 'is' : 'are'} hidden.`;
    }
  }
  return { ...out, ...(note ? { note } : {}) };
}

async function receiptSection(itemId: number, limit: number): Promise<Omit<Section, 'key' | 'title'>> {
  return withTotal(await query(
    `SELECT m.id AS mln_id, m.mln_no, m.grn_line_id, m.grn_id, gh.grn_no, gh.grn_date, gh.status AS grn_status,
            m.qty, m.batch_no, m.location, m.issued_at, m.print_count, gl.invoice_qty,
            COUNT(*) OVER ()::int AS total_count
       FROM grn_line_mlns m
       JOIN grn_headers gh ON gh.id = m.grn_id
       -- the lot of a line removed from its GRN (migration 147) holds nothing and is not a receipt
       JOIN grn_lines gl ON gl.id = m.grn_line_id AND gl.voided_at IS NULL
      WHERE m.item_id = $1 AND gh.status <> 'CANCELLED'
      ORDER BY gh.grn_date DESC, m.id DESC
      LIMIT $2`,
    [itemId, limit],
  ));
}

async function buildSummary(
  context: HistoryContext, itemId: number, liveStock: string, g: Gates, stockRows: Row[] | null,
): Promise<SummaryItem[]> {
  const live: SummaryItem = { key: 'live_stock', label: 'Live stock', value: toQty(liveStock), unit: 'qty' };
  if (context === 'indent') {
    const [t] = await query(
      `SELECT COALESCE(SUM(indent_qty), 0) AS indented, COALESCE(SUM(ordered_qty), 0) AS ordered,
              COALESCE(SUM(pending_qty) FILTER (WHERE is_eligible_for_po), 0) AS pending
         FROM v_indent_line_balance
        WHERE item_id = $1 AND indent_status NOT IN ('CANCELLED', 'REJECTED')`,
      [itemId],
    );
    return [
      { key: 'indented_qty', label: 'Total indented', value: toQty(String(t?.indented ?? 0)), unit: 'qty' },
      { key: 'ordered_qty', label: 'Ordered', value: toQty(String(t?.ordered ?? 0)), unit: 'qty' },
      { key: 'pending_indent_qty', label: 'Pending to order', value: toQty(String(t?.pending ?? 0)), unit: 'qty' },
    ];
  }
  if (context === 'po' || context === 'grn') {
    // Quantities only; purchase rates stay behind the purchase gate.
    const [t] = await query(
      `SELECT COALESCE((SELECT SUM(po_qty) FROM v_po_line_balance WHERE item_id = $1 AND po_status <> 'CANCELLED'), 0) AS po_qty,
              COALESCE((SELECT SUM(open_pending_qty) FROM v_po_line_balance WHERE item_id = $1), 0) AS pending,
              COALESCE((SELECT SUM(gl.grn_qty) FROM grn_lines gl JOIN grn_headers gh ON gh.id = gl.grn_id
                         WHERE gl.item_id = $1 AND gh.status = 'POSTED'), 0) AS grn_qty,
              (SELECT MAX(gh.grn_date)::text FROM grn_lines gl JOIN grn_headers gh ON gh.id = gl.grn_id
                WHERE gl.item_id = $1 AND gh.status = 'POSTED'
                  AND gl.voided_at IS NULL) AS last_receipt, -- a removed line (migration 147) is not a receipt
              (SELECT final_rate FROM v_po_line_balance WHERE item_id = $1 AND po_status <> 'CANCELLED'
                ORDER BY po_date DESC, po_line_id DESC LIMIT 1) AS last_rate`,
      [itemId],
    );
    const pending: SummaryItem = { key: 'pending_grn_qty', label: 'Pending GRN qty', value: toQty(String(t?.pending ?? 0)), unit: 'qty' };
    if (context === 'po') {
      return [
        live,
        { key: 'po_qty', label: 'Total PO qty', value: toQty(String(t?.po_qty ?? 0)), unit: 'qty' },
        { key: 'grn_qty', label: 'Total GRN qty', value: toQty(String(t?.grn_qty ?? 0)), unit: 'qty' },
        pending,
      ];
    }
    const out: SummaryItem[] = [
      pending,
      { key: 'last_receipt_date', label: 'Last receipt', value: (t?.last_receipt as string | null) ?? null, unit: 'date' },
    ];
    if (g.purchase) {
      out.push({ key: 'last_rate', label: 'Last PO rate', value: t?.last_rate == null ? null : String(t.last_rate), unit: 'money' });
    }
    return out;
  }
  if (context === 'requisition') {
    const out: SummaryItem[] = [live];
    if (g.requisition) {
      const [t] = await query(
        `SELECT COALESCE(SUM(requested_qty) FILTER (WHERE requisition_status IN ('DRAFT', 'PENDING_APPROVAL')), 0) AS awaiting,
                COALESCE(SUM(pending_qty), 0) AS approved_not_issued
           FROM v_requisition_line_balance
          WHERE item_id = $1 AND requisition_status <> 'CANCELLED'`,
        [itemId],
      );
      out.push(
        { key: 'open_requested_qty', label: 'Requested, awaiting approval', value: toQty(String(t?.awaiting ?? 0)), unit: 'qty' },
        { key: 'approved_not_issued_qty', label: 'Approved, not issued', value: toQty(String(t?.approved_not_issued ?? 0)), unit: 'qty' },
      );
    }
    return out;
  }
  // direct_issue
  const available = (stockRows ?? []).reduce((acc, r) => acc + Number(r.availableQty ?? 0), 0);
  return [
    live,
    { key: 'mln_available_qty', label: 'Available in MLN lots', value: toQty(String(available)), unit: 'qty' },
  ];
}

router.get(
  '/:id/history',
  requirePermission('item.view'),
  validateQuery(historyQuerySchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const q = parsedQuery<z.infer<typeof historyQuerySchema>>(res);
    const item = await queryOne<Record<string, unknown>>(
      `SELECT i.id, i.item_code, i.item_description, i.item_specification, u.code AS uom_code,
              mg.name AS main_group_name, i.inventory_category, i.live_stock_qty
         FROM items i
         LEFT JOIN lookups u  ON u.id  = i.uom_id
         LEFT JOIN lookups mg ON mg.id = i.main_group_id
        WHERE i.id = $1 AND i.deleted_at IS NULL`,
      [id],
    );
    if (!item) throw NotFoundError('Item');
    const g = gatesFor(req.user!.permissions);
    const hideAlignment = q.hideAlignment === 'true';

    const sections: Section[] = [];
    let stockRows: Row[] | null = null;
    for (const key of CONTEXT_SECTIONS[q.context]) {
      if (!allowed(key, g)) continue;
      let body: Omit<Section, 'key' | 'title'>;
      switch (key) {
        case 'indent': body = await indentSection(id, q.limit); break;
        case 'po': body = await poSection(id, q.limit, q.context === 'grn'); break;
        case 'grn': body = await grnSection(id, q.limit); break;
        case 'qc': body = await qcSection(id, q.limit); break;
        case 'requisition': body = await requisitionSection(id, q.limit); break;
        case 'issue': body = await issueSection(id, q.limit, g); break;
        case 'stock': {
          // The summary's MLN total counts every lot, not only the rows sent.
          const { all, ...rest } = await stockSection(id, q.limit);
          stockRows = all;
          body = rest;
          break;
        }
        case 'movement': body = await movementSection(id, q.limit, hideAlignment); break;
        case 'receipt': body = await receiptSection(id, q.limit); break;
      }
      sections.push({ key, title: SECTION_TITLES[key], ...body });
    }

    const summary = await buildSummary(q.context, id, String(item.live_stock_qty ?? '0'), g, stockRows);
    sendOk(res, {
      item: {
        id: Number(item.id),
        item_code: item.item_code,
        item_description: item.item_description,
        item_specification: item.item_specification,
        uom_code: item.uom_code,
        main_group_name: item.main_group_name,
        inventory_category: item.inventory_category,
        live_stock_qty: toQty(String(item.live_stock_qty ?? '0')),
      },
      context: q.context,
      limit: q.limit,
      hideAlignment,
      summary,
      sections,
    });
  }),
);

export default router;
