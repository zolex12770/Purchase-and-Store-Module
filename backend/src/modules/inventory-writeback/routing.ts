/**
 * Which workbook and tab an outbox entry is written to (migration 080), decided outside the store's
 * transaction so routing can never hold up an issue.
 *
 * The match key is item code + workbook, never the description (owner decisions, 1/2-Dec-2026):
 *   - the workbook is the one whose live-stock tab lists the code (inventory_items as last synced);
 *     a movement entered on an inventory screen names its workbook itself;
 *   - listed in several workbooks with no decision, or in none -> NEEDS_DECISION (never a guess);
 *     a person decides with "retry in workbook X";
 *   - the workbook must count the code in the Item Master unit (countsTowardsStock) -> else NEEDS_DECISION;
 *   - a GRN receipt for a workbook whose inward register is a formula tab -> NEEDS_DECISION;
 *   - a reversal goes to the same workbook as the movement it reverses, and waits for that one to be on
 *     the sheet; when that one cannot be written, neither can the reversal;
 *   - the financial year (migration 130): an entry that would be written but is dated outside the FY the
 *     workbooks hold (inventory_sheet_writeback.financial_year) -> NEEDS_DECISION / OTHER_FY, never written;
 *     "retry" routes it again (still OTHER_FY while its FY differs). The ERP keeps counting the movement
 *     (erp-pending.ts counts every movement not CONFIRMED on a sheet).
 */
import { query, queryOne, getDatabase } from '../../db/index.js';
import { INVENTORY_CATEGORIES, resolveMovementCategoryHint, type InventoryCategory } from '../../domain/inventory.js';
import { countsTowardsStock } from '../../domain/uom.js';
import { financialYearEnd, financialYearStart, tryFinancialYearOf } from '../../domain/financial-year.js';
import { registerFor, isWritable, REVERSAL_TYPES, WRITE_MODEL, type MovementType } from '../inventory/writeback-model.js';
import { readSwitches } from './config.js';

export type DecisionCode =
  | 'SEVERAL_WORKBOOKS' | 'NOT_IN_ANY_WORKBOOK' | 'NOT_IN_WORKBOOK' | 'UNIT_MISMATCH' | 'TAB_NOT_WRITABLE'
  | 'ORIGINAL_NOT_ON_SHEET' | 'TAB_FULL' | 'SHEET_DID_NOT_COUNT' | 'CONCURRENT_EDIT' | 'ROW_EDITED_ON_SHEET'
  | 'NOT_COUNTED_BY_SHEET' | 'ROW_REMOVED_FROM_SHEET' | 'OTHER_FY';

export interface OutboxEntry {
  id: number;
  movement_type: MovementType;
  reverses_id: number | null;
  item_id: number | null;
  item_code: string;
  uom: string | null;
  signed_qty: number;
  doc_type: string;
  doc_id: number | null;
  doc_no: string;
  line_ref: string;
  /** YYYY-MM-DD: the movement's date (its FY decides whether it is written at all). */
  doc_date: string;
  details: Record<string, unknown>;
  marker: string;
}

type Route =
  | { status: 'PENDING'; category: InventoryCategory; tab: string; details: Record<string, unknown> }
  | { status: 'COVERED_BY_STORE_GRN'; category: InventoryCategory; tab: string; reason: string }
  | { status: 'NEEDS_DECISION'; category: InventoryCategory | null; tab: string | null; code: DecisionCode; reason: string };

const LABEL: Record<string, string> = { RM: 'RM', FG: 'FG', TRADING: 'Trading', WIP: 'WIP', GENERAL: 'General Store' };

/** The issue-type words each register's people use (General's own list; a neutral one elsewhere). */
function issueTypeFor(category: InventoryCategory, type: MovementType): string | undefined {
  if (type === 'REQ_ISSUE') return category === 'GENERAL' ? 'Consumption - Issue with Requisition' : 'ERP Requisition Issue';
  if (type === 'DIRECT_ISSUE') return category === 'GENERAL' ? 'Consumption - Issue' : 'ERP Direct Issue';
  if (type === 'GRN_RECEIPT') return 'ERP GRN Receipt';
  return undefined;
}

/** What the row says besides the item and quantity, from the movement's document. */
async function documentDetails(e: OutboxEntry, category: InventoryCategory): Promise<Record<string, unknown>> {
  const d: Record<string, unknown> = {};
  if (e.doc_type === 'REQUISITION' && e.doc_id) {
    const h = await queryOne<{ requisition_no: string; department_name: string | null }>(
      'SELECT requisition_no, department_name FROM requisition_headers WHERE id = $1', [e.doc_id],
    );
    if (h) Object.assign(d, { toLocation: h.department_name || undefined, reference: h.requisition_no });
    const line = /^\d+$/.test(e.line_ref)
      ? await queryOne<{ line_no: number }>('SELECT line_no FROM requisition_lines WHERE id = $1 AND requisition_id = $2', [Number(e.line_ref), e.doc_id])
      : null;
    if (line) d.lineNo = Number(line.line_no);
  } else if (e.doc_type === 'DIRECT_ISSUE' && e.doc_id) {
    const h = await queryOne<{ department_name: string | null; destination_location: string | null }>(
      'SELECT department_name, destination_location FROM direct_issue_headers WHERE id = $1', [e.doc_id],
    );
    if (h) d.toLocation = h.department_name || h.destination_location || undefined;
  }
  if (category === 'GENERAL' && (e.movement_type === 'REQ_ISSUE' || e.movement_type === 'DIRECT_ISSUE')) d.fromLocation = 'General Store';
  const issueType = issueTypeFor(category, e.movement_type);
  if (issueType) d.issueType = issueType;
  if (d.lineNo === undefined && /^\d{1,3}$/.test(e.line_ref)) d.lineNo = Number(e.line_ref);
  return d;
}

/** Why an ERP GRN receipt waits for the Store GRN master instead of a person (migration 112). */
export const coveredReason = (category: InventoryCategory, tab: string) =>
  `Reaches '${tab.trim()}' (${LABEL[category]}) through the Store GRN master: the Store GRN writer puts the GRN there and the ` +
  'inventory sync confirms it by its GRN number. The ERP counts the receipt until then.';

/** Why an entry dated in another FY is not written (migration 130). */
export const otherFyReason = (docDate: string, docFy: string | null, fy: string) =>
  `Dated ${docDate} (FY ${docFy ?? '?'}); the inventory workbooks hold FY ${fy} (inventory_sheet_writeback.financial_year): ` +
  'never written to them. The ERP keeps counting the movement.';

/**
 * The route of one entry (reads only). `storeGrnCovers`: inventory_sheet_writeback.store_grn_covers;
 * `financialYear`: inventory_sheet_writeback.financial_year (both read when omitted; a FY of null = not
 * valid: no FY check here, and writeGate stops all writing until it is corrected).
 * An entry that would be written (PENDING) but is dated in another FY waits as OTHER_FY instead; the other
 * routes are never written anyway (a person's decision routes the entry again, and the FY is checked then).
 */
export async function routeEntry(e: OutboxEntry, storeGrnCovers?: boolean, financialYear?: string | null): Promise<Route> {
  const r = await routeOf(e, storeGrnCovers);
  if (r.status !== 'PENDING') return r;
  const fy = financialYear === undefined ? (await readSwitches()).financialYear : financialYear;
  const date = String(e.doc_date ?? '').slice(0, 10);
  const docFy = tryFinancialYearOf(date);
  if (fy && docFy !== fy) {
    return { status: 'NEEDS_DECISION', category: r.category, tab: r.tab, code: 'OTHER_FY', reason: otherFyReason(date, docFy, fy) };
  }
  return r;
}

async function routeOf(e: OutboxEntry, storeGrnCovers?: boolean): Promise<Route> {
  // A reversal or correction follows the movement it undoes.
  if (e.reverses_id) {
    const o = await queryOne<{ status: string; category: InventoryCategory | null; marker: string; last_error: string | null }>(
      'SELECT status, category, marker, last_error FROM inventory_sheet_outbox WHERE id = $1', [e.reverses_id],
    );
    if (!o || o.status === 'NEEDS_DECISION' || !o.category) {
      return {
        status: 'NEEDS_DECISION', category: o?.category ?? null, tab: null, code: 'ORIGINAL_NOT_ON_SHEET',
        reason: `It undoes ${o?.marker ?? 'a movement'}, which is not on the sheet${o?.last_error ? ` (${o.last_error})` : ''}. ` +
          'Writing only the reversal would change the sheet twice.',
      };
    }
    return { status: 'PENDING', category: o.category, tab: registerFor(o.category, e.movement_type).tab, details: {} };
  }
  if (REVERSAL_TYPES.has(e.movement_type)) {
    return {
      status: 'NEEDS_DECISION', category: null, tab: null, code: 'ORIGINAL_NOT_ON_SHEET',
      reason: 'It undoes a movement made before the ERP wrote to the sheets; check the sheet before writing it.',
    };
  }

  const hint = await resolveMovementCategoryHint(await getDatabase(), {
    docType: e.doc_type,
    docId: e.doc_id,
    docNo: e.doc_no,
    itemId: e.item_id,
    itemCode: e.item_code,
  });

  let listings = await query<{ category: InventoryCategory; uom: string | null; name: string; rate: number | null }>(
    `SELECT category, primary_uom AS uom, item_description AS name, unit_price::float8 AS rate
       FROM inventory_items
      WHERE upper(item_code) = upper($1) AND deleted_at IS NULL AND source_tab IS NOT NULL AND source_row_index IS NOT NULL
      ORDER BY category`,
    [e.item_code],
  );
  if (hint.isTrading) {
    // Trading Material must never be posted into WIP inventory, even if the item code previously appeared on WIP Stock Live.
    listings = listings.filter((l) => l.category !== 'WIP');
  }

  const chosen = (e.details.routeCategory ?? e.details.category) as InventoryCategory | undefined;
  let listing: (typeof listings)[number] | undefined = hint.isTrading
    ? (listings.find((l) => l.category === 'TRADING') ?? listings[0])
    : listings[0];
  if (chosen && INVENTORY_CATEGORIES.includes(chosen)) {
    if (hint.isTrading && chosen === 'WIP') {
      return {
        status: 'NEEDS_DECISION', category: 'TRADING', tab: registerFor('TRADING', e.movement_type).tab, code: 'NOT_IN_WORKBOOK',
        reason: `${hint.reason ?? e.item_code}: Trading Material cannot be routed to WIP. Post in Trading instead.`,
      };
    }
    listing = listings.find((l) => l.category === chosen);
    if (!listing) {
      return {
        status: 'NEEDS_DECISION', category: chosen, tab: null, code: 'NOT_IN_WORKBOOK',
        reason: `${e.item_code} is not listed in the ${LABEL[chosen]} workbook's live-stock tab.`,
      };
    }
  } else if (hint.isTrading && !listings.some((l) => l.category === 'TRADING')) {
    const trReg = registerFor('TRADING', e.movement_type);
    return {
      status: 'NEEDS_DECISION', category: 'TRADING', tab: trReg.tab, code: 'NOT_IN_WORKBOOK',
      reason: `${hint.reason ?? e.item_code}: belongs to Trading ('${trReg.tab}') and must never be posted to WIP. Add ${e.item_code} to the Trading workbook live-stock tab, then retry.`,
    };
  } else if (listings.length === 0) {
    return {
      status: 'NEEDS_DECISION', category: null, tab: null, code: 'NOT_IN_ANY_WORKBOOK',
      reason: `${e.item_code} is not listed in any inventory workbook, so no sheet counts it. Add it to the right workbook's Item Master, or leave it in the ERP only.`,
    };
  } else if (!hint.isTrading && listings.length > 1) {
    return {
      status: 'NEEDS_DECISION', category: null, tab: null, code: 'SEVERAL_WORKBOOKS',
      reason: `${e.item_code} is listed in ${listings.map((l) => LABEL[l.category]).join(' and ')}: choose the workbook this movement belongs to.`,
    };
  }
  if (!countsTowardsStock(e.uom, listing!.uom, listings.map((l) => l.uom))) {
    return {
      status: 'NEEDS_DECISION', category: listing!.category, tab: null, code: 'UNIT_MISMATCH',
      reason: `The ${LABEL[listing!.category]} workbook counts ${e.item_code} in ${listing!.uom ?? '(no unit)'}; the ERP moved it in ${e.uom ?? '(no unit)'}.`,
    };
  }
  const register = registerFor(listing!.category, e.movement_type);
  if (!isWritable(register)) {
    if (e.movement_type === 'GRN_RECEIPT' && register.storeGrnMirror && (storeGrnCovers ?? (await readSwitches()).storeGrnCovers)) {
      return { status: 'COVERED_BY_STORE_GRN', category: listing!.category, tab: register.tab, reason: coveredReason(listing!.category, register.tab) };
    }
    return { status: 'NEEDS_DECISION', category: listing!.category, tab: register.tab, code: 'TAB_NOT_WRITABLE', reason: register.notWritable };
  }
  return {
    status: 'PENDING', category: listing!.category, tab: register.tab,
    details: {
      ...(await documentDetails(e, listing!.category)),
      description: listing!.name, unit: listing!.uom ?? e.uom ?? undefined,
      rate: listing!.rate && listing!.rate > 0 ? listing!.rate : undefined,
    },
  };
}

const ENTRY_COLUMNS = `id, movement_type, reverses_id, item_id, item_code, uom, signed_qty::float8 AS signed_qty, doc_type, doc_id,
                       doc_no, line_ref, doc_date::text AS doc_date, details, marker`;

/** Routes the entries not routed yet (oldest first, so an original is routed before its reversal). */
export async function routePendingEntries(limit = 500): Promise<number> {
  const entries = await query<OutboxEntry>(
    `SELECT ${ENTRY_COLUMNS} FROM inventory_sheet_outbox WHERE status = 'PENDING' AND routed_at IS NULL ORDER BY id LIMIT $1`,
    [limit],
  );
  if (entries.length === 0) return 0;
  const s = await readSwitches();
  for (const e of entries) await applyRoute(e, await routeEntry(e, s.storeGrnCovers, s.financialYear));
  return entries.length;
}

/**
 * Migration 130: an entry routed for writing and not written yet (PENDING / FAILED) whose date is outside the
 * FY the workbooks hold waits as NEEDS_DECISION / OTHER_FY — the entries routed before the FY guard existed,
 * and the ones still waiting when the FY setting moves on (1 April). A written, confirmed or covered entry is
 * never touched. `financialYear`: read when omitted; null (not a valid FY) changes nothing.
 */
export async function applyFinancialYear(financialYear?: string | null): Promise<number> {
  const fy = financialYear === undefined ? (await readSwitches()).financialYear : financialYear;
  if (!fy) return 0;
  const rows = await query<{ id: number }>(
    `UPDATE inventory_sheet_outbox
        SET status = 'NEEDS_DECISION', decision_code = 'OTHER_FY',
            last_error = 'Dated ' || doc_date::text || ' (FY ' || zolex_fy_label(doc_date) || '); the inventory workbooks hold FY ' || $3::text ||
                         ' (inventory_sheet_writeback.financial_year): never written to them. The ERP keeps counting the movement.'
      WHERE status IN ('PENDING', 'FAILED') AND routed_at IS NOT NULL AND written_at IS NULL
        AND (doc_date < $1::date OR doc_date > $2::date)
      RETURNING id`,
    [financialYearStart(fy), financialYearEnd(fy), fy],
  );
  return rows.length;
}

/**
 * Migration 112: follows inventory_sheet_writeback.store_grn_covers for ERP GRN receipts already routed to a General / RM
 * GRN mirror tab. ON: NEEDS_DECISION / TAB_NOT_WRITABLE -> COVERED_BY_STORE_GRN (nothing for a person to decide); OFF:
 * back. A confirmed entry is never touched; the ERP counts the receipt either way until the sync confirms it (GRN_NO).
 */
export async function applyStoreGrnCoverage(): Promise<number> {
  const covers = (await readSwitches()).storeGrnCovers;
  const mirrors = (Object.values(WRITE_MODEL))
    .filter((m) => !isWritable(m.inward) && (m.inward as { storeGrnMirror?: true }).storeGrnMirror)
    .map((m) => ({ category: m.category, tab: m.inward.tab, reason: (m.inward as { notWritable: string }).notWritable }));
  let n = 0;
  for (const m of mirrors) {
    const rows = covers
      ? await query<{ id: number }>(
        `UPDATE inventory_sheet_outbox SET status = 'COVERED_BY_STORE_GRN', decision_code = NULL, last_error = $3
          WHERE movement_type = 'GRN_RECEIPT' AND category = $1 AND tab = $2
            AND status = 'NEEDS_DECISION' AND decision_code = 'TAB_NOT_WRITABLE' RETURNING id`,
        [m.category, m.tab, coveredReason(m.category, m.tab)])
      : await query<{ id: number }>(
        `UPDATE inventory_sheet_outbox SET status = 'NEEDS_DECISION', decision_code = 'TAB_NOT_WRITABLE', last_error = $3
          WHERE movement_type = 'GRN_RECEIPT' AND category = $1 AND tab = $2 AND status = 'COVERED_BY_STORE_GRN' RETURNING id`,
        [m.category, m.tab, m.reason]);
    n += rows.length;
  }
  if (covers) {
    // A cancellation / correction of a covered receipt waits for it (written as a signed Stock Adjustment once the
    // mirror shows the receipt, worker.ts claim rule) instead of asking a person: routed again.
    const again = await query<{ id: number }>(
      `UPDATE inventory_sheet_outbox r
          SET status = 'PENDING', routed_at = NULL, decision_code = NULL, last_error = NULL, next_attempt_at = now()
         FROM inventory_sheet_outbox o
        WHERE r.reverses_id = o.id AND o.status = 'COVERED_BY_STORE_GRN'
          AND r.status = 'NEEDS_DECISION' AND r.decision_code = 'ORIGINAL_NOT_ON_SHEET' RETURNING r.id`,
    );
    if (again.length > 0) n += again.length + 0 * (await routePendingEntries());
  }
  return n;
}

/**
 * Settles the route of an entry still waiting to be routed. Guarded (review of 3-Dec): routing runs every
 * minute outside the inventory sync's exclusive section, so an entry the sync confirmed (STORE_TYPED_REF) or
 * parked (POSSIBLE_DUPLICATE) between the routing read and this write keeps the sync's status.
 */
export async function applyRoute(e: OutboxEntry, r: Route): Promise<void> {
  if (r.status === 'COVERED_BY_STORE_GRN') {
    await query(
      `UPDATE inventory_sheet_outbox
          SET category = $2, tab = $3, routed_at = now(), status = 'COVERED_BY_STORE_GRN', decision_code = NULL, last_error = $4
        WHERE id = $1 AND status = 'PENDING' AND routed_at IS NULL`,
      [e.id, r.category, r.tab, r.reason],
    );
    return;
  }
  if (r.status === 'PENDING') {
    await query(
      `UPDATE inventory_sheet_outbox
          SET category = $2, tab = $3, details = details || $4::jsonb, routed_at = now(), status = 'PENDING',
              decision_code = NULL, last_error = NULL
        WHERE id = $1 AND status = 'PENDING' AND routed_at IS NULL`,
      [e.id, r.category, r.tab, JSON.stringify(r.details)],
    );
  } else {
    await query(
      `UPDATE inventory_sheet_outbox
          SET category = $2, tab = $3, routed_at = now(), status = 'NEEDS_DECISION', decision_code = $4, last_error = $5
        WHERE id = $1 AND status = 'PENDING' AND routed_at IS NULL`,
      [e.id, r.category, r.tab, r.code, r.reason],
    );
  }
}

export { ENTRY_COLUMNS };
