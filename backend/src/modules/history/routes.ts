/**
 * Document History (migration 069): the append-only record of what happened to every
 * indent, PO, GRN, requisition, issue slip, direct issue and Job Work entry, at document
 * and line level, written by the database's own triggers.
 *
 * Read-only by construction: this router has no write route, and the table refuses
 * UPDATE, DELETE, TRUNCATE and any INSERT that does not come from a history trigger.
 *
 * Access follows the documents: a user sees the history of the modules whose documents
 * they may view (indent.view -> INDENT, requisition.view -> REQUISITION and its issue
 * slips, ...); audit.view sees every module. Exporting needs the module's export right
 * (or audit.export) for every module the export covers.
 *
 * Bounded: every list is paged, a list without a document, item or date filter covers the
 * last 30 days (the screen says so), the count stops at COUNT_CAP and an Excel copy at
 * XLSX_CAP rows.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import { query, queryOne, SqlBuilder } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendPage, validateQuery, parsedQuery, listQuerySchema, offsetOf, csvArray,
} from '../../core/http.js';
import { AuthorizationError } from '../../core/errors.js';

const router = Router();

/** Module -> the view right that opens it, and the export right that exports it. */
export const HISTORY_MODULES: Record<string, { label: string; view: string[]; export: string[] }> = {
  INDENT: { label: 'Purchase Indent', view: ['indent.view'], export: ['indent.export'] },
  PO: { label: 'Purchase Order', view: ['po.view'], export: ['po.export'] },
  GRN: { label: 'GRN', view: ['grn.view'], export: ['grn.export'] },
  REQUISITION: { label: 'Requisition', view: ['requisition.view'], export: ['requisition.export'] },
  REQUISITION_ISSUE: { label: 'Requisition Issue', view: ['requisition.view', 'inventory.view'], export: ['requisition.export', 'inventory.export'] },
  DIRECT_ISSUE: { label: 'Direct Issue', view: ['direct_issue.view', 'inventory.view'], export: ['direct_issue.export', 'inventory.export'] },
  JOB_WORK: { label: 'Job Work', view: ['job_work.view'], export: ['job_work.export'] },
};

export const HISTORY_ACTIONS = [
  'CREATE', 'EDIT', 'SUBMIT', 'APPROVE', 'REJECT', 'RETURN', 'CLOSE', 'SHORT_CLOSE', 'REOPEN', 'CANCEL',
  'REVERSE', 'ISSUE', 'RECEIVE', 'POST', 'COMPLETE', 'QC_DECISION', 'DELETE', 'STATUS_CHANGE',
] as const;
export const HISTORY_SOURCES = ['ERP', 'GOOGLE_SHEET', 'GOOGLE_DB', 'AUTOMATED', 'SYSTEM'] as const;

/** A list without a document, item or date filter covers this many days. */
export const DEFAULT_WINDOW_DAYS = 30;
/** The count stops here ("100,000+"), so a count never scans more than this many index entries. */
export const COUNT_CAP = 100_000;
/** One Excel copy holds at most this many rows (the workbook is built in the API process). */
export const XLSX_CAP = 25_000;

const dateRe = /^\d{4}-\d{2}-\d{2}$/;

export const historyQuerySchema = listQuerySchema.extend({
  module: csvArray,
  action: csvArray,
  source: csvArray,
  level: z.enum(['DOCUMENT', 'LINE']).optional(),
  documentNo: z.string().trim().max(80).optional(),
  itemCode: z.string().trim().max(80).optional(),
  employee: z.string().trim().max(120).optional(),
  requester: z.string().trim().max(120).optional(),
  status: z.string().trim().max(60).optional(),
  dateFrom: z.string().regex(dateRe).optional(),
  dateTo: z.string().regex(dateRe).optional(),
  /** Only rows of one document row (the document's own History panel). */
  table: z.string().trim().max(60).optional(),
  rowId: z.coerce.number().int().positive().optional(),
});
export type HistoryQuery = z.infer<typeof historyQuerySchema>;

function canAny(req: Request, codes: string[]): boolean {
  const u = req.user;
  if (!u) return false;
  if (u.isSuperAdmin) return true;
  return codes.some((c) => u.permissions.has(c));
}

/** The modules `req.user` may see (or export). */
export function visibleModules(req: Request, mode: 'view' | 'export'): string[] {
  const all = canAny(req, [mode === 'view' ? 'audit.view' : 'audit.export']);
  return Object.entries(HISTORY_MODULES)
    .filter(([, m]) => all || canAny(req, mode === 'view' ? m.view : m.export))
    .map(([k]) => k);
}

/** The WHERE clause; `window` says whether the default 30-day window applied. */
export function historyFilter(q: HistoryQuery, modules: string[], today = new Date()): { b: SqlBuilder; windowFrom: string | null } {
  const b = new SqlBuilder();
  const wanted = q.module?.length ? q.module.filter((m) => modules.includes(m)) : modules;
  // Nothing visible: an impossible condition, not an unfiltered list.
  b.addIn('h.module', wanted.length ? wanted : ['__none__']);
  b.addIn('h.action', q.action);
  b.addIn('h.source', q.source);
  b.add('h.level = ?', q.level);
  // Exact or prefix matches on the stored number, as typed and in capitals: both are answered by the
  // text_pattern_ops indexes (migration 069), never by reading the whole history.
  // A typed % or _ is matched as itself (backslash is LIKE's escape character).
  const escapeLike = (v: string) => v.replace(/[\\%_]/g, (c) => `\\${c}`);
  const prefixes = (v: string) => [...new Set([v, v.toUpperCase()])].map((x) => `${escapeLike(x)}%`);
  if (q.documentNo) {
    const ors = prefixes(q.documentNo).flatMap((x) => {
      const p = b.push(x);
      return [`h.document_no LIKE ${p}`, `h.related_document_no LIKE ${p}`];
    });
    b.addRaw(`(${ors.join(' OR ')})`);
  }
  if (q.itemCode) {
    const ors = prefixes(q.itemCode).map((x) => `h.item_code LIKE ${b.push(x)}`);
    b.addRaw(`(${ors.join(' OR ')})`);
  }
  if (q.employee) {
    const p = b.push(`%${q.employee.toLowerCase()}%`);
    const asId = /^\d+$/.test(q.employee) ? b.push(Number(q.employee)) : null;
    b.addRaw(`(lower(h.actor_name) LIKE ${p}${asId ? ` OR h.actor_user_id = ${asId}` : ''})`);
  }
  if (q.requester) b.add('lower(h.requested_by) LIKE ?', `%${q.requester.toLowerCase()}%`);
  if (q.status) {
    const p = b.push(q.status.toUpperCase());
    b.addRaw(`(upper(h.new_status) = ${p} OR upper(h.previous_status) = ${p})`);
  }
  b.add('h.table_name = ?', q.table);
  b.add('h.row_id = ?', q.rowId);
  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(
      `(lower(COALESCE(h.document_no, '')) LIKE ${p} OR lower(COALESCE(h.related_document_no, '')) LIKE ${p} ` +
      `OR lower(COALESCE(h.item_code, '')) LIKE ${p} OR lower(COALESCE(h.item_description, '')) LIKE ${p} ` +
      `OR lower(COALESCE(h.reason, '')) LIKE ${p} OR lower(h.actor_name) LIKE ${p} OR lower(COALESCE(h.requested_by, '')) LIKE ${p})`,
    );
  }
  let windowFrom: string | null = null;
  const dateFrom = q.dateFrom ?? (q.documentNo || q.itemCode || q.rowId || q.dateTo ? undefined
    : (windowFrom = new Date(today.getTime() - DEFAULT_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10)));
  // The dates are Indian calendar days.
  if (dateFrom) b.add("h.occurred_at >= (?::date::timestamp AT TIME ZONE 'Asia/Kolkata')", dateFrom);
  if (q.dateTo) b.add("h.occurred_at < ((?::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')", q.dateTo);
  return { b, windowFrom };
}

const COLUMNS = `h.id, h.occurred_at, h.module, h.document_type, h.document_id, h.document_no, h.related_document_no,
  h.level, h.line_id, h.line_no, h.line_ref, h.item_code, h.item_description, h.action,
  h.previous_status, h.new_status, h.qty_label, h.previous_qty, h.new_qty,
  h.actor_user_id, h.actor_name, h.requested_by, h.reason, h.source, h.table_name, h.row_id, h.changed_fields,
  -- p8: the Indent / PO / GRN's financial year (its number restarts every 1 April), by document id.
  CASE h.module
    WHEN 'INDENT' THEN (SELECT fi.financial_year FROM purchase_indent_headers fi WHERE fi.id = h.document_id)
    WHEN 'PO' THEN (SELECT fp.financial_year FROM purchase_order_headers fp WHERE fp.id = h.document_id)
    WHEN 'GRN' THEN (SELECT fg.financial_year FROM grn_headers fg WHERE fg.id = h.document_id)
  END AS financial_year`;

/** When the history began (migration 069 applied): earlier events are only in the audit log. */
export async function historyStartedAt(): Promise<string | null> {
  const row = await queryOne<{ applied_at: Date | string }>(
    "SELECT applied_at FROM schema_migrations WHERE version LIKE '069\\_%' ORDER BY applied_at LIMIT 1",
  );
  if (!row) return null;
  return row.applied_at instanceof Date ? row.applied_at.toISOString() : String(row.applied_at);
}

router.get(
  '/',
  validateQuery(historyQuerySchema),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<HistoryQuery>(res);
    const modules = visibleModules(req, 'view');
    if (modules.length === 0) throw AuthorizationError('You do not have access to the history of any module.');
    const { b, windowFrom } = historyFilter(q, modules);
    const counted = await queryOne<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM document_history h ${b.where()} LIMIT ${COUNT_CAP + 1}) c`,
      b.params,
    );
    const n = Number(counted?.n ?? 0);
    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));
    const HIST_SORT: Record<string, string> = {
      occurredAt: 'h.occurred_at',
      module: 'h.module',
      documentNo: "COALESCE(h.document_no, '')",
      action: 'h.action',
      actorName: 'h.actor_name',
    };
    const histOrder = q.sortBy && HIST_SORT[q.sortBy]
      ? `${HIST_SORT[q.sortBy]} ${q.sortDir === 'asc' ? 'ASC' : 'DESC'}, h.id DESC`
      : 'h.occurred_at DESC, h.id DESC';
    const rows = await query(
      `SELECT ${COLUMNS} FROM document_history h ${b.where()}
        ORDER BY ${histOrder} LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );
    sendPage(res, rows, Math.min(n, COUNT_CAP), q.page, q.pageSize, {
      totalCapped: n > COUNT_CAP,
      windowFrom,
      historyStartedAt: await historyStartedAt(),
      modules,
    });
  }),
);

/** Filter choices: the modules this user may see, the actions and sources, when history began. */
router.get(
  '/meta',
  asyncHandler(async (req, res) => {
    const modules = visibleModules(req, 'view');
    sendOk(res, {
      modules: modules.map((m) => ({ value: m, label: HISTORY_MODULES[m]!.label })),
      exportModules: visibleModules(req, 'export'),
      actions: HISTORY_ACTIONS,
      sources: HISTORY_SOURCES,
      historyStartedAt: await historyStartedAt(),
      defaultWindowDays: DEFAULT_WINDOW_DAYS,
      canSeeAuditLog: canAny(req, ['audit.view']),
    });
  }),
);

/**
 * Earlier events of one document, read-only from the audit log (they happened before the
 * history began, or are recorded only there). Needs audit.view.
 */
router.get(
  '/audit',
  validateQuery(z.object({
    documentNo: z.string().trim().min(1).max(80),
    /** p8: an Indent / PO / GRN by id (its number names one document per FY): module + documentId. */
    module: z.string().trim().max(40).optional(),
    documentId: z.coerce.number().int().positive().optional(),
  })),
  asyncHandler(async (req, res) => {
    if (!canAny(req, ['audit.view'])) throw AuthorizationError('Viewing the audit log needs the audit view right.');
    const { documentNo, module, documentId } = parsedQuery<{ documentNo: string; module?: string; documentId?: number }>(res);
    const entity = module ? AUDIT_ENTITY_OF[module] : undefined;
    const rows = entity && documentId
      ? await query(
        `SELECT a.id, a.created_at, a.action, a.entity, a.entity_id, a.entity_label, a.actor_name, a.source, a.result, a.message
           FROM audit_logs a WHERE a.entity = $1 AND a.entity_id = $2 ORDER BY a.created_at DESC, a.id DESC LIMIT 200`,
        [entity, String(documentId)],
      )
      : await query(
        `SELECT a.id, a.created_at, a.action, a.entity, a.entity_id, a.entity_label, a.actor_name, a.source, a.result, a.message
           FROM audit_logs a WHERE a.entity_label = $1 ORDER BY a.created_at DESC, a.id DESC LIMIT 200`,
        [documentNo],
      );
    sendOk(res, rows);
  }),
);

/** p8: the audit log's entity of an Indent / PO / GRN history row (matched by id, not by number). */
const AUDIT_ENTITY_OF: Record<string, string> = { INDENT: 'purchase_indent', PO: 'purchase_order', GRN: 'grn' };

const IST = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

export const EXPORT_COLUMNS: { key: string; label: string; width: number; num?: boolean }[] = [
  { key: 'occurred_at', label: 'Date & Time (IST)', width: 20 },
  { key: 'module', label: 'Module', width: 16 },
  { key: 'document_type', label: 'Document Type', width: 22 },
  { key: 'document_no', label: 'Document No', width: 18 },
  { key: 'financial_year', label: 'FY', width: 9 },
  { key: 'related_document_no', label: 'Related Document', width: 18 },
  { key: 'level', label: 'Level', width: 10 },
  { key: 'line_ref', label: 'Line Ref', width: 18 },
  { key: 'item_code', label: 'Item Code', width: 14 },
  { key: 'item_description', label: 'Item Description', width: 34 },
  { key: 'action', label: 'Action', width: 14 },
  { key: 'previous_status', label: 'Previous Status', width: 16 },
  { key: 'new_status', label: 'New Status', width: 16 },
  { key: 'qty_label', label: 'Quantity', width: 14 },
  { key: 'previous_qty', label: 'Previous Qty', width: 12, num: true },
  { key: 'new_qty', label: 'New Qty', width: 12, num: true },
  { key: 'actor_name', label: 'Done By', width: 22 },
  { key: 'requested_by', label: 'Requested By', width: 22 },
  { key: 'reason', label: 'Reason / Comments', width: 34 },
  { key: 'source', label: 'Source', width: 14 },
  { key: 'changed_fields', label: 'Changed Fields', width: 26 },
];

export function exportCell(r: Record<string, unknown>, key: string): string | number | null {
  const v = r[key];
  if (v === null || v === undefined) return null;
  if (key === 'occurred_at') return IST.format(new Date(v as string)).replace(',', '');
  if (key === 'previous_qty' || key === 'new_qty') return Number(v);
  if (Array.isArray(v)) return v.join(', ');
  const s = String(v);
  // A text cell a spreadsheet would read as a formula stays text.
  return /^[=+\-@]/.test(s) ? `'${s}` : s;
}

router.get(
  '/export',
  validateQuery(historyQuerySchema),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<HistoryQuery>(res);
    const viewable = visibleModules(req, 'view');
    const exportable = new Set(visibleModules(req, 'export'));
    const covered = q.module?.length ? q.module.filter((m) => viewable.includes(m)) : viewable;
    if (covered.length === 0 || covered.some((m) => !exportable.has(m))) {
      throw AuthorizationError('Exporting this history needs the export right of every module it covers.');
    }
    const { b, windowFrom } = historyFilter(q, covered);
    const lim = b.push(XLSX_CAP + 1);
    const rows = await query<Record<string, unknown>>(
      `SELECT ${COLUMNS} FROM document_history h ${b.where()} ORDER BY h.occurred_at DESC, h.id DESC LIMIT ${lim}`,
      b.params,
    );
    const capped = rows.length > XLSX_CAP;
    const out = capped ? rows.slice(0, XLSX_CAP) : rows;

    const wb = new ExcelJS.Workbook();
    wb.created = new Date();
    const ws = wb.addWorksheet('Document History');
    ws.addRow(['Document History']).font = { bold: true, size: 13 };
    const filters = [
      q.module?.length ? `Module: ${q.module.join(', ')}` : 'All modules',
      q.documentNo ? `Document: ${q.documentNo}` : null,
      q.itemCode ? `Item: ${q.itemCode}` : null,
      q.employee ? `Done by: ${q.employee}` : null,
      q.requester ? `Requested by: ${q.requester}` : null,
      q.status ? `Status: ${q.status}` : null,
      q.action?.length ? `Action: ${q.action.join(', ')}` : null,
      q.source?.length ? `Source: ${q.source.join(', ')}` : null,
      q.level ? `Level: ${q.level}` : null,
      q.search ? `Search: ${q.search}` : null,
      windowFrom ? `From ${windowFrom} (last ${DEFAULT_WINDOW_DAYS} days)` : q.dateFrom ? `From ${q.dateFrom}` : null,
      q.dateTo ? `To ${q.dateTo}` : null,
    ].filter(Boolean);
    ws.addRow([filters.join(' · ')]);
    const started = await historyStartedAt();
    ws.addRow([`Generated ${IST.format(new Date()).replace(',', '')} IST by ${req.user?.employeeName ?? ''} · ${out.length.toLocaleString('en-IN')} rows${capped ? ` (first ${XLSX_CAP.toLocaleString('en-IN')} only: narrow the filters for the rest)` : ''}`]);
    ws.addRow([`History is complete from ${started ? IST.format(new Date(started)).replace(',', '') + ' IST' : 'migration 069'}; earlier events are in the audit log only.`]);
    ws.addRow([]);
    const head = ws.addRow(EXPORT_COLUMNS.map((c) => c.label));
    head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    head.eachCell((cell) => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1A3A6B' } }; });
    const headRow = head.number;
    for (const r of out) {
      const row = ws.addRow(EXPORT_COLUMNS.map((c) => exportCell(r, c.key)));
      EXPORT_COLUMNS.forEach((c, i) => { if (c.num) row.getCell(i + 1).numFmt = '#,##0.####'; });
    }
    if (out.length === 0) ws.addRow(['No history matches these filters.']);
    ws.columns.forEach((col, i) => { col.width = EXPORT_COLUMNS[i]?.width ?? 16; });
    ws.views = [{ state: 'frozen', ySplit: headRow }];
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="document_history_${new Date().toISOString().slice(0, 10)}.xlsx"`);
    res.status(200).send(buf);
  }),
);

export default router;
