/**
 * What to write for one ERP record in its business-sheet tab (migration 073 / worker.ts).
 *
 * Field ownership (documented in docs/SHEET_WRITEBACK.md):
 *   - Requisition: the ERP owns the whole row (requisitions are created in the ERP since 30-Nov; the
 *     import does not read the tab). A row is matched by Requisition No + Item code (n-th line of an
 *     item <-> n-th row of it); the ERP rewrites every column except "Sr. no", which a row keeps.
 *   - Item Master / Supplier Master / Cost Center: SHARED. The import keeps taking sheet edits; the
 *     ERP writes only the fields an ERP user changed (changed_fields), so a sheet edit to another
 *     field is never overwritten. When the sheet ALSO changed that same field since the ERP's
 *     previous value, the ERP value is written (the ERP is where the change was just made) and the
 *     sheet's value is recorded as a conflict on the queue entry and in the audit log.
 *   - Never written: formula cells (Live Stock, Indent Type, ...), columns the ERP has no value for
 *     (Location, Pending GRN QTY), and any row that is not the record's own row.
 */
import { txQuery, txQueryOne, type Queryable } from '../../db/index.js';
import type { Cell, TabRead } from './client.js';
import { type SheetCell, text, num, date, percent, yesNo, matches, showCell, normHeader, isBlankCell } from './cells.js';

export interface QueueEntry {
  id: number;
  tab: string;
  record_key: string;
  record_label: string | null;
  changed_fields: string[];
  old_values: Record<string, unknown>;
  attempts: number;
}

export interface Grid extends TabRead {
  tab: string;
  /** normalised header -> 0-based column */
  header: Map<string, number>;
}

export interface CellWrite { row: number; col: number; cell: SheetCell; field: string }
export interface Conflict { field: string; row: number; sheet: string; erpBefore: string; erpNow: string }
export interface Plan {
  /** Cells of existing rows that differ from the ERP and are written. */
  writes: CellWrite[];
  /**
   * Existing row -> the key its key column must still hold when the write lands (upper-case). The
   * worker re-reads the key column just before writing and checks it again in the read-back: a row
   * that moved (rows inserted, deleted or sorted meanwhile) is never written / is raised as an alarm.
   */
  rowKeys: Map<number, { col: number; key: string }>;
  /** New rows (column -> cell); the worker places them after the last row. */
  appends: Array<Map<number, SheetCell>>;
  /** Existing rows this record occupies. */
  rows: number[];
  conflicts: Conflict[];
  notes: string[];
}

export interface TabPlanner {
  tab: string;
  /** Headers (any of) of the column that locates a record's rows. */
  keyHeaders: string[];
  /** A header whose new rows get the next number (Requisition "Sr. no"). */
  serialHeader?: string;
  plan(q: Queryable, grid: Grid, e: QueueEntry): Promise<Plan>;
}

/* ── grid helpers ─────────────────────────────────────────────────────────── */

export function buildGrid(tab: string, read: TabRead): Grid {
  const header = new Map<string, number>();
  (read.values[0] ?? []).forEach((h, i) => {
    const k = normHeader(h);
    if (k && !header.has(k)) header.set(k, i);
  });
  return { ...read, tab, header };
}

export function colOf(grid: Grid, headers: string[]): number {
  for (const h of headers) {
    const c = grid.header.get(normHeader(h));
    if (c !== undefined) return c;
  }
  return -1;
}

export const cellAt = (grid: Grid, row: number, col: number): Cell | undefined => grid.values[row - 1]?.[col];
export const isFormula = (grid: Grid, row: number, col: number): boolean => {
  const f = grid.formulas[row - 1]?.[col];
  return typeof f === 'string' && f.startsWith('=');
};
export const keyText = (c: Cell | undefined): string => (isBlankCell(c) ? '' : String(c).trim().toUpperCase());

/** 1-based rows (from 2) whose key column equals `key` (case-insensitive). */
export function rowsWithKey(grid: Grid, keyCol: number, key: string): number[] {
  const want = key.trim().toUpperCase();
  const out: number[] = [];
  if (!want || keyCol < 0) return out;
  for (let r = 2; r <= grid.values.length; r += 1) if (keyText(cellAt(grid, r, keyCol)) === want) out.push(r);
  return out;
}

/** The last row with a value in the key column (1 = only the header). */
export function lastKeyRow(grid: Grid, keyCol: number): number {
  for (let r = grid.values.length; r >= 2; r -= 1) if (!isBlankCell(cellAt(grid, r, keyCol))) return r;
  return 1;
}

const emptyPlan = (): Plan => ({ writes: [], rowKeys: new Map(), appends: [], rows: [], conflicts: [], notes: [] });

/** A record that cannot be written. `permanent`: retrying cannot help (a person must act). */
export class PlanError extends Error {
  constructor(message: string, readonly permanent = true) { super(message); }
}

/* ── shared single-row masters (Item Master, Supplier Master) ───────────────── */

interface FieldSpec<R> {
  field: string;
  headers: string[];
  render: (r: R, names: Map<number, { name: string; code: string }>) => SheetCell;
}

async function lookupNames(q: Queryable, ids: unknown[]): Promise<Map<number, { name: string; code: string }>> {
  const nums = ids.map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0);
  if (nums.length === 0) return new Map();
  const rows = await txQuery<{ id: number; name: string; code: string }>(
    q, 'SELECT id, name, code FROM lookups WHERE id = ANY($1::bigint[])', [nums],
  );
  return new Map(rows.map((r) => [Number(r.id), { name: r.name, code: r.code }]));
}

function planSharedRow<R extends Record<string, unknown>>(
  grid: Grid, e: QueueEntry, specs: FieldSpec<R>[], now: R, before: R, names: Map<number, { name: string; code: string }>,
  row: number | null, keyCol: number,
): Plan {
  const plan = emptyPlan();
  const isNew = e.changed_fields.includes('*');
  if (row === null) {
    // Only a record NEW in the ERP is added. A changed record whose row is not in the tab (deleted or
    // re-keyed in the sheet by a person) is not brought back: a person decides.
    if (!isNew) {
      throw new PlanError(`ROW_NOT_FOUND: ${e.tab} has no row for ${e.record_label ?? e.record_key} (deleted or renamed in the sheet?). ` +
        'Nothing was written; the ERP keeps the change.');
    }
    const cells = new Map<number, SheetCell>();
    for (const s of specs) {
      const c = colOf(grid, s.headers);
      if (c < 0) continue;
      const cell = s.render(now, names);
      if (cell.expect.kind !== 'blank') cells.set(c, cell);
    }
    plan.appends.push(cells);
    plan.notes.push('appended');
    return plan;
  }
  plan.rows.push(row);
  plan.rowKeys.set(row, { col: keyCol, key: keyText(cellAt(grid, row, keyCol)) });
  const wanted = specs.filter((s) => isNew || e.changed_fields.includes(s.field));
  for (const s of wanted) {
    const c = colOf(grid, s.headers);
    if (c < 0) continue;
    if (isFormula(grid, row, c)) { plan.notes.push(`${s.headers[0]} is a formula cell (not written)`); continue; }
    const desired = s.render(now, names);
    const current = cellAt(grid, row, c);
    if (matches(current, desired.expect)) continue;
    if (isNew) {
      // A record new to the ERP whose key already has a row here (e.g. added by a person before the import
      // read it): the row is the sheet's. Only its EMPTY cells are filled; a blank never overwrites a value
      // and a different value is recorded as a conflict, never overwritten.
      if (desired.expect.kind === 'blank') continue;
      if (!isBlankCell(current)) {
        plan.conflicts.push({ field: s.field, row, sheet: showCell(current), erpBefore: '', erpNow: desired.write.replace(/^'/, '') });
        continue;
      }
      plan.writes.push({ row, col: c, cell: desired, field: s.field });
      continue;
    }
    // A blank sheet cell is "no value" (the import never takes a blank), so it is never a conflict.
    if (!isBlankCell(current) && Object.prototype.hasOwnProperty.call(e.old_values, s.field)) {
      const prev = s.render(before, names);
      if (!matches(current, prev.expect)) {
        plan.conflicts.push({ field: s.field, row, sheet: showCell(current), erpBefore: prev.write.replace(/^'/, ''), erpNow: desired.write.replace(/^'/, '') });
      }
    }
    plan.writes.push({ row, col: c, cell: desired, field: s.field });
  }
  return plan;
}

/* ── Item Master ──────────────────────────────────────────────────────────── */

type ItemRow = Record<string, unknown>;
const nm = (names: Map<number, { name: string; code: string }>, id: unknown, part: 'name' | 'code' = 'name') =>
  (id === null || id === undefined ? '' : names.get(Number(id))?.[part] ?? '');

const ITEM_FIELDS: FieldSpec<ItemRow>[] = [
  { field: 'item_code', headers: ['Item Code'], render: (r) => text(r.item_code as string) },
  { field: 'item_name', headers: ['Item Name'], render: (r) => text((r.item_name as string) || (r.item_description as string)) },
  { field: 'item_description', headers: ['Item Description'], render: (r) => text(r.item_description as string) },
  { field: 'item_specification', headers: ['Item Specification'], render: (r) => text(r.item_specification as string) },
  { field: 'main_group_id', headers: ['Main Group'], render: (r, n) => text(nm(n, r.main_group_id)) },
  { field: 'sub_main_group_id', headers: ['Sub Main Group'], render: (r, n) => text(nm(n, r.sub_main_group_id)) },
  { field: 'uom_id', headers: ['Unit', 'UOM'], render: (r, n) => text(nm(n, r.uom_id, 'code')) },
  { field: 'rack_id', headers: ['Rack ID'], render: (r) => text(r.rack_id as string) },
  { field: 'hsn_code', headers: ['HSN Code'], render: (r) => text(r.hsn_code as string) },
  { field: 'qc_required', headers: ['QC Required'], render: (r) => yesNo(r.qc_required === null || r.qc_required === undefined ? null : Boolean(r.qc_required)) },
  { field: 'department_id', headers: ['Department'], render: (r, n) => text(nm(n, r.department_id)) },
  { field: 'cost_centre_id', headers: ['Cost Centre', 'Cost Center'], render: (r, n) => text(nm(n, r.cost_centre_id)) },
  { field: 'min_stock', headers: ['Min'], render: (r) => num(r.min_stock as string) },
  { field: 'max_stock', headers: ['Max'], render: (r) => num(r.max_stock as string) },
  { field: 'gst_rate', headers: ['GST% By HSN Code', 'GST %', 'GST Rate'], render: (r) => percent(r.gst_rate as string) },
  { field: 'lead_time_days', headers: ['Lead Time', 'Lead Time (days)'], render: (r) => num(r.lead_time_days as number) },
  { field: 'urs_require', headers: ['URS Require', 'URS Required'], render: (r) => text(r.urs_require ? 'YES' : 'NO') },
  { field: 'reorder_level', headers: ['Reorder Level'], render: (r) => num(r.reorder_level as string) },
  { field: 'is_imported', headers: ['Imported Items', 'Imported Item', 'Imported'], render: (r) => text(r.is_imported ? 'YES' : 'NO') },
];
const ITEM_ID_FIELDS = ['main_group_id', 'sub_main_group_id', 'uom_id', 'department_id', 'cost_centre_id'];

export const itemMasterPlanner: TabPlanner = {
  tab: 'Item Master',
  keyHeaders: ['Item Code'],
  async plan(q, grid, e) {
    const item = await txQueryOne<ItemRow>(q, 'SELECT * FROM items WHERE id = $1', [Number(e.record_key)]);
    if (!item || item.deleted_at) {
      const p = emptyPlan(); p.notes.push('item deleted in the ERP: its sheet row is left as it is'); return p;
    }
    const before: ItemRow = { ...item, ...e.old_values };
    const ids = ITEM_ID_FIELDS.flatMap((f) => [item[f], before[f]]);
    const names = await lookupNames(q, ids);
    const keyCol = colOf(grid, this.keyHeaders);
    if (keyCol < 0) throw new PlanError('The Item Master tab has no "Item Code" column.');
    const codes = [String(item.item_code), String(before.item_code ?? '')].filter(Boolean);
    let row: number | null = null;
    for (const c of codes) { const rows = rowsWithKey(grid, keyCol, c); if (rows.length) { row = rows[0]!; break; } }
    return planSharedRow(grid, e, ITEM_FIELDS, item, before, names, row, keyCol);
  },
};

/* ── Supplier Master ──────────────────────────────────────────────────────── */

const SUPPLIER_FIELDS: FieldSpec<ItemRow>[] = [
  { field: 'supplier_name', headers: ['Supplier Name'], render: (r) => text(r.supplier_name as string) },
  { field: 'address', headers: ['Address'], render: (r) => text(r.address as string) },
  { field: 'city', headers: ['City'], render: (r) => text(r.city as string) },
  { field: 'state', headers: ['State'], render: (r) => text(r.state as string) },
  { field: 'country', headers: ['Country'], render: (r) => text(r.country as string) },
  { field: 'mobile_no', headers: ['Mobile No', 'Mobile'], render: (r) => text(r.mobile_no as string) },
  { field: 'email', headers: ['Email ID', 'Email'], render: (r) => text(r.email as string) },
  { field: 'gst_no', headers: ['GST No', 'GSTIN'], render: (r) => text(r.gst_no as string) },
  { field: 'payment_terms', headers: ['Payment Terms'], render: (r) => text(r.payment_terms as string) },
  { field: 'currency_code', headers: ['Currancy', 'Currency'], render: (r) => text(r.currency_code as string) },
  { field: 'supplier_code', headers: ['Supplier Code'], render: (r) => text(r.supplier_code as string) },
  { field: 'pin_code', headers: ['Zip', 'Pin Code', 'PIN'], render: (r) => text(r.pin_code as string) },
  { field: 'contact_person', headers: ['Contact Person'], render: (r) => text(r.contact_person as string) },
];

export const supplierMasterPlanner: TabPlanner = {
  tab: 'Supplier Master',
  keyHeaders: ['Supplier Code'],
  async plan(q, grid, e) {
    const s = await txQueryOne<ItemRow>(q, 'SELECT * FROM suppliers WHERE id = $1', [Number(e.record_key)]);
    if (!s || s.deleted_at || s.merged_into_supplier_id) {
      const p = emptyPlan(); p.notes.push('supplier deleted or merged in the ERP: its sheet row is left as it is'); return p;
    }
    const before: ItemRow = { ...s, ...e.old_values };
    const keyCol = colOf(grid, this.keyHeaders);
    const nameCol = colOf(grid, ['Supplier Name']);
    if (keyCol < 0 && nameCol < 0) throw new PlanError('The Supplier Master tab has neither "Supplier Code" nor "Supplier Name".');
    let row: number | null = null;
    for (const c of [String(s.supplier_code ?? ''), String(before.supplier_code ?? '')].filter(Boolean)) {
      const rows = rowsWithKey(grid, keyCol, c); if (rows.length) { row = rows[0]!; break; }
    }
    if (row === null && nameCol >= 0) {
      // A row without a code, named exactly as the supplier: the import matches it the same way.
      for (const n of [String(s.supplier_name ?? ''), String(before.supplier_name ?? '')].filter(Boolean)) {
        const rows = rowsWithKey(grid, nameCol, n).filter((r) => keyCol < 0 || isBlankCell(cellAt(grid, r, keyCol)));
        if (rows.length) { row = rows[0]!; break; }
      }
    }
    const rowKeyCol = keyCol >= 0 && row !== null && !isBlankCell(cellAt(grid, row, keyCol)) ? keyCol : nameCol;
    return planSharedRow(grid, e, SUPPLIER_FIELDS, s, before, new Map(), row, rowKeyCol);
  },
};

/* ── Cost Center (a one-column list) ──────────────────────────────────────── */

export const costCenterPlanner: TabPlanner = {
  tab: 'Cost Center',
  keyHeaders: ['Cost Center', 'Cost Centre'],
  async plan(q, grid, e) {
    const p = emptyPlan();
    const l = await txQueryOne<{ name: string; deleted_at: string | null; category: string }>(
      q, 'SELECT name, deleted_at, category FROM lookups WHERE id = $1', [Number(e.record_key)],
    );
    if (!l || l.deleted_at || l.category !== 'COST_CENTRE') { p.notes.push('cost centre deleted in the ERP: the list is left as it is'); return p; }
    const keyCol = colOf(grid, this.keyHeaders);
    if (keyCol < 0) throw new PlanError('The Cost Center tab has no "Cost Center" column.');
    const now = text(l.name);
    if (rowsWithKey(grid, keyCol, l.name).length > 0) { p.notes.push('already listed'); return p; }
    const oldName = typeof e.old_values.name === 'string' ? e.old_values.name : '';
    const oldRow = oldName ? rowsWithKey(grid, keyCol, oldName)[0] : undefined;
    if (oldRow) {
      p.rows.push(oldRow); p.rowKeys.set(oldRow, { col: keyCol, key: keyText(cellAt(grid, oldRow, keyCol)) });
      p.writes.push({ row: oldRow, col: keyCol, cell: now, field: 'name' });
      return p;
    }
    if (!e.changed_fields.includes('*')) throw new PlanError(`ROW_NOT_FOUND: "${oldName}" is not in the Cost Center list; nothing was written.`);
    p.appends.push(new Map([[keyCol, now]]));
    return p;
  },
};

/* ── Requisition (ERP-owned rows) ─────────────────────────────────────────── */

const REQ_HEADERS = {
  srNo: ['Sr. no', 'Sr no', 'Sr. No.'],
  date: ['Requisition Date'],
  no: ['Requisition No'],
  item: ['Item code', 'Item Code'],
  name: ['Item Name'],
  qty: ['Requisition Qty'],
  uom: ['UOM'],
  group: ['Main Group'],
  user: ['User Name', 'Requested By'],
  dept: ['Department'],
  machine: ['Machine No', 'Machine'],
  cc: ['Cost Centre', 'Cost Center'],
  hod: ['HOD Name'],
  status: ['HOD Approval Status', 'Status'],
  slip: ['Issue Slip No'],
  issueDate: ['Issue Date'],
  issued: ['Issued Qty'],
  remarks: ['Remarks'],
} as const;

export const DELETED_STATUS = 'DELETED IN ERP';
export const REMOVED_STATUS = 'LINE REMOVED IN ERP';

export const requisitionPlanner: TabPlanner = {
  tab: 'Requisition',
  keyHeaders: [...REQ_HEADERS.no],
  serialHeader: 'Sr. no',
  async plan(q, grid, e) {
    const p = emptyPlan();
    const col = (k: keyof typeof REQ_HEADERS) => colOf(grid, [...REQ_HEADERS[k]]);
    const keyCol = col('no');
    const itemCol = col('item');
    const statusCol = col('status');
    if (keyCol < 0) throw new PlanError('The Requisition tab has no "Requisition No" column.');
    const h = await txQueryOne<Record<string, unknown>>(
      q,
      `SELECT h.id, h.requisition_no, h.requisition_date, h.employee_name, h.department_name, h.hod_name, h.status,
              m.name AS machine_name, cc.name AS cost_centre_name, bal.hod_status
         FROM requisition_headers h
         LEFT JOIN lookups m  ON m.id  = h.machine_id
         LEFT JOIN lookups cc ON cc.id = h.cost_centre_id
         LEFT JOIN v_requisition_header_balance bal ON bal.requisition_id = h.id
        WHERE h.id = $1`,
      [Number(e.record_key)],
    );
    const reqNo = String(h?.requisition_no ?? e.record_label ?? '');
    const candidates = rowsWithKey(grid, keyCol, reqNo);
    // Which of those rows are THIS requisition's: the rows this writer last wrote for it (still carrying
    // its number), or rows with its date AND requester. Rows numbered alike but for another date or
    // requester belong to a DIFFERENT requisition (a number issued twice, e.g. after a database
    // restore, or typed in the sheet) and are never written over.
    const last = await txQueryOne<{ sheet_rows: number[] | null }>(
      q,
      `SELECT sheet_rows FROM sheet_writeback_queue
        WHERE tab = 'Requisition' AND record_key = $1 AND status = 'SYNCED' AND sheet_rows IS NOT NULL
        ORDER BY id DESC LIMIT 1`,
      [e.record_key],
    );
    const lastRows = new Set((last?.sheet_rows ?? []).map(Number));
    const userCol = col('user');
    const dateCol = col('date');
    const sameDoc = (r: number): boolean => {
      if (lastRows.has(r)) return true;
      if (!h || userCol < 0 || dateCol < 0) return false;
      return matches(cellAt(grid, r, userCol), text(h.employee_name as string).expect)
        && matches(cellAt(grid, r, dateCol), date(h.requisition_date as string).expect);
    };
    const existing = candidates.filter(sameDoc);
    const foreign = candidates.filter((r) => !existing.includes(r));
    const markRows = (rows: number[], status: string) => {
      if (statusCol < 0) return;
      for (const r of rows) {
        const cell = text(status);
        p.rowKeys.set(r, { col: keyCol, key: keyText(cellAt(grid, r, keyCol)) });
        if (!matches(cellAt(grid, r, statusCol), cell.expect)) p.writes.push({ row: r, col: statusCol, cell, field: 'status' });
        p.rows.push(r);
      }
    };
    if (!h) {
      // Only rows this writer wrote for the requisition are marked; nothing can prove other rows are its.
      markRows(existing, DELETED_STATUS);
      p.notes.push(existing.length
        ? `requisition ${reqNo || e.record_key} no longer exists in the ERP: its rows are kept and marked "${DELETED_STATUS}"`
        : `requisition ${reqNo || e.record_key} no longer exists in the ERP; no row written for it was found (nothing changed)`);
      return p;
    }
    if (foreign.length > 0 && existing.length === 0) {
      throw new PlanError(`NUMBER_COLLISION: the sheet already has ${foreign.length} row(s) numbered ${reqNo} (rows ${foreign.join(', ')}) ` +
        'for another date or requester: they belong to a different requisition. Nothing was written. ' +
        'Check the sheet rows and the ERP numbering, then retry.');
    }
    if (foreign.length > 0) p.notes.push(`${foreign.length} other row(s) numbered ${reqNo} belong to another requisition and were not touched`);
    const lines = await txQuery<Record<string, unknown>>(
      q,
      `SELECT l.id, l.line_no, l.item_code, l.item_description, l.main_group_name, l.remarks,
              u.code AS uom_code, v.requested_qty, v.issued_qty,
              (SELECT string_agg(DISTINCT i.issue_slip_no, ', ')
                 FROM requisition_issue_lines il JOIN requisition_issues i ON i.id = il.requisition_issue_id
                WHERE il.requisition_line_id = l.id AND i.status = 'POSTED') AS issue_slips,
              (SELECT max(i.issue_date)
                 FROM requisition_issue_lines il JOIN requisition_issues i ON i.id = il.requisition_issue_id
                WHERE il.requisition_line_id = l.id AND i.status = 'POSTED') AS last_issue_date
         FROM requisition_lines l
         LEFT JOIN lookups u ON u.id = l.uom_id
         LEFT JOIN v_requisition_line_balance v ON v.requisition_line_id = l.id
        WHERE l.requisition_id = $1
        ORDER BY l.line_no, l.id`,
      [Number(e.record_key)],
    );
    const status = String(h.hod_status ?? h.status ?? '');
    const cellsFor = (l: Record<string, unknown>): Array<[number, SheetCell]> => {
      const pairs: Array<[keyof typeof REQ_HEADERS, SheetCell]> = [
        ['date', date(h.requisition_date as string)],
        ['no', text(reqNo)],
        ['item', text(l.item_code as string)],
        ['name', text(l.item_description as string)],
        ['qty', num(l.requested_qty as string)],
        ['uom', text(l.uom_code as string)],
        ['group', text(l.main_group_name as string)],
        ['user', text(h.employee_name as string)],
        ['dept', text(h.department_name as string)],
        ['machine', text(h.machine_name as string)],
        ['cc', text(h.cost_centre_name as string)],
        ['hod', text(h.hod_name as string)],
        ['status', text(status)],
        ['slip', text(l.issue_slips as string)],
        ['issueDate', date(l.last_issue_date as string)],
        ['issued', num((l.issued_qty as string) ?? '0')],
        ['remarks', text(l.remarks as string)],
      ];
      return pairs.map(([k, c]) => [col(k), c] as [number, SheetCell]).filter(([c]) => c >= 0);
    };
    const unused = [...existing];
    for (const l of lines) {
      const code = String(l.item_code ?? '').trim().toUpperCase();
      const idx = unused.findIndex((r) => itemCol < 0 || keyText(cellAt(grid, r, itemCol)) === code);
      if (idx < 0) {
        p.appends.push(new Map(cellsFor(l)));
        continue;
      }
      const row = unused.splice(idx, 1)[0]!;
      p.rows.push(row);
      p.rowKeys.set(row, { col: keyCol, key: keyText(cellAt(grid, row, keyCol)) });
      for (const [c, cell] of cellsFor(l)) {
        if (isFormula(grid, row, c)) continue;
        if (!matches(cellAt(grid, row, c), cell.expect)) p.writes.push({ row, col: c, cell, field: `line ${String(l.line_no)}` });
      }
    }
    if (unused.length > 0) {
      markRows(unused, REMOVED_STATUS);
      p.notes.push(`${unused.length} row(s) of ${reqNo} have no line in the ERP any more: kept and marked "${REMOVED_STATUS}"`);
    }
    return p;
  },
};

/* ── Purchase Indent / Purchase Order (p12, migration 146): the ERP's own documents ─────────
 * Both tabs were IMPORTRANGE copies of the Purchase FMS until they were turned into plain values
 * (about 2-Dec-2026), so no indent or PO the ERP made after that reached them. The ERP's own documents
 * (created_by set) of the tabs' financial year are written here, line by line:
 *   - a line the tab lacks is appended; only rows this writer appended are ever written again (kept up
 *     to date: status, quantities); a row that was already there is never written (p12 review);
 *   - Live Qty / Pending GRN Qty are the item's figures when the line reaches the tab (as the indent
 *     screen shows them) and are written once, never refreshed;
 *   - a draft / cancelled / rejected / deleted document appends nothing; its rows get that status, and a
 *     line that left the document gets LINE REMOVED IN ERP (planDocLines).
 * Only rows dated inside the financial year are matched (an indent number repeats across FYs).
 */
export const DOC_TABS_FY = '2026-27';
const SERIAL_EPOCH = Date.UTC(1899, 11, 30);
const serialOfIso = (iso: string): number => (Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) - SERIAL_EPOCH) / 86_400_000;
const FY_FIRST = serialOfIso(`${DOC_TABS_FY.slice(0, 4)}-04-01`);
const FY_END = serialOfIso(`${Number(DOC_TABS_FY.slice(0, 4)) + 1}-04-01`);
const INDENT_LIVE = new Set(['PENDING_APPROVAL', 'APPROVED', 'CLOSED']);
const PO_LIVE = new Set(['OPEN', 'PARTIALLY_RECEIVED', 'COMPLETED', 'SHORT_CLOSED']);
const ONCE_FIELDS = new Set(['live', 'pending']);

type DocCells = Array<[field: string, col: number, cell: SheetCell]>;
interface DocLine { item: string; indentNo?: string; cells: DocCells }

async function ownedRows(q: Queryable, tab: string, key: string): Promise<Set<number>> {
  const last = await txQueryOne<{ sheet_rows: number[] | null }>(
    q,
    `SELECT sheet_rows FROM sheet_writeback_queue
      WHERE tab = $1 AND record_key = $2 AND status = 'SYNCED' AND sheet_rows IS NOT NULL
      ORDER BY id DESC LIMIT 1`,
    [tab, key],
  );
  return new Set((last?.sheet_rows ?? []).map(Number));
}

/** A row of the document's financial year (a date typed as text cannot be told: it counts). */
function rowInFy(grid: Grid, row: number, dateCol: number): boolean {
  const d = dateCol < 0 ? undefined : cellAt(grid, row, dateCol);
  return typeof d !== 'number' || (d >= FY_FIRST && d < FY_END);
}

/** Document numbers compared as the import compares them (Z/PM/0381 == Z/PM/00381; engine normalizeDocNo). */
export function normDocNo(no: string): string {
  const s = no.trim().toUpperCase();
  const m = /^(.*\/)0*(\d+)$/.exec(s);
  return m ? `${m[1]}${Number(m[2])}` : s;
}

/** The document's identity on a row: its date (and, for a PO, its supplier). */
interface DocIdentity { date: SheetCell; supplier?: SheetCell; supplierCol?: number }

/**
 * p12 review (5-Dec): the ERP's own documents in the frozen Purchase Indent / Purchase Order tabs.
 *   - OWNED rows are the rows this writer appended for the document (its last SYNCED entry's sheet_rows,
 *     still carrying the document's number). Only they are ever written; they stay owned for good:
 *     a line that left the document is marked LINE REMOVED IN ERP, a draft / cancelled / rejected /
 *     deleted document's rows get that status. The import skips owned rows (engine writerOwnedRow).
 *   - Any other row with the same number (zero padding ignored) in the FY is never written or adopted:
 *     with the document's date (and supplier) it is the FMS copy of this document (a line it already
 *     shows is not appended again; differences are only reported); otherwise it is ANOTHER document under
 *     the same number, and nothing is written for this one (NUMBER_COLLISION, as for requisitions).
 */
function planDocLines(
  p: Plan, grid: Grid, cols: { key: number; item: number; indent: number; date: number; status: number },
  docNo: string, lines: DocLine[], owned: Set<number>, endStatus: string | null, ident: DocIdentity | null,
): void {
  const want = normDocNo(docNo);
  const candidates: number[] = [];
  for (let r = 2; r <= grid.values.length; r += 1) {
    const k = cellAt(grid, r, cols.key);
    if (!isBlankCell(k) && normDocNo(String(k)) === want && rowInFy(grid, r, cols.date)) candidates.push(r);
  }
  const mineRows = candidates.filter((r) => owned.has(r));
  const foreign = candidates.filter((r) => !owned.has(r));
  const sameDoc = (r: number): boolean => ident !== null
    && matches(cellAt(grid, r, cols.date), ident.date.expect)
    && (ident.supplier === undefined || ident.supplierCol === undefined || ident.supplierCol < 0
      || keyText(cellAt(grid, r, ident.supplierCol)) === keyText(ident.supplier.write.replace(/^'/, '')));
  const copies = foreign.filter(sameDoc);
  const others = foreign.filter((r) => !copies.includes(r));
  const mark = (rows: number[], status: string): void => {
    for (const r of rows) {
      p.rows.push(r);
      if (cols.status < 0) continue;
      const cell = text(status);
      p.rowKeys.set(r, { col: cols.key, key: keyText(cellAt(grid, r, cols.key)) });
      if (!isFormula(grid, r, cols.status) && !matches(cellAt(grid, r, cols.status), cell.expect)) p.writes.push({ row: r, col: cols.status, cell, field: 'status' });
    }
  };
  if (endStatus !== null) {
    mark(mineRows, endStatus);
    p.notes.push(`${docNo} is ${endStatus} in the ERP: no row added${mineRows.length ? `; its ${mineRows.length} row(s) marked` : ''}`);
    return;
  }
  if (others.length > 0 && mineRows.length === 0) {
    throw new PlanError(`NUMBER_COLLISION: the tab already has ${others.length} row(s) numbered ${docNo} in FY ${DOC_TABS_FY} `
      + `(rows ${others.slice(0, 10).join(', ')}) with another date${ident?.supplier ? ' or supplier' : ''}: they belong to a different document. `
      + 'Nothing was written for the ERP document. Resolve the number in the sheet or the ERP, then retry.');
  }
  if (others.length > 0) p.notes.push(`${others.length} row(s) numbered ${docNo} belong to another document and were not touched`);
  const sameLine = (l: DocLine) => (r: number): boolean => keyText(cellAt(grid, r, cols.item)) === l.item.trim().toUpperCase()
    && (l.indentNo === undefined || cols.indent < 0 || keyText(cellAt(grid, r, cols.indent)) === l.indentNo.trim().toUpperCase());
  const unusedMine = [...mineRows];
  const unusedCopies = [...copies];
  for (const l of lines) {
    const mi = unusedMine.findIndex(sameLine(l));
    if (mi >= 0) {
      const row = unusedMine.splice(mi, 1)[0]!;
      p.rows.push(row);
      p.rowKeys.set(row, { col: cols.key, key: keyText(cellAt(grid, row, cols.key)) });
      for (const [field, c, cell] of l.cells) {
        if (isFormula(grid, row, c)) continue;
        const have = cellAt(grid, row, c);
        if (matches(have, cell.expect)) continue;
        if (ONCE_FIELDS.has(field) && !isBlankCell(have)) continue; // written once, never refreshed
        p.writes.push({ row, col: c, cell, field });
      }
      continue;
    }
    const ci = unusedCopies.findIndex(sameLine(l));
    if (ci >= 0) {
      // The FMS copy already shows this line: never written, never adopted; differences are reported.
      const row = unusedCopies.splice(ci, 1)[0]!;
      for (const [field, c, cell] of l.cells) {
        if (ONCE_FIELDS.has(field) || isFormula(grid, row, c)) continue;
        const have = cellAt(grid, row, c);
        if (!matches(have, cell.expect)) p.conflicts.push({ field, row, sheet: showCell(have), erpBefore: '', erpNow: cell.write.replace(/^'/, '') });
      }
      continue;
    }
    p.appends.push(new Map(l.cells.map(([, c, cell]) => [c, cell] as [number, SheetCell])));
  }
  if (unusedMine.length > 0) {
    mark(unusedMine, REMOVED_STATUS);
    p.notes.push(`${unusedMine.length} row(s) of ${docNo} have no line in the ERP any more: kept and marked "${REMOVED_STATUS}"`);
  }
  if (unusedCopies.length > 0) p.notes.push(`${unusedCopies.length} FMS row(s) of ${docNo} match no ERP line and were not touched`);
}

/** Rows this writer owns for a record whose document is gone / not written: keep them owned, marked. */
function keepOwned(p: Plan, grid: Grid, keyCol: number, statusCol: number, owned: Set<number>, docNo: string | null, status: string | null): void {
  const rows = [...owned].filter((r) => {
    const k = cellAt(grid, r, keyCol);
    return !isBlankCell(k) && (docNo === null || normDocNo(String(k)) === normDocNo(docNo));
  });
  for (const r of rows) {
    p.rows.push(r);
    if (status === null || statusCol < 0) continue;
    const cell = text(status);
    p.rowKeys.set(r, { col: keyCol, key: keyText(cellAt(grid, r, keyCol)) });
    if (!isFormula(grid, r, statusCol) && !matches(cellAt(grid, r, statusCol), cell.expect)) p.writes.push({ row: r, col: statusCol, cell, field: 'status' });
  }
}

const PI_HEADERS = {
  no: ['Indent No'], date: ['Date'], time: ['Time'], type: ['Indent Type'], item: ['Item Code'], name: ['Item Description'],
  qty: ['Indent Qty'], uom: ['UOM'], spec: ['Item Specification'], live: ['Live Qty'], pending: ['Pending GRN Qty'],
  dept: ['Department'], cc: ['Cost Center', 'Cost Centre'], by: ['Requested By'], approval: ['Indent Approval'],
  approvedDate: ['Approved Date'], remarks: ['Remarks'], status: ['Status'], group: ['Main Group'],
} as const;

export const purchaseIndentPlanner: TabPlanner = {
  tab: 'Purchase Indent',
  keyHeaders: [...PI_HEADERS.no],
  async plan(q, grid, e) {
    const p = emptyPlan();
    const col = (k: keyof typeof PI_HEADERS) => colOf(grid, [...PI_HEADERS[k]]);
    if (col('no') < 0 || col('item') < 0) throw new PlanError('The Purchase Indent tab has no "Indent No" / "Item Code" column.');
    const h = await txQueryOne<Record<string, unknown>>(
      q,
      `SELECT h.id, h.indent_no, to_char(h.indent_date, 'YYYY-MM-DD') AS indent_date, left(btrim(h.indent_time::text), 5) AS indent_time,
              h.status, h.created_by, h.financial_year, h.remarks, to_char(h.approved_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS approved_on,
              t.name AS type_name, d.name AS dept_name, cc.name AS cc_name,
              COALESCE(NULLIF(trim(h.requester_name), ''), ru.employee_name, rb.employee_name, cu.employee_name, '') AS requester
         FROM purchase_indent_headers h
         LEFT JOIN lookups t ON t.id = h.indent_type_id
         LEFT JOIN lookups d ON d.id = h.department_id
         LEFT JOIN lookups cc ON cc.id = h.cost_centre_id
         LEFT JOIN users ru ON ru.id = h.requester_user_id
         LEFT JOIN users rb ON rb.id = h.requested_by_user_id
         LEFT JOIN users cu ON cu.id = h.created_by
        WHERE h.id = $1`,
      [Number(e.record_key)],
    );
    const owned = await ownedRows(q, 'Purchase Indent', e.record_key);
    if (!h) {
      // Deleted in the ERP (a draft, or permanently): its rows stay, marked, and stay owned (never re-imported).
      keepOwned(p, grid, col('no'), col('status'), owned, e.record_label, DELETED_STATUS);
      p.notes.push(`indent ${e.record_label ?? e.record_key} no longer exists in the ERP${p.rows.length ? `: its ${p.rows.length} row(s) marked "${DELETED_STATUS}"` : ''}`);
      return p;
    }
    if (h.created_by == null || h.financial_year !== DOC_TABS_FY) {
      keepOwned(p, grid, col('no'), col('status'), owned, String(h.indent_no), null);
      p.notes.push(`indent ${String(h.indent_no)} is not an ERP indent of FY ${DOC_TABS_FY}: nothing written`);
      return p;
    }
    const status = String(h.status);
    const ident: DocIdentity = { date: date(h.indent_date as string) };
    if (status === 'DRAFT') {
      planDocLines(p, grid, { key: col('no'), item: col('item'), indent: -1, date: col('date'), status: col('status') },
        String(h.indent_no), [], owned, 'DRAFT', ident);
      return p;
    }
    const lines = await txQuery<Record<string, unknown>>(
      q,
      `WITH indent_items AS (
         SELECT DISTINCT item_id FROM purchase_indent_lines
          WHERE indent_id = $1 AND approval_status IS DISTINCT FROM 'REJECTED' AND item_id IS NOT NULL
       ),
       pending_by_item AS MATERIALIZED (
         SELECT b.item_id, COALESCE(SUM(b.open_pending_qty), 0) AS pending_grn_qty
           FROM v_po_line_balance b
          WHERE b.item_id IN (SELECT item_id FROM indent_items)
          GROUP BY b.item_id
       )
       SELECT l.line_no, COALESCE(i.item_code, l.item_code) AS item_code, l.item_description, COALESCE(l.approved_qty, l.indent_qty) AS qty,
              l.item_specification, l.remarks, l.approval_status, l.is_closed, u.code AS uom, g.name AS main_group,
              i.live_stock_qty,
              COALESCE(pbi.pending_grn_qty, 0) AS pending_grn_qty
         FROM purchase_indent_lines l
         LEFT JOIN items i ON i.id = l.item_id
         LEFT JOIN lookups u ON u.id = l.uom_id
         LEFT JOIN lookups g ON g.id = i.main_group_id
         LEFT JOIN pending_by_item pbi ON pbi.item_id = l.item_id
        WHERE l.indent_id = $1 AND l.approval_status IS DISTINCT FROM 'REJECTED'
        ORDER BY l.line_no, l.id`,
      [Number(e.record_key)],
    );
    const docNo = String(h.indent_no);
    const docLines: DocLine[] = lines.map((l) => {
      const pairs: Array<[keyof typeof PI_HEADERS, SheetCell]> = [
        ['no', text(docNo)], ['date', date(h.indent_date as string)], ['time', text(h.indent_time as string)],
        ['type', text(h.type_name as string)], ['item', text(l.item_code as string)], ['name', text(l.item_description as string)],
        ['qty', num(l.qty as string)], ['uom', text(l.uom as string)], ['spec', text(l.item_specification as string)],
        ['live', num((l.live_stock_qty as string) ?? '0')], ['pending', num(l.pending_grn_qty as string)],
        ['dept', text(h.dept_name as string)], ['cc', text(h.cc_name as string)], ['by', text(h.requester as string)],
        ['approval', text(l.approval_status as string)], ['approvedDate', date(h.approved_on as string)],
        ['remarks', text((l.remarks as string) || (h.remarks as string))], ['status', text(l.is_closed === true ? 'CLOSED' : status)],
        ['group', text(l.main_group as string)],
      ];
      return { item: String(l.item_code ?? ''), cells: pairs.map(([k, c]) => [k, col(k), c] as [string, number, SheetCell]).filter(([, c]) => c >= 0) };
    });
    planDocLines(p, grid, { key: col('no'), item: col('item'), indent: -1, date: col('date'), status: col('status') },
      docNo, docLines, owned, INDENT_LIVE.has(status) ? null : status, ident);
    return p;
  },
};

const PO_HEADERS = {
  indentNo: ['Indent No.', 'Indent No'], type: ['Indent Type'], date: ['Date'], time: ['Time'], no: ['PO No'], poType: ['PO Type'],
  item: ['Item Code'], name: ['Item Description'], spec: ['Item Specification'], indentQty: ['Indent Qty'], qty: ['PO Qty'],
  uom: ['UOM'], rate: ['Rate/pc'], disc: ['Discount %'], finalRate: ['Final Rate/pc'], amount: ['Amount'],
  supplier: ['Supplier Name'], gst: ['GST'], expected: ['Excpected Date', 'Expected Date'], status: ['Status'], terms: ['Payment Terms'],
} as const;

export const purchaseOrderPlanner: TabPlanner = {
  tab: 'Purchase Order',
  keyHeaders: [...PO_HEADERS.no],
  async plan(q, grid, e) {
    const p = emptyPlan();
    const col = (k: keyof typeof PO_HEADERS) => colOf(grid, [...PO_HEADERS[k]]);
    if (col('no') < 0 || col('item') < 0) throw new PlanError('The Purchase Order tab has no "PO No" / "Item Code" column.');
    const h = await txQueryOne<Record<string, unknown>>(
      q,
      `SELECT h.id, h.po_no, to_char(h.po_date, 'YYYY-MM-DD') AS po_date, left(btrim(h.po_time::text), 5) AS po_time, h.status,
              h.created_by, h.financial_year, h.payment_terms, to_char(h.delivery_date, 'YYYY-MM-DD') AS delivery_date,
              s.supplier_name, pt.name AS po_type_name, it.name AS indent_type_name
         FROM purchase_order_headers h
         LEFT JOIN suppliers s ON s.id = h.supplier_id
         LEFT JOIN lookups pt ON pt.id = h.po_type_id
         LEFT JOIN lookups it ON it.id = h.indent_type_id
        WHERE h.id = $1`,
      [Number(e.record_key)],
    );
    const owned = await ownedRows(q, 'Purchase Order', e.record_key);
    if (!h) {
      keepOwned(p, grid, col('no'), col('status'), owned, e.record_label, DELETED_STATUS);
      p.notes.push(`PO ${e.record_label ?? e.record_key} no longer exists in the ERP${p.rows.length ? `: its ${p.rows.length} row(s) marked "${DELETED_STATUS}"` : ''}`);
      return p;
    }
    if (h.created_by == null || h.financial_year !== DOC_TABS_FY) {
      keepOwned(p, grid, col('no'), col('status'), owned, String(h.po_no), null);
      p.notes.push(`PO ${String(h.po_no)} is not an ERP PO of FY ${DOC_TABS_FY}: nothing written`);
      return p;
    }
    const status = String(h.status);
    const ident: DocIdentity = { date: date(h.po_date as string), supplier: text(h.supplier_name as string), supplierCol: col('supplier') };
    const poCols = { key: col('no'), item: col('item'), indent: col('indentNo'), date: col('date'), status: col('status') };
    if (status === 'DRAFT') {
      planDocLines(p, grid, poCols, String(h.po_no), [], owned, 'DRAFT', ident);
      return p;
    }
    const lines = await txQuery<Record<string, unknown>>(
      q,
      `SELECT l.line_no, COALESCE(i.item_code, l.item_code) AS item_code, l.item_description, l.item_specification, l.po_qty, l.rate,
              l.discount_pct, l.final_rate, l.gst_pct, to_char(l.delivery_date, 'YYYY-MM-DD') AS delivery_date, u.code AS uom, l.is_closed,
              src.consumed_qty, ih.indent_no, ityp.name AS indent_type_name, COALESCE(il.approved_qty, il.indent_qty) AS indent_qty,
              (SELECT count(*) FROM po_indent_sources x WHERE x.po_line_id = l.id) AS n_sources
         FROM purchase_order_lines l
         LEFT JOIN items i ON i.id = l.item_id
         LEFT JOIN lookups u ON u.id = l.uom_id
         LEFT JOIN po_indent_sources src ON src.po_line_id = l.id
         LEFT JOIN purchase_indent_lines il ON il.id = src.indent_line_id
         LEFT JOIN purchase_indent_headers ih ON ih.id = src.indent_id
         LEFT JOIN lookups ityp ON ityp.id = ih.indent_type_id
        WHERE l.po_id = $1
        ORDER BY l.line_no, l.id, src.id`,
      [Number(e.record_key)],
    );
    const docNo = String(h.po_no);
    const docLines: DocLine[] = lines.map((l) => {
      // One row per indent the line draws on (as the FMS lists them): that indent's share of the PO quantity.
      const qty = Number(l.n_sources) > 1 && l.consumed_qty != null ? Number(l.consumed_qty) : Number(l.po_qty);
      const finalRate = l.final_rate != null ? Number(l.final_rate) : null;
      const typeName = (l.indent_type_name as string) || (h.indent_type_name as string) || '';
      const pairs: Array<[keyof typeof PO_HEADERS, SheetCell]> = [
        ['indentNo', text(l.indent_no as string)], ['type', text(typeName)], ['date', date(h.po_date as string)],
        ['time', text(h.po_time as string)], ['no', text(docNo)], ['poType', text((h.po_type_name as string) || typeName)],
        ['item', text(l.item_code as string)], ['name', text(l.item_description as string)], ['spec', text(l.item_specification as string)],
        ['indentQty', num(l.indent_qty as string)], ['qty', num(qty)], ['uom', text(l.uom as string)], ['rate', num(l.rate as string)],
        ['disc', Number(l.discount_pct ?? 0) > 0 ? percent(l.discount_pct as string) : text('')],
        ['finalRate', num(finalRate)], ['amount', num(finalRate === null ? null : Number((finalRate * qty).toFixed(2)))],
        ['supplier', text(h.supplier_name as string)], ['gst', percent(l.gst_pct as string)],
        ['expected', date((l.delivery_date as string) || (h.delivery_date as string))], ['status', text(l.is_closed === true ? 'CLOSED' : status)],
        ['terms', text(h.payment_terms as string)],
      ];
      return {
        item: String(l.item_code ?? ''), indentNo: String(l.indent_no ?? ''),
        cells: pairs.map(([k, c]) => [k, col(k), c] as [string, number, SheetCell]).filter(([, c]) => c >= 0),
      };
    });
    planDocLines(p, grid, poCols, docNo, docLines, owned, PO_LIVE.has(status) ? null : status, ident);
    return p;
  },
};

export const PLANNERS: Record<string, TabPlanner> = {
  [requisitionPlanner.tab]: requisitionPlanner,
  [itemMasterPlanner.tab]: itemMasterPlanner,
  [supplierMasterPlanner.tab]: supplierMasterPlanner,
  [costCenterPlanner.tab]: costCenterPlanner,
  [purchaseIndentPlanner.tab]: purchaseIndentPlanner,
  [purchaseOrderPlanner.tab]: purchaseOrderPlanner,
};
export const WRITEBACK_TABS = Object.keys(PLANNERS);
