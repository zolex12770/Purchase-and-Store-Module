/**
 * Authoritative live reconciliation for Purchase Orders and Indent Pending for PO against
 * Google Sheets ('Purchase Indent' and 'Purchase Order' tabs).
 *
 * Ensures every sheet-owned PO (`created_by IS NULL`) and every sheet-owned indent
 * (`created_by IS NULL`) matches the authoritative Google Sheets (removing stale
 * removed/replaced un-ordered indent lines, removing stale un-received PO lines, inserting
 * missing sheet lines, updating changed quantities cleanly, and rebalancing `po_indent_sources`
 * so repeated/consolidated PO quantities distribute cleanly across all open indent lines).
 *
 * Protected ERP-created documents (`created_by IS NOT NULL`), GRN receipts (`received_qty > 0`),
 * and the Google Sheets themselves are NEVER modified.
 */
import { query, txQuery, txQueryOne, withTransaction, type Queryable } from '../../db/index.js';
import { auditIn, SYSTEM_ACTOR, type AuditActor } from '../../core/audit.js';
import { parseNumericInput } from '../../domain/money.js';
import { recomputeIndentClosure, rebalanceOverConsumedIndentSources } from '../../domain/quantities.js';
import { verifySheetApproval, resolveUserByNameOrId } from '../../domain/indent-line-approval.js';
import {
  ensureLookup, findItem, loadLookupIndex, looksLikeUnit, parseSheetDate, parseSheetDateOrNull,
  readSheet, recomputePoStatuses, resolveColumns, resolveOrCreateItem, resolveSheetGstPct,
  resolveSheetRate, withImplicitColumns,
} from './engine.js';
import { resolvePoTaxType } from '../../domain/gst.js';
import { loadCompanySettings } from '../../domain/company.js';
import { chooseIndentFy, fyKey, planFinancialYears } from './fy-rules.js';
import { tryFinancialYearOf } from '../../domain/financial-year.js';

/** The FY a tab without any date column dates its documents in (the sync dates them today). */
const tryFyToday = () => tryFinancialYearOf(parseSheetDate(''));

const EPS = 0.0001;

interface MappingRow {
  sheet_name: string;
  target_entity: string;
  column_map: Array<{ field: string; headers?: string[]; header?: string; header_aliases?: string[] }>;
}

function asColumns(raw: unknown): Array<{ field: string; headers: string[] }> {
  if (!Array.isArray(raw)) return [];
  return raw.map((c: Record<string, unknown>) => ({
    field: String(c.field ?? ''),
    headers: Array.isArray(c.headers)
      ? c.headers.map(String)
      : Array.isArray(c.header_aliases)
        ? c.header_aliases.map(String)
        : [String(c.header ?? c.field ?? ''), ...(Array.isArray(c.aliases) ? c.aliases.map(String) : [])],
  }));
}

function cellOf(row: string[], idxMap: Map<string, number>, field: string): string {
  const idx = idxMap.get(field);
  return idx === undefined ? '' : (row[idx] ?? '').trim();
}

export interface PoIndentReconcileReport {
  sheetPoRows: number;
  sheetPoCount: number;
  sheetIndentRows: number;
  sheetIndentCount: number;
  poLinesAdded: number;
  poLinesUpdated: number;
  poLinesRemoved: number;
  indentLinesAdded: number;
  indentLinesUpdated: number;
  indentLinesRemoved: number;
  sourceGroupsRebalanced: number;
  sourceLinksWritten: number;
  indentsRecomputed: number;
  diagnostics: {
    pendingGroups: number;
    matchedPendingGroups: number;
    skippedIndentLinesEmpty: number;
    skippedPoLinesEmpty: number;
  };
  notes: string[];
}

export async function reconcileSheetPosAndIndents(
  actor: AuditActor = SYSTEM_ACTOR,
  reader: (sheetName: string) => Promise<string[][]> = readSheet,
): Promise<PoIndentReconcileReport> {
  const mappings = await query<MappingRow>(
    `SELECT sheet_name, target_entity, column_map
       FROM google_sheet_mappings
      WHERE target_entity IN ('purchase_indents', 'purchase_orders') AND is_enabled = TRUE`,
  );
  const indMap = mappings.find((m) => m.target_entity === 'purchase_indents');
  const poMap = mappings.find((m) => m.target_entity === 'purchase_orders');
  if (!indMap || !poMap) {
    throw new Error('Both purchase_indents and purchase_orders Google Sheet mappings must be enabled.');
  }

  const [indGrid, poGrid] = await Promise.all([
    reader(indMap.sheet_name),
    reader(poMap.sheet_name),
  ]);

  const indIdx = resolveColumns(indGrid[0] ?? [], withImplicitColumns('purchase_indents', asColumns(indMap.column_map)));
  const poIdx = resolveColumns(poGrid[0] ?? [], withImplicitColumns('purchase_orders', asColumns(poMap.column_map)));

  const report: PoIndentReconcileReport = {
    sheetPoRows: Math.max(0, poGrid.length - 1),
    sheetPoCount: 0,
    sheetIndentRows: Math.max(0, indGrid.length - 1),
    sheetIndentCount: 0,
    poLinesAdded: 0,
    poLinesUpdated: 0,
    poLinesRemoved: 0,
    indentLinesAdded: 0,
    indentLinesUpdated: 0,
    indentLinesRemoved: 0,
    sourceGroupsRebalanced: 0,
    sourceLinksWritten: 0,
    indentsRecomputed: 0,
    diagnostics: {
      pendingGroups: 0,
      matchedPendingGroups: 0,
      skippedIndentLinesEmpty: 0,
      skippedPoLinesEmpty: 0,
    },
    notes: [],
  };

  await withTransaction(async (tx) => {
    // p8: Indent / PO numbers restart every 1 April. Every sheet row belongs to (FY of its date,
    // number) (fy-rules.ts planFinancialYears, as the sync assigns it) and is compared with the
    // ERP document of THAT FY only; a PO row's indent is the one rule R1 picks.
    const erpFysOf = async (sql: string) => {
      const m = new Map<string, Set<string>>();
      for (const r of await txQuery<{ no: string; fy: string }>(tx, sql)) {
        const s = m.get(r.no) ?? new Set<string>();
        s.add(r.fy);
        m.set(r.no, s);
      }
      return m;
    };
    const erpPoFys = await erpFysOf('SELECT upper(po_no) AS no, financial_year AS fy FROM purchase_order_headers');
    const erpIndFys = await erpFysOf('SELECT upper(indent_no) AS no, financial_year AS fy FROM purchase_indent_headers');
    const dateOf = (row: string[], idx: Map<string, number>) => parseSheetDateOrNull(cellOf(row, idx, 'date') || cellOf(row, idx, 'source_date'));
    const noDate = (idx: Map<string, number>) => (!idx.has('date') && !idx.has('source_date') ? tryFyToday() : null);
    const poPlan = planFinancialYears(poGrid.slice(1).map((row) => ({ no: cellOf(row, poIdx, 'po_no').toUpperCase(), date: dateOf(row, poIdx) })), erpPoFys, noDate(poIdx));
    const indPlan = planFinancialYears(indGrid.slice(1).map((row) => ({ no: cellOf(row, indIdx, 'indent_no').toUpperCase(), date: dateOf(row, indIdx) })), erpIndFys, noDate(indIdx));
    // Rule R1 over every ERP indent line: upper(indent no) -> lines with FY, date, status, item.
    const indentLinesByNo = new Map<string, Array<{ fy: string; date: string; status: string; itemId: number | null; code: string }>>();
    for (const r of await txQuery<{ no: string; fy: string; date: string; status: string; item_id: number | null; item_code: string }>(
      tx,
      `SELECT upper(h.indent_no) AS no, h.financial_year AS fy, to_char(h.indent_date, 'YYYY-MM-DD') AS date, h.status, l.item_id, l.item_code
         FROM purchase_indent_headers h JOIN purchase_indent_lines l ON l.indent_id = h.id`,
    )) {
      const list = indentLinesByNo.get(r.no) ?? [];
      list.push({ fy: r.fy, date: r.date, status: r.status, itemId: r.item_id == null ? null : Number(r.item_id), code: r.item_code.toUpperCase() });
      indentLinesByNo.set(r.no, list);
    }
    const indentFyOf = (indentNo: string, itemId: number | null, itemCode: string, poFy: string | null, poDate: string | null): string | null => {
      const cands = (indentLinesByNo.get(indentNo) ?? []).filter((c) => (itemId !== null && c.itemId === itemId) || c.code === itemCode.toUpperCase());
      const choice = chooseIndentFy(cands.map((c) => ({ fy: c.fy, indentDate: c.date, status: c.status })), poFy, poDate);
      return 'fy' in choice ? choice.fy : null;
    };

    const itemCache = new Map<string, { id: number; item_code: string; item_description: string } | null>();
    const lookupItem = async (code: string, desc: string) => {
      const k = `${code.toUpperCase()}|${desc.toLowerCase()}`;
      if (itemCache.has(k)) return itemCache.get(k)!;
      const found = await findItem(tx, code, desc || code);
      itemCache.set(k, found);
      return found;
    };

    // 1. Parse Sheet 'Purchase Order' rows grouped by PO and by (Indent, ItemKey)
    interface PoSheetEntry {
      rowNum: number;
      poNo: string;
      /** p8: the PO's FY (its row date) and the FY of the indent it names (rule R1; else the PO's). */
      poFy: string | null;
      indentFy: string | null;
      indentNo: string;
      itemCode: string;
      itemDesc: string;
      itemId: number | null;
      itemKey: string;
      qty: number;
      rate: number;
      hasRate: boolean;
      discountPct: number;
      uom: string;
      gstPct: number | null;
      poType: string;
      spec: string;
      poDate: string | null;
      deliveryDate: string | null;
    }
    const sheetPos = new Map<string, PoSheetEntry[]>();
    const sheetPoByIndentItem = new Map<string, PoSheetEntry[]>();
    const sheetPoByIndentCode = new Map<string, PoSheetEntry[]>();

    for (let r = 1; r < poGrid.length; r++) {
      const row = poGrid[r]!;
      const poNo = cellOf(row, poIdx, 'po_no').toUpperCase();
      const indentNo = cellOf(row, poIdx, 'indent_no').toUpperCase();
      const itemCode = cellOf(row, poIdx, 'item_code');
      const itemDesc = cellOf(row, poIdx, 'item_description');
      const qtyRaw = parseNumericInput(cellOf(row, poIdx, 'po_qty'));
      if (!poNo || !itemCode || qtyRaw === null || Number(qtyRaw) <= 0) continue;
      const poFy = poPlan.fy[r - 1] ?? null;
      if (!poFy) { report.notes.push(`PO ${poNo} row ${r + 1}: no financial year (blank date); not reconciled.`); continue; }
      const item = await lookupItem(itemCode, itemDesc || itemCode);
      const itemKey = item ? `ID:${item.id}` : `CD:${itemCode.toUpperCase()}`;
      const rowPoDate = poPlan.bucketDate.get(fyKey(poFy, poNo)) ?? null;
      const indentFy = indentNo ? (indentFyOf(indentNo, item ? Number(item.id) : null, itemCode, poFy, rowPoDate) ?? poFy) : null;
      const { rate: resolvedRate, discountPct } = resolveSheetRate(
        cellOf(row, poIdx, 'rate'), cellOf(row, poIdx, 'final_rate'), cellOf(row, poIdx, 'discount_pct'),
      );
      const gstPct = resolveSheetGstPct(cellOf(row, poIdx, 'gst'), cellOf(row, poIdx, 'cgst'), cellOf(row, poIdx, 'sgst'));
      const entry: PoSheetEntry = {
        rowNum: r + 1,
        poNo,
        poFy,
        indentFy,
        indentNo,
        itemCode,
        itemDesc: itemDesc || itemCode,
        itemId: item ? Number(item.id) : null,
        itemKey,
        qty: Number(qtyRaw),
        rate: resolvedRate ?? 0,
        hasRate: resolvedRate !== null,
        discountPct,
        uom: cellOf(row, poIdx, 'uom'),
        gstPct,
        poType: cellOf(row, poIdx, 'po_type') || cellOf(row, poIdx, 'indent_type'),
        spec: cellOf(row, poIdx, 'item_specification'),
        poDate: parseSheetDate(cellOf(row, poIdx, 'date') || cellOf(row, poIdx, 'source_date')),
        deliveryDate: cellOf(row, poIdx, 'delivery_date') || cellOf(row, poIdx, 'expected_date')
          ? parseSheetDate(cellOf(row, poIdx, 'delivery_date') || cellOf(row, poIdx, 'expected_date'))
          : null,
      };
      const arr = sheetPos.get(fyKey(poFy, poNo)) ?? [];
      arr.push(entry);
      sheetPos.set(fyKey(poFy, poNo), arr);
      if (indentNo) {
        const ik = `${fyKey(indentFy, indentNo)}|${itemKey}`;
        const ia = sheetPoByIndentItem.get(ik) ?? [];
        ia.push(entry);
        sheetPoByIndentItem.set(ik, ia);
        const ck = `${fyKey(indentFy, indentNo)}|${itemCode.toUpperCase()}`;
        const ca = sheetPoByIndentCode.get(ck) ?? [];
        ca.push(entry);
        sheetPoByIndentCode.set(ck, ca);
      }
    }
    report.sheetPoCount = sheetPos.size;

    // 2. Parse Sheet 'Purchase Indent' rows grouped by Indent
    interface IndSheetEntry {
      rowNum: number;
      indentNo: string;
      itemCode: string;
      itemDesc: string;
      itemId: number | null;
      itemKey: string;
      qty: number;
      spec: string;
      remarks: string;
      approvalRaw: string;
      approvedDateRaw: string;
      statusRaw: string;
      requestedBy: string;
    }
    const sheetInds = new Map<string, IndSheetEntry[]>();
    for (let r = 1; r < indGrid.length; r++) {
      const row = indGrid[r]!;
      const indentNo = cellOf(row, indIdx, 'indent_no').toUpperCase();
      const itemCode = cellOf(row, indIdx, 'item_code');
      const itemDesc = cellOf(row, indIdx, 'item_description');
      const qtyRaw = parseNumericInput(cellOf(row, indIdx, 'indent_qty'));
      if (!indentNo || !itemCode || qtyRaw === null || Number(qtyRaw) <= 0) continue;
      const indFy = indPlan.fy[r - 1] ?? null;
      if (!indFy) { report.notes.push(`Indent ${indentNo} row ${r + 1}: no financial year (blank date); not reconciled.`); continue; }
      const item = await lookupItem(itemCode, itemDesc || itemCode);
      const itemKey = item ? `ID:${item.id}` : `CD:${itemCode.toUpperCase()}`;
      const entry: IndSheetEntry = {
        rowNum: r + 1,
        indentNo,
        itemCode,
        itemDesc: itemDesc || itemCode,
        itemId: item ? Number(item.id) : null,
        itemKey,
        qty: Number(qtyRaw),
        spec: cellOf(row, indIdx, 'item_specification'),
        remarks: cellOf(row, indIdx, 'remarks'),
        approvalRaw: cellOf(row, indIdx, 'indent_approval'),
        approvedDateRaw: cellOf(row, indIdx, 'approved_date'),
        statusRaw: cellOf(row, indIdx, 'status'),
        requestedBy: cellOf(row, indIdx, 'requested_by'),
      };
      const arr = sheetInds.get(fyKey(indFy, indentNo)) ?? [];
      arr.push(entry);
      sheetInds.set(fyKey(indFy, indentNo), arr);
    }
    report.sheetIndentCount = sheetInds.size;

    const touchedPoIds = new Set<number>();
    const touchedIndentIds = new Set<number>();
    const unlinkedRepairs: Array<{ indentId: number; itemId: number | null; itemCode: string }> = [];

    const lookups = await loadLookupIndex(tx);
    const companyGst = (await loadCompanySettings(tx)).gstNo;
    const agreeValue = <T extends string | number>(vals: T[]): T | null => {
      const s = new Map(vals.map((v) => [String(v).toUpperCase(), v]));
      return s.size === 1 ? [...s.values()][0]! : null;
    };

    // 3. Reconcile Sheet-owned PO lines (`created_by IS NULL`, `status <> 'CANCELLED'`)
    const erpPos = await txQuery<{
      id: number; po_no: string; status: string; created_by: number | null; financial_year: string;
      tax_type: string | null; supplier_gst: string | null;
    }>(
      tx,
      `SELECT h.id, h.po_no, h.status, h.created_by, h.financial_year, h.tax_type,
              COALESCE(s.gst_no, '') AS supplier_gst
         FROM purchase_order_headers h
         LEFT JOIN suppliers s ON s.id = h.supplier_id
        WHERE h.created_by IS NULL AND h.status <> 'CANCELLED'`,
    );
    /**
     * p8: a header (N, FY a) while the sheet also lists N in an FY b the ERP does not hold: the
     * two years' documents were merged before p8 (the sync reports FY_SPLIT_REQUIRED). Reconciling
     * it with its own FY's rows would delete or move the other year's lines: left to the FY split tool.
     */
    const splitPending = (no: string, fy: string, plan: typeof poPlan, erpFys: Map<string, Set<string>>) =>
      [...(plan.fysOfNo.get(no) ?? [])].some((f) => f !== fy && !(erpFys.get(no)?.has(f)));
    for (const po of erpPos) {
      const sRows = sheetPos.get(fyKey(po.financial_year, po.po_no.toUpperCase()));
      if (!sRows || sRows.length === 0) continue;
      if (splitPending(po.po_no.toUpperCase(), po.financial_year, poPlan, erpPoFys)) {
        report.notes.push(`PO ${po.po_no} (FY ${po.financial_year}): the sheet also lists it in a financial year the ERP does not hold; left for the FY split tool.`);
        continue;
      }
      if (po.tax_type === null && po.supplier_gst && companyGst) {
        const tax = resolvePoTaxType(po.supplier_gst, companyGst);
        if (tax.taxType) {
          await tx.query(
            `UPDATE purchase_order_headers
                SET tax_type = $2, supplier_state_code = $3, place_of_supply_state_code = $4, updated_at = now()
              WHERE id = $1 AND tax_type IS NULL`,
            [po.id, tax.taxType, tax.supplierStateCode, tax.placeOfSupplyStateCode],
          );
          touchedPoIds.add(Number(po.id));
        }
      }
      const erpLines = await txQuery<{
        id: number; line_no: number; item_id: number | null; item_code: string; po_qty: string;
        rate: string; discount_pct: string; uom_id: number | null; gst_pct: string; is_closed: boolean; received_qty: string;
        grn_referenced: boolean;
      }>(
        tx,
        `SELECT l.id, l.line_no, l.item_id, l.item_code, l.po_qty::text, l.rate::text,
                l.discount_pct::text, l.uom_id, l.gst_pct::text, l.is_closed,
                COALESCE((SELECT SUM(gl.grn_qty) FROM grn_lines gl JOIN grn_headers gh ON gh.id = gl.grn_id
                           WHERE gl.po_line_id = l.id AND gh.status <> 'CANCELLED'), 0)::text AS received_qty,
                -- any GRN line naming it (a cancelled GRN's, or one an amendment removed: migration 147)
                -- holds it by FK (RESTRICT): such a line is never deleted here
                EXISTS (SELECT 1 FROM grn_lines gl WHERE gl.po_line_id = l.id) AS grn_referenced
           FROM purchase_order_lines l
          WHERE l.po_id = $1
          ORDER BY l.line_no, l.id`,
        [po.id],
      );

      // Group sheet rows by canonical item key
      const sheetByItem = new Map<string, { entries: PoSheetEntry[]; totalQty: number }>();
      for (const sr of sRows) {
        const g = sheetByItem.get(sr.itemKey) ?? { entries: [], totalQty: 0 };
        g.entries.push(sr);
        g.totalQty += sr.qty;
        sheetByItem.set(sr.itemKey, g);
      }

      // Group ERP lines by canonical item key
      const erpByItem = new Map<string, typeof erpLines>();
      for (const el of erpLines) {
        const k = el.item_id != null ? `ID:${el.item_id}` : `CD:${el.item_code.toUpperCase()}`;
        const arr = erpByItem.get(k) ?? [];
        arr.push(el);
        erpByItem.set(k, arr);
      }

      // Remove un-received stale lines whose item is NO LONGER in Sheet PO
      for (const [k, lines] of erpByItem) {
        if (sheetByItem.has(k)) continue;
        for (const el of lines) {
          if (Number(el.received_qty) > EPS) continue; // never touch lines with GRN receipts
          if (el.grn_referenced) {
            report.notes.push(`PO ${po.po_no}: kept line ${el.item_code} (not in sheet): a cancelled or amended GRN line still names it.`);
            continue;
          }
          const srcIndents = await txQuery<{ indent_id: number }>(
            tx, 'SELECT DISTINCT indent_id FROM po_indent_sources WHERE po_line_id = $1', [el.id],
          );
          for (const si of srcIndents) touchedIndentIds.add(Number(si.indent_id));
          await tx.query('DELETE FROM po_indent_sources WHERE po_line_id = $1', [el.id]);
          await tx.query('DELETE FROM purchase_order_lines WHERE id = $1', [el.id]);
          report.poLinesRemoved += 1;
          touchedPoIds.add(Number(po.id));
          report.notes.push(`PO ${po.po_no}: removed stale un-received line ${el.item_code} (${Number(el.po_qty)}) not in sheet.`);
        }
      }

      // Add missing items, adjust over/under-imported PO qty, and align UOM/GST/rate on open sheet-owned POs
      for (const [, sGroup] of sheetByItem) {
        const eLines = erpByItem.get(sGroup.entries[0]!.itemKey) ?? [];
        const erpTotal = eLines.reduce((sum, l) => sum + Number(l.po_qty), 0);
        const sheetTotal = Number(sGroup.totalQty.toFixed(4));
        const sample = sGroup.entries[0]!;
        const groupUomRaw = agreeValue(sGroup.entries.map((e) => e.uom).filter((u) => looksLikeUnit(u)));
        const groupUomId = groupUomRaw ? await ensureLookup(tx, lookups, 'UOM', groupUomRaw) : null;
        const groupRate = agreeValue(sGroup.entries.filter((e) => e.hasRate).map((e) => e.rate));
        const groupDisc = agreeValue(sGroup.entries.filter((e) => e.discountPct > 0).map((e) => e.discountPct));
        const groupGst = agreeValue(sGroup.entries.map((e) => e.gstPct).filter((g): g is number => g !== null));

        if (eLines.length === 0) {
          const resolved = await resolveOrCreateItem(tx, sample.itemCode, sample.itemDesc, groupUomId);
          const itemMeta = await txQueryOne<{ uom_id: number | null; gst_rate: string | null }>(
            tx, 'SELECT uom_id, gst_rate FROM items WHERE id = $1', [resolved.id],
          );
          const effectiveUomId = groupUomId ?? itemMeta?.uom_id ?? null;
          const gstPct = groupGst ?? (itemMeta?.gst_rate != null && Number(itemMeta.gst_rate) > 0 ? Number(itemMeta.gst_rate) : 0);
          const gstSource = groupGst !== null ? 'MANUAL' : gstPct > 0 ? 'ITEM_MASTER' : null;
          const nextNo = ((await txQueryOne<{ n: number }>(
            tx, 'SELECT COALESCE(MAX(line_no), 0) + 1 AS n FROM purchase_order_lines WHERE po_id = $1', [po.id],
          ))?.n) ?? 1;
          await tx.query(
            `INSERT INTO purchase_order_lines
               (po_id, line_no, item_id, item_code, item_description, po_qty, uom_id, rate, discount_pct, gst_pct, gst_source, item_specification, delivery_date)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
            [
              po.id, nextNo, resolved.id, resolved.itemCode, resolved.itemDescription,
              sheetTotal, effectiveUomId, groupRate ?? sample.rate, groupDisc ?? sample.discountPct,
              gstPct, gstSource, sample.spec, sample.deliveryDate,
            ],
          );
          report.poLinesAdded += 1;
          touchedPoIds.add(Number(po.id));
          report.notes.push(`PO ${po.po_no}: added missing sheet item ${resolved.itemCode} (${sheetTotal}).`);
        } else {
          let lineQtyChanged = false;
          if (sheetTotal > erpTotal + EPS) {
            // Skip integer rounding differences (sheet display rounded fractional kg)
            if (!(Math.abs(erpTotal - sheetTotal) < 1 && Number.isInteger(sheetTotal) && !Number.isInteger(erpTotal))) {
              const openLine = eLines.find((l) => !l.is_closed);
              if (openLine) {
                const delta = Number((sheetTotal - erpTotal).toFixed(4));
                const nextQty = Number((Number(openLine.po_qty) + delta).toFixed(4));
                await tx.query('UPDATE purchase_order_lines SET po_qty = $2, updated_at = now() WHERE id = $1', [openLine.id, nextQty]);
                report.poLinesUpdated += 1;
                touchedPoIds.add(Number(po.id));
                lineQtyChanged = true;
                report.notes.push(`PO ${po.po_no}: raised ${openLine.item_code} from ${Number(openLine.po_qty)} to ${nextQty} (sheet total ${sheetTotal}).`);
              }
            }
          } else if (sheetTotal < erpTotal - EPS) {
            const totalReceived = eLines.reduce((sum, l) => sum + Number(l.received_qty), 0);
            if (totalReceived <= sheetTotal + EPS && eLines.every((l) => !l.is_closed)) {
              let excess = Number((erpTotal - sheetTotal).toFixed(4));
              for (let idx = eLines.length - 1; idx >= 0 && excess > EPS; idx--) {
                const el = eLines[idx]!;
                const curQty = Number(el.po_qty);
                const minKeep = Number(el.received_qty);
                const maxDrop = Math.max(0, curQty - minKeep);
                const drop = Math.min(excess, maxDrop);
                if (drop <= EPS) continue;
                const nextQty = Number((curQty - drop).toFixed(4));
                // A line a GRN line still names (FK RESTRICT) cannot be deleted, nor its qty set to 0.
                if (nextQty <= EPS && el.grn_referenced) continue;
                const srcs = await txQuery<{ indent_id: number }>(
                  tx, 'SELECT DISTINCT indent_id FROM po_indent_sources WHERE po_line_id = $1', [el.id],
                );
                for (const s of srcs) {
                  touchedIndentIds.add(Number(s.indent_id));
                  unlinkedRepairs.push({ indentId: Number(s.indent_id), itemId: el.item_id != null ? Number(el.item_id) : null, itemCode: el.item_code });
                }
                await tx.query('DELETE FROM po_indent_sources WHERE po_line_id = $1', [el.id]);
                if (nextQty <= EPS && minKeep <= EPS && eLines.length > 1) {
                  await tx.query('DELETE FROM purchase_order_lines WHERE id = $1', [el.id]);
                  report.poLinesRemoved += 1;
                } else {
                  await tx.query('UPDATE purchase_order_lines SET po_qty = $2, updated_at = now() WHERE id = $1', [el.id, nextQty]);
                  report.poLinesUpdated += 1;
                }
                excess = Number((excess - drop).toFixed(4));
                lineQtyChanged = true;
              }
              if (lineQtyChanged) {
                touchedPoIds.add(Number(po.id));
                report.notes.push(`PO ${po.po_no}: aligned ${sample.itemCode} qty ${erpTotal} -> ${sheetTotal} (sheet total).`);
              }
            }
          }
          // Align UOM, GST %, and missing rate on open lines
          for (const el of eLines) {
            if (el.is_closed) continue;
            const nextUom = groupUomId !== null && Number(groupUomId) !== Number(el.uom_id ?? 0) ? groupUomId : null;
            const nextGst = groupGst !== null && Math.abs(Number(el.gst_pct ?? 0) - groupGst) > 0.005 ? groupGst : null;
            const nextRate = groupRate !== null && groupRate > 0 && Number(el.rate) === 0 ? groupRate : null;
            const nextDisc = groupDisc !== null && Math.abs(Number(el.discount_pct ?? 0) - groupDisc) > 0.0005 ? groupDisc : null;
            if (nextUom === null && nextGst === null && nextRate === null && nextDisc === null) continue;
            await tx.query(
              `UPDATE purchase_order_lines
                  SET uom_id = COALESCE($2, uom_id),
                      gst_pct = COALESCE($3, gst_pct),
                      gst_source = CASE WHEN $3 IS NOT NULL THEN 'MANUAL' ELSE gst_source END,
                      rate = COALESCE($4, rate),
                      discount_pct = COALESCE($5, discount_pct),
                      updated_at = now()
                WHERE id = $1`,
              [el.id, nextUom, nextGst, nextRate, nextDisc],
            );
            if (!lineQtyChanged) report.poLinesUpdated += 1;
            touchedPoIds.add(Number(po.id));
          }
        }
      }
    }

    // 4. Reconcile Sheet-owned Indents (`created_by IS NULL`, `status <> 'CANCELLED'`)
    const erpInds = await txQuery<{
      id: number; indent_no: string; indent_date: string; status: string; department_id: number | null; cost_centre_id: number | null;
      requester_user_id: number | null; created_by: number | null; financial_year: string;
    }>(
      tx,
      `SELECT id, indent_no, indent_date::text AS indent_date, status, department_id, cost_centre_id,
              requester_user_id, created_by, financial_year
         FROM purchase_indent_headers
        WHERE created_by IS NULL AND status <> 'CANCELLED'`,
    );
    for (const ih of erpInds) {
      const sRows = sheetInds.get(fyKey(ih.financial_year, ih.indent_no.toUpperCase()));
      if (!sRows || sRows.length === 0) continue;
      if (splitPending(ih.indent_no.toUpperCase(), ih.financial_year, indPlan, erpIndFys)) {
        report.notes.push(`Indent ${ih.indent_no} (FY ${ih.financial_year}): the sheet also lists it in a financial year the ERP does not hold; left for the FY split tool.`);
        continue;
      }

      const eLines = await txQuery<{
        id: number; line_no: number; item_id: number | null; item_code: string; indent_qty: string;
        approved_qty: string | null; approval_status: string; is_closed: boolean; ordered_qty: string;
        approval_decided_by: number | null; approval_decided_at: string | null; approval_authority: string | null; approval_source: string | null;
      }>(
        tx,
        `SELECT l.id, l.line_no, l.item_id, l.item_code, l.indent_qty::text, l.approved_qty::text,
                l.approval_status, l.is_closed,
                l.approval_decided_by, l.approval_decided_at::text AS approval_decided_at,
                l.approval_authority, l.approval_source,
                COALESCE((SELECT SUM(pis.consumed_qty)
                            FROM po_indent_sources pis
                            JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
                            JOIN purchase_order_headers poh ON poh.id = pol.po_id
                           WHERE pis.indent_line_id = l.id AND poh.status <> 'CANCELLED'), 0)::text AS ordered_qty
           FROM purchase_indent_lines l
          WHERE l.indent_id = $1
          ORDER BY l.line_no, l.id`,
        [ih.id],
      );

      // 1-to-1 match sheet rows against ERP lines by canonical item key (exact qty first, then any)
      const unmatchedSheet = [...sRows];
      const unmatchedErp: typeof eLines = [];
      const qtyUpdates: Array<{ line: (typeof eLines)[number]; sheetQty: number }> = [];

      // Pass A: exact canonicalKey + exact qty
      const remainingErpA: typeof eLines = [];
      for (const el of eLines) {
        const k = el.item_id != null ? `ID:${el.item_id}` : `CD:${el.item_code.toUpperCase()}`;
        const idx = unmatchedSheet.findIndex((sr) => sr.itemKey === k && Math.abs(sr.qty - Number(el.indent_qty)) <= EPS);
        if (idx >= 0) {
          unmatchedSheet.splice(idx, 1);
        } else {
          remainingErpA.push(el);
        }
      }
      // Pass B: same canonicalKey, different qty
      for (const el of remainingErpA) {
        const k = el.item_id != null ? `ID:${el.item_id}` : `CD:${el.item_code.toUpperCase()}`;
        const idx = unmatchedSheet.findIndex((sr) => sr.itemKey === k);
        if (idx >= 0) {
          const sr = unmatchedSheet.splice(idx, 1)[0]!;
          qtyUpdates.push({ line: el, sheetQty: sr.qty });
        } else {
          unmatchedErp.push(el);
        }
      }

      // Apply quantity corrections (e.g., ZI/RM/0005 300 -> 150) when safe against active PO/GRN
      for (const upd of qtyUpdates) {
        if (upd.line.is_closed) continue;
        if (upd.sheetQty + EPS >= Number(upd.line.ordered_qty)) {
          await tx.query(
            `UPDATE purchase_indent_lines
                SET indent_qty = $2::numeric,
                    approved_qty = CASE
                      WHEN approved_qty IS NOT NULL THEN $2::numeric
                      ELSE NULL
                    END,
                    updated_at = now()
              WHERE id = $1`,
            [upd.line.id, upd.sheetQty],
          );
          report.indentLinesUpdated += 1;
          touchedIndentIds.add(Number(ih.id));
          report.notes.push(`Indent ${ih.indent_no}: updated ${upd.line.item_code} qty ${Number(upd.line.indent_qty)} -> ${upd.sheetQty}.`);
        }
      }

      // Remove un-ordered ghost indent lines no longer present in Sheet 'Purchase Indent'
      for (const el of unmatchedErp) {
        if (Number(el.ordered_qty) > EPS) continue;
        await tx.query('DELETE FROM po_indent_sources WHERE indent_line_id = $1', [el.id]);
        await tx.query('DELETE FROM indent_line_approvals WHERE indent_line_id = $1', [el.id]);
        await tx.query('DELETE FROM purchase_indent_lines WHERE id = $1', [el.id]);
        report.indentLinesRemoved += 1;
        touchedIndentIds.add(Number(ih.id));
        report.notes.push(`Indent ${ih.indent_no}: removed stale un-ordered line ${el.item_code} (${Number(el.indent_qty)}) absent from sheet.`);
      }

      // Insert missing Sheet indent lines (e.g., BM449 on ZI/SS/1090, AD009 on ZI/CG/0113)
      for (const sr of unmatchedSheet) {
        const resolved = await resolveOrCreateItem(tx, sr.itemCode, sr.itemDesc, null);
        const nextNo = ((await txQueryOne<{ n: number }>(
          tx, 'SELECT COALESCE(MAX(line_no), 0) + 1 AS n FROM purchase_indent_lines WHERE indent_id = $1', [ih.id],
        ))?.n) ?? 1;
        const sheetAppr = await verifySheetApproval(tx, {
          approval: sr.approvalRaw,
          approvedDate: sr.approvedDateRaw,
          indentDate: String(ih.indent_date).slice(0, 10),
          departmentId: ih.department_id,
          requesterUserId: ih.requester_user_id,
        });
        const approvedSibling = eLines.find((x) => x.approval_status === 'APPROVED');
        const inheritApproved = !sheetAppr.verified && (ih.status === 'APPROVED' || Boolean(approvedSibling));
        const approved = sheetAppr.verified || inheritApproved;
        const approverId = sheetAppr.verified ? sheetAppr.userId : (approvedSibling?.approval_decided_by ?? null);
        const approverName = sheetAppr.verified ? sheetAppr.name : 'Sheet Approved';
        const decidedAt = sheetAppr.verified ? sheetAppr.decidedAt : (approvedSibling?.approval_decided_at ?? new Date().toISOString());
        const authority = sheetAppr.verified ? sheetAppr.authority : (approvedSibling?.approval_authority ?? 'DEPARTMENT_HOD');
        const approvalSource = sheetAppr.verified ? 'SHEET_VERIFIED' : (approved ? (approvedSibling?.approval_source ?? 'SHEET_VERIFIED') : 'SHEET_IMPORT_UNVERIFIED');

        const ins = await txQueryOne<{ id: number }>(
          tx,
          `INSERT INTO purchase_indent_lines
             (indent_id, line_no, item_id, item_code, item_description, indent_qty,
              item_specification, department_id, cost_centre_id, remarks,
              approval_status, approved_qty, approval_decided_by, approval_decided_at,
              approval_reason, approval_authority, approval_source)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
           RETURNING id`,
          [
            ih.id, nextNo, resolved.id, resolved.itemCode, resolved.itemDescription, sr.qty,
            sr.spec, ih.department_id, ih.cost_centre_id, sr.remarks,
            approved ? 'APPROVED' : 'PENDING_HOD',
            approved ? sr.qty : null,
            approverId,
            decidedAt,
            approved ? `Sheet reconciled approval (${approverName})` : sheetAppr.reason,
            approved ? authority : null,
            approvalSource,
          ],
        );
        await tx.query(
          `INSERT INTO indent_line_approvals
             (indent_line_id, indent_id, action, from_state, to_state, qty, reason, actor_user_id, authority, source)
           VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, 'GOOGLE_SYNC')`,
          [
            ins!.id, ih.id, approved ? 'APPROVE' : 'MARK_PENDING',
            approved ? 'APPROVED' : 'PENDING_HOD', sr.qty,
            approved ? `Sheet reconciled (${approverName})` : sheetAppr.reason,
            approverId, approved ? authority : null,
          ],
        );
        report.indentLinesAdded += 1;
        touchedIndentIds.add(Number(ih.id));
        report.notes.push(`Indent ${ih.indent_no}: added missing sheet line ${resolved.itemCode} (${sr.qty}).`);
      }

      // Backfill requester if missing on header
      const reqBy = sRows.find((r) => r.requestedBy)?.requestedBy;
      if (reqBy) {
        const u = await resolveUserByNameOrId(tx, reqBy);
        await tx.query(
          `UPDATE purchase_indent_headers
              SET requester_name = COALESCE(NULLIF(requester_name, ''), $2::text),
                  requester_user_id = COALESCE(requester_user_id, $3::bigint)
            WHERE id = $1`,
          [ih.id, reqBy, u?.id ?? null],
        );
      }
    }

    // 5. Rebalance & Relink ALL `(indentNo, item)` covered by Sheet 'Purchase Order'
    //    whenever any indent line currently shows `pending_po_qty > 0` OR any Sheet PO lacks a link.
    const currentPendingGroups = await txQuery<{
      indent_id: number; indent_no: string; indent_fy: string; item_id: number | null; item_code: string;
    }>(
      tx,
      `SELECT DISTINCT v.indent_id, v.indent_no, h.financial_year AS indent_fy, l.item_id, v.item_code
         FROM v_indent_line_balance v
         JOIN purchase_indent_lines l ON l.id = v.indent_line_id
         JOIN purchase_indent_headers h ON h.id = v.indent_id
        WHERE v.pending_po_qty > 0 AND NOT v.is_closed AND v.approval_state <> 'REJECTED'`,
    );
    report.diagnostics.pendingGroups = currentPendingGroups.length;

    // p8: keyed '<indent FY>|<INDENT NO>|<item>' (fyKey): a group is ONE FY's indent.
    const repairs = new Map<string, { indentNo: string; indentFy: string; itemId: number | null; itemCode: string; sheetEntries: PoSheetEntry[] }>();
    for (const g of currentPendingGroups) {
      const indUpper = fyKey(g.indent_fy, g.indent_no.toUpperCase());
      const codeUpper = g.item_code.toUpperCase();
      const ik = `${indUpper}|${g.item_id != null ? `ID:${g.item_id}` : `CD:${codeUpper}`}`;
      const ck = `${indUpper}|${codeUpper}`;
      const matched = sheetPoByIndentItem.get(ik) ?? sheetPoByIndentCode.get(ck);
      if (matched && matched.length > 0) {
        report.diagnostics.matchedPendingGroups += 1;
        const rk = `${indUpper}|${g.item_id != null ? `ID:${g.item_id}` : `CD:${codeUpper}`}`;
        repairs.set(rk, {
          indentNo: g.indent_no.toUpperCase(), indentFy: g.indent_fy,
          itemId: g.item_id != null ? Number(g.item_id) : matched[0]!.itemId, itemCode: g.item_code, sheetEntries: matched,
        });
      }
    }
    // Also detect any Sheet PO row whose (indent, item) has ZERO po_indent_sources link on that PO
    const existingLinks = await txQuery<{ po_no: string; po_fy: string; indent_no: string; indent_fy: string; item_id: number | null; item_code: string }>(
      tx,
      `SELECT DISTINCT poh.po_no, poh.financial_year AS po_fy, ih.indent_no, ih.financial_year AS indent_fy, pol.item_id, pol.item_code
         FROM po_indent_sources pis
         JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
         JOIN purchase_order_headers poh ON poh.id = pol.po_id
         JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
        WHERE poh.status <> 'CANCELLED'`,
    );
    const linkedTriple = new Set(
      existingLinks.map((x) => `${fyKey(x.po_fy, x.po_no.toUpperCase())}|${fyKey(x.indent_fy, x.indent_no.toUpperCase())}|${x.item_id != null ? `ID:${x.item_id}` : `CD:${x.item_code.toUpperCase()}`}`),
    );
    for (const [ik, rows] of sheetPoByIndentItem) {
      for (const sr of rows) {
        if (!linkedTriple.has(`${fyKey(sr.poFy, sr.poNo)}|${ik}`) && !repairs.has(ik)) {
          repairs.set(ik, { indentNo: sr.indentNo, indentFy: sr.indentFy ?? '', itemId: sr.itemId, itemCode: sr.itemCode, sheetEntries: rows });
        }
      }
    }

    for (const { indentNo, indentFy, itemId, itemCode, sheetEntries } of repairs.values()) {
      const indentLines = await txQuery<{
        id: number; indent_id: number; line_no: number; indent_qty: string; is_closed: boolean; approval_status: string;
      }>(
        tx,
        `SELECT l.id, l.indent_id, l.line_no, l.indent_qty::text, l.is_closed, l.approval_status
           FROM purchase_indent_lines l
           JOIN purchase_indent_headers h ON h.id = l.indent_id
          WHERE upper(h.indent_no) = $1 AND h.financial_year = $4 AND h.status <> 'CANCELLED'
            AND (($2::bigint IS NOT NULL AND l.item_id = $2::bigint) OR upper(l.item_code) = upper($3))
            AND NOT l.is_closed AND COALESCE(l.approval_status, '') <> 'REJECTED'
          ORDER BY l.line_no, l.id`,
        [indentNo, itemId, itemCode, indentFy],
      );
      if (indentLines.length === 0) { report.diagnostics.skippedIndentLinesEmpty += 1; continue; }

      // p8: the sheet's POs as (FY, number): only those documents, never another FY's of the same number.
      const sheetPoNos = [...new Set(sheetEntries.map((s) => fyKey(s.poFy, s.poNo)))];
      const poLines = await txQuery<{
        id: number; po_id: number; po_no: string; po_qty: string; created_by: number | null; is_closed: boolean;
      }>(
        tx,
        `SELECT pol.id, pol.po_id, poh.po_no, pol.po_qty::text, poh.created_by, pol.is_closed
           FROM purchase_order_lines pol
           JOIN purchase_order_headers poh ON poh.id = pol.po_id
          WHERE (poh.financial_year || '|' || upper(poh.po_no)) = ANY($1::text[])
            AND poh.status <> 'CANCELLED'
            AND (($2::bigint IS NOT NULL AND pol.item_id = $2::bigint) OR upper(pol.item_code) = upper($3))
          ORDER BY poh.id, pol.line_no, pol.id`,
        [sheetPoNos, itemId, itemCode],
      );
      if (poLines.length === 0) { report.diagnostics.skippedPoLinesEmpty += 1; continue; }

      const indentLineIds = indentLines.map((l) => Number(l.id));
      const sheetOwnedPoLineIds = poLines.filter((l) => l.created_by == null).map((l) => Number(l.id));

      // Clear previous allocations ONLY between this indent+item's lines and sheet-owned PO lines
      if (sheetOwnedPoLineIds.length > 0) {
        await tx.query(
          `DELETE FROM po_indent_sources
            WHERE po_line_id = ANY($1::bigint[]) AND indent_line_id = ANY($2::bigint[])`,
          [sheetOwnedPoLineIds, indentLineIds],
        );
      }

      // Compute remaining room on each PO line (after links to other indents + any preserved ERP PO links)
      const room = new Map<number, number>();
      for (const pl of poLines) {
        const usedRow = await txQueryOne<{ u: string }>(
          tx, 'SELECT COALESCE(SUM(consumed_qty), 0)::text AS u FROM po_indent_sources WHERE po_line_id = $1', [pl.id],
        );
        room.set(Number(pl.id), Math.max(0, Number(pl.po_qty) - Number(usedRow?.u ?? 0)));
      }
      const need = new Map<number, number>();
      for (const il of indentLines) {
        const usedRow = await txQueryOne<{ u: string }>(
          tx,
          `SELECT COALESCE(SUM(pis.consumed_qty), 0)::text AS u
             FROM po_indent_sources pis
             JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
             JOIN purchase_order_headers poh ON poh.id = pol.po_id
            WHERE pis.indent_line_id = $1 AND poh.status <> 'CANCELLED'`,
          [il.id],
        );
        need.set(Number(il.id), Math.max(0, Number(il.indent_qty) - Number(usedRow?.u ?? 0)));
      }

      const allocate = async (plId: number, il: (typeof indentLines)[number], qty: number) => {
        if (qty <= EPS) return;
        const ilId = Number(il.id);
        await tx.query(
          `INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (po_line_id, indent_line_id)
           DO UPDATE SET consumed_qty = po_indent_sources.consumed_qty + EXCLUDED.consumed_qty`,
          [plId, ilId, il.indent_id, Number(qty.toFixed(4))],
        );
        room.set(plId, Math.max(0, (room.get(plId) ?? 0) - qty));
        need.set(ilId, Math.max(0, (need.get(ilId) ?? 0) - qty));
        report.sourceLinksWritten += 1;
      };

      // Pass 1: 1-to-1 exact capacity matches (keeps Z/CG/00045:7 -> line 7 and Z/CG/00044:9 -> line 9)
      for (const il of indentLines) {
        const n = need.get(Number(il.id)) ?? 0;
        if (n <= EPS) continue;
        const exactPl = poLines.find((pl) => Math.abs((room.get(Number(pl.id)) ?? 0) - n) <= EPS);
        if (exactPl) await allocate(Number(exactPl.id), il, n);
      }

      // Pass 2: Distribute remaining PO capacity across all remaining open indent lines
      for (const il of indentLines) {
        let n = need.get(Number(il.id)) ?? 0;
        if (n <= EPS) continue;
        for (const pl of poLines) {
          if (n <= EPS) break;
          const r = room.get(Number(pl.id)) ?? 0;
          if (r <= EPS) continue;
          const slice = Math.min(n, r);
          await allocate(Number(pl.id), il, slice);
          n -= slice;
        }
      }

      report.sourceGroupsRebalanced += 1;
      touchedIndentIds.add(Number(indentLines[0]!.indent_id));
      for (const pl of poLines) touchedPoIds.add(Number(pl.po_id));
    }

    // Also include any sheet-owned POs/indents whose po_indent_sources sum differs from po_qty
    // (e.g. after line shrink/removal or repeated-item sync gaps), even if pending_po_qty = 0.
    const imbalancedSourceGroups = await txQuery<{
      indent_id: number; indent_no: string; indent_fy: string; item_id: number | null; item_code: string;
    }>(
      tx,
      `WITH line_src AS (
         SELECT l.id AS po_line_id, l.item_id, l.item_code, l.po_qty,
                COALESCE(SUM(pis.consumed_qty), 0) AS linked_qty
           FROM purchase_order_lines l
           JOIN purchase_order_headers p ON p.id = l.po_id
           LEFT JOIN po_indent_sources pis ON pis.po_line_id = l.id
          WHERE p.created_by IS NULL AND p.status <> 'CANCELLED'
          GROUP BY l.id, l.item_id, l.item_code, l.po_qty
         HAVING ABS(l.po_qty - COALESCE(SUM(pis.consumed_qty), 0)) > 0.0001
       )
       SELECT DISTINCT ih.id AS indent_id, ih.indent_no, ih.financial_year AS indent_fy, ls.item_id, ls.item_code
         FROM line_src ls
         JOIN po_indent_sources pis ON pis.po_line_id = ls.po_line_id
         JOIN purchase_indent_headers ih ON ih.id = pis.indent_id`,
    );
    if (unlinkedRepairs.length > 0) {
      const hdrs = await txQuery<{ id: number; indent_no: string; financial_year: string }>(
        tx,
        'SELECT id, indent_no, financial_year FROM purchase_indent_headers WHERE id = ANY($1::bigint[])',
        [[...new Set(unlinkedRepairs.map((u) => u.indentId))]],
      );
      const hMap = new Map(hdrs.map((h) => [Number(h.id), h]));
      for (const u of unlinkedRepairs) {
        const h = hMap.get(u.indentId);
        if (h) {
          imbalancedSourceGroups.push({
            indent_id: u.indentId, indent_no: h.indent_no, indent_fy: h.financial_year,
            item_id: u.itemId, item_code: u.itemCode,
          });
        }
      }
    }
    for (const g of imbalancedSourceGroups) {
      const indUpper = fyKey(g.indent_fy, g.indent_no.toUpperCase());
      const codeUpper = g.item_code.toUpperCase();
      const ik = `${indUpper}|${g.item_id != null ? `ID:${g.item_id}` : `CD:${codeUpper}`}`;
      const ck = `${indUpper}|${codeUpper}`;
      const matched = sheetPoByIndentItem.get(ik) ?? sheetPoByIndentCode.get(ck);
      if (matched && matched.length > 0 && !repairs.has(ik)) {
        repairs.set(ik, {
          indentNo: g.indent_no.toUpperCase(), indentFy: g.indent_fy,
          itemId: g.item_id != null ? Number(g.item_id) : matched[0]!.itemId, itemCode: g.item_code, sheetEntries: matched,
        });
      }
    }

    // 6. Rebalance any multi-line over-consumed sibling indent sources and recompute closures / PO types
    const reb = await rebalanceOverConsumedIndentSources(tx);
    report.sourceGroupsRebalanced += reb.groupsRebalanced;

    await tx.query(
      `WITH classified AS (
         SELECT p.id,
                count(DISTINCT ih.indent_type_id)::int AS n_types,
                COALESCE(bool_or(pis.indent_id IS NOT NULL AND ih.indent_type_id IS NULL), FALSE) AS untyped,
                min(ih.indent_type_id) AS type_id
           FROM purchase_order_headers p
           LEFT JOIN purchase_order_lines pol ON pol.po_id = p.id
           LEFT JOIN po_indent_sources pis ON pis.po_line_id = pol.id
           LEFT JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
          WHERE p.created_by IS NULL
          GROUP BY p.id
       )
       UPDATE purchase_order_headers p
          SET indent_type_id = c.type_id, updated_at = now()
         FROM classified c
        WHERE p.id = c.id AND c.n_types = 1 AND NOT c.untyped
          AND p.indent_type_id IS DISTINCT FROM c.type_id`,
    );
    const zeroPendingOpenIndents = await txQuery<{ id: number }>(
      tx,
      `SELECT h.id
         FROM purchase_indent_headers h
        WHERE h.status IN ('APPROVED', 'PENDING_APPROVAL')
          AND EXISTS (SELECT 1 FROM purchase_indent_lines l WHERE l.indent_id = h.id)
          AND NOT EXISTS (
            SELECT 1 FROM v_indent_line_balance v
             WHERE v.indent_id = h.id AND v.pending_po_qty > 0 AND NOT v.is_closed AND v.approval_state <> 'REJECTED'
          )`,
    );
    for (const r of zeroPendingOpenIndents) touchedIndentIds.add(Number(r.id));

    for (const id of touchedIndentIds) {
      await recomputeIndentClosure(tx, id);
      report.indentsRecomputed += 1;
    }
    if (touchedPoIds.size > 0) {
      await recomputePoStatuses(tx, [...touchedPoIds]);
    }

    await auditIn(tx, {
      actor,
      action: 'UPDATE',
      entity: 'google_sync',
      entityId: null,
      entityLabel: 'RECONCILE_PO_INDENTS',
      after: {
        poLinesAdded: report.poLinesAdded,
        poLinesUpdated: report.poLinesUpdated,
        poLinesRemoved: report.poLinesRemoved,
        indentLinesAdded: report.indentLinesAdded,
        indentLinesUpdated: report.indentLinesUpdated,
        indentLinesRemoved: report.indentLinesRemoved,
        sourceGroupsRebalanced: report.sourceGroupsRebalanced,
        sourceLinksWritten: report.sourceLinksWritten,
        indentsRecomputed: report.indentsRecomputed,
      },
      source: 'GOOGLE_SYNC',
      message: 'Reconciled sheet-owned POs, Indent lines, and PO-to-Indent links directly from Google Sheets.',
    });
  });

  return report;
}
