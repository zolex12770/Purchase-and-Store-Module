/**
 * Supplier mapping exceptions: the scan, the register's reads and the audited corrections
 * (Release 1, WP-SUP; r1-spec 3.3, r1-contract.md section 5).
 *
 * 74 supplier records were not Supplier Master records on 2026-11-24 (72 the Google sync made
 * from a sheet name it could not match, 'General Supplier' it made for blank cells, and the
 * store re-import's SUP-UNSPECIFIED); 232 POs and 301 GRNs sat on them, shown as ordinary
 * suppliers. Migration 047 marked those records UNVERIFIED and opened one register row per
 * document. This module:
 *
 *   - SCANS the documents (database evidence, plus a read-only read of the business sheet's
 *     Purchase Order, GRN and Supplier Master tabs when Google is configured or a reader is
 *     injected) and records what the evidence says on each document's single OPEN row,
 *     classified as the orchestrator's sheet-suppliers.mjs does. It never changes a document.
 *   - CORRECTS one document, or the reviewed list of strong proposals, to a VERIFIED supplier
 *     in one transaction: the PO's GRNs on the same supplier move with it, the stock ledger and
 *     QC copies follow, every document gets an audit row with before/after, and the register row
 *     keeps the original supplier, source value and evidence.
 *   - CONFIRMS a sync holder as a genuine new supplier (fresh SUP-#### code, VERIFIED), or
 *     DISMISSES a disagreement with a note.
 *   - VERIFIES the database afterwards (counts that must all be 0).
 *
 * Nothing here runs by itself: every write is a user action with supplier.approve.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { query, queryOne, txQuery, txQueryOne, SqlBuilder, type Queryable } from '../../db/index.js';
import { auditIn, type AuditActor } from '../../core/audit.js';
import { BusinessRuleError, ConflictError, NotFoundError, ValidationError } from '../../core/errors.js';
import { listQuerySchema, csvArray, csvIdArray } from '../../core/http.js';
import {
  normalizeSupplierName, looseSupplierKey, recordSupplierException,
  EXCEPTION_ASSESSMENTS, EXCEPTION_REASONS, EXCEPTION_STATUSES,
  type ExceptionAssessment, type ExceptionReason,
} from '../google-sync/supplier-resolver.js';
import { normalizeDocNo, parseSheetDateOrNull, resolveColumns, withImplicitColumns, type ColumnMap } from '../google-sync/engine.js';
import { choosePoForGrn, fyKey, planFinancialYears } from '../google-sync/fy-rules.js';
import { currentFinancialYear, tryFinancialYearOf } from '../../domain/financial-year.js';

/* ── Shared vocabulary ──────────────────────────────────────────────────────────────────────── */

/** Reads one tab of the business sheet (the sync engine's readSheet, or a test's grid). Read only. */
export type SheetReader = (sheetName: string) => Promise<string[][]>;

export const PO_TAB = 'Purchase Order';
export const GRN_TAB = 'GRN';
export const SUPPLIER_TAB = 'Supplier Master';

/** Holder records that are not companies: never confirmed as new, never merged into one target. */
export const PLACEHOLDER_ORIGINS: ReadonlySet<string> = new Set(['SYNC_BLANK', 'IMPORT_PLACEHOLDER']);

export type Verification = 'VERIFIED' | 'UNVERIFIED' | 'MERGED';
export type DocumentType = 'PO' | 'GRN';

/** One piece of evidence on a register row (r1-contract.md section 1.1 convention). */
export interface Evidence {
  source: 'PO_TAB' | 'GRN_TAB' | 'SUPPLIER_MASTER_TAB' | 'ERP_GRN' | 'ERP_PO' | 'HOLDER_NAME' | 'NAME_KEY';
  ref?: string;
  row?: number;
  rows?: number[];
  value?: string;
  matchKind?: 'EXACT' | 'NORMALISED' | 'ALIAS' | 'LOOSE';
  supplierId?: number;
  supplierCode?: string;
  supplierName?: string;
  note?: string;
}

const TAB_OF_SOURCE: Partial<Record<Evidence['source'], string>> = {
  PO_TAB: PO_TAB, GRN_TAB: GRN_TAB, SUPPLIER_MASTER_TAB: SUPPLIER_TAB,
};

const HOLDER_SUFFIX = / \[UNV-[0-9]+\]$/;

const label = (s: { supplier_code?: string; supplier_name?: string; code?: string; name?: string }) =>
  `${s.supplier_name ?? s.name ?? ''} (${s.supplier_code ?? s.code ?? ''})`;

const docWord = (t: DocumentType) => (t === 'PO' ? 'PO' : 'GRN');

/* ── Guards used by the PO and GRN routes (owner default D-D) ──────────────────────────────────── */

export interface SupplierState {
  id: number;
  supplier_code: string;
  supplier_name: string;
  verification_status: Verification;
  origin: string;
  is_active: boolean;
  deleted_at: string | null;
  payment_terms?: string;
  currency_code?: string;
  gst_no?: string;
}

export async function loadSupplierState(tx: Queryable, id: number): Promise<SupplierState | null> {
  return txQueryOne<SupplierState>(
    tx,
    `SELECT id, supplier_code, supplier_name, verification_status, origin, is_active, deleted_at, payment_terms, currency_code, gst_no
       FROM suppliers WHERE id = $1`,
    [id],
  );
}

/** "<name> (<code>) is not a verified Supplier Master record ..." with what to do. */
export function unverifiedSupplierMessage(s: Pick<SupplierState, 'supplier_name' | 'supplier_code' | 'verification_status'>, doing: string): string {
  if (s.verification_status === 'MERGED') {
    return `${label(s)} was merged into another Supplier Master record by a supplier correction and cannot be used ${doing}. ` +
      'Choose the Supplier Master supplier it was merged into.';
  }
  return `${label(s)} is not a verified Supplier Master record (Supplier unverified), so it cannot be used ${doing}. ` +
    'Choose a Supplier Master supplier, or ask a user who may correct supplier mapping exceptions to correct or confirm it ' +
    'on Masters > Supplier Exceptions.';
}

/**
 * The supplier a NEW document may name (PO create, a PO edit that changes the supplier, a DIRECT
 * GRN, issuing a draft PO): it must exist, be active and be VERIFIED.
 */
export async function assertSupplierUsable(tx: Queryable, supplierId: number, doing: string): Promise<SupplierState> {
  const s = await loadSupplierState(tx, supplierId);
  if (!s || s.deleted_at) {
    throw ValidationError('The selected supplier does not exist.', [{ field: 'supplierId', message: 'Not found.' }]);
  }
  if (s.verification_status !== 'VERIFIED') {
    throw BusinessRuleError(unverifiedSupplierMessage(s, doing), {
      rule: 'SUPPLIER_UNVERIFIED', supplierId: Number(s.id), verificationStatus: s.verification_status,
    });
  }
  if (!s.is_active) {
    throw BusinessRuleError(`${s.supplier_name} is inactive and cannot be used ${doing}. Choose an active supplier.`);
  }
  return s;
}

/**
 * Keeps the register's rule for documents the ERP itself puts on a supplier: whenever a GRN ends
 * up on a supplier that is not VERIFIED (received against a PO that is still on a sync holder),
 * it has an OPEN register row. A draft whose supplier changed refreshes its row; one now on a
 * verified supplier has its row closed as CORRECTED by that edit.
 */
export async function registerGrnSupplier(tx: Queryable, grnId: number, actorUserId: number | null): Promise<void> {
  const g = await txQueryOne<{ grn_no: string; supplier_id: number; verification_status: Verification; origin: string; supplier_source_value: string | null }>(
    tx,
    `SELECT g.grn_no, g.supplier_id, s.verification_status, s.origin, g.supplier_source_value
       FROM grn_headers g JOIN suppliers s ON s.id = g.supplier_id WHERE g.id = $1`,
    [grnId],
  );
  if (!g) return;
  const open = await txQueryOne<{ id: number; original_supplier_id: number; reason: string; assessment: string; evidence: Evidence[]; source_value: string | null; source_ref: Record<string, unknown>; proposed_supplier_id: number | null; detected_by: 'SCAN' | 'SYNC' | 'MIGRATION' }>(
    tx, `SELECT * FROM supplier_mapping_exceptions WHERE grn_id = $1 AND status = 'OPEN' FOR UPDATE`, [grnId],
  );
  if (g.verification_status !== 'VERIFIED') {
    if (open && Number(open.original_supplier_id) === Number(g.supplier_id)) return;
    const pos = await txQuery<{ po_no: string; supplier_id: number }>(
      tx,
      `SELECT DISTINCT p.po_no, p.supplier_id FROM grn_lines gl
         JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
         JOIN purchase_order_headers p ON p.id = pol.po_id
        -- a line removed from its GRN (migration 147) was not received against its PO
        WHERE gl.grn_id = $1 AND gl.voided_at IS NULL ORDER BY p.po_no`,
      [grnId],
    );
    await recordSupplierException(tx, {
      documentType: 'GRN', grnId, documentNo: g.grn_no, originalSupplierId: Number(g.supplier_id),
      sourceValue: (g.supplier_source_value ?? null) as unknown as string,
      reason: PLACEHOLDER_ORIGINS.has(g.origin) ? 'PLACEHOLDER_SUPPLIER' : 'NO_MASTER_MATCH',
      assessment: 'SUPPLIER_MAPPING_UNVERIFIED',
      evidence: pos.map((p) => ({
        source: 'ERP_PO', ref: p.po_no, note: `Received in the ERP against PO ${p.po_no}, whose supplier is not verified yet.`,
      })),
      detectedBy: open?.detected_by ?? 'SCAN',
    });
    return;
  }
  // Now on a verified supplier: an OPEN row made for the earlier (unverified) supplier of this
  // draft is settled by the edit that changed it.
  if (open && Number(open.original_supplier_id) !== Number(g.supplier_id) && open.reason !== 'DOCUMENT_DISAGREES') {
    await tx.query(
      `UPDATE supplier_mapping_exceptions
          SET status = 'CORRECTED', resolved_supplier_id = $2, resolved_by = $3, resolved_at = now(), updated_at = now(),
              resolution_note = 'The GRN was edited onto a purchase order of a verified supplier.'
        WHERE id = $1`,
      [open.id, g.supplier_id, actorUserId],
    );
  }
}

/**
 * A draft PO or GRN is deleted outright: its register rows go with it (they are copied into the
 * delete's audit row by the caller), or the register's foreign key would refuse the delete.
 */
export async function removeRegisterRowsOfDraft(tx: Queryable, type: DocumentType, id: number): Promise<Record<string, unknown>[]> {
  const col = type === 'PO' ? 'po_id' : 'grn_id';
  return txQuery(tx, `DELETE FROM supplier_mapping_exceptions WHERE ${col} = $1 RETURNING *`, [id]);
}

/* ── In-memory master index (the scan) ──────────────────────────────────────────────────────── */

interface SupplierFact {
  id: number;
  code: string;
  name: string;
  verification: Verification;
  origin: string;
  active: boolean;
  deleted: boolean;
  mergedInto: number | null;
  gst: string;
}

type MatchKind = 'EXACT' | 'ALIAS' | 'LOOSE' | 'AMBIGUOUS' | 'NONE' | 'BLANK';
interface MasterMatch { kind: MatchKind; supplier?: SupplierFact; candidates?: SupplierFact[] }

/**
 * The orchestrator's matchMaster on the resolver's keys: the same normalised name as one
 * VERIFIED, active record (EXACT), a merged alias of one (ALIAS), or the loose key of exactly one
 * (LOOSE, the script's NORMALISED). Only VERIFIED, active, non-deleted records are targets.
 */
class MasterIndex {
  readonly byId = new Map<number, SupplierFact>();
  private readonly byKey = new Map<string, SupplierFact[]>();
  private readonly mergedByKey = new Map<string, SupplierFact[]>();
  private readonly byLoose = new Map<string, SupplierFact[]>();
  private readonly byGst = new Map<string, SupplierFact[]>();

  constructor(rows: SupplierFact[]) {
    const push = (m: Map<string, SupplierFact[]>, k: string, s: SupplierFact) => {
      if (!k) return;
      (m.get(k) ?? m.set(k, []).get(k)!).push(s);
    };
    for (const s of rows) {
      this.byId.set(s.id, s);
      if (s.deleted) continue;
      if (s.verification === 'VERIFIED' && s.active) {
        push(this.byKey, normalizeSupplierName(s.name), s);
        push(this.byLoose, looseSupplierKey(s.name), s);
        if (s.gst) push(this.byGst, s.gst.toUpperCase(), s);
      } else if (s.verification === 'MERGED') {
        push(this.mergedByKey, normalizeSupplierName(s.name), s);
      }
    }
  }

  isTarget(s: SupplierFact | undefined): s is SupplierFact & { verification: 'VERIFIED' } {
    return Boolean(s && s.verification === 'VERIFIED' && s.active && !s.deleted);
  }

  private follow(s: SupplierFact): SupplierFact | undefined {
    let cur: SupplierFact | undefined = s;
    for (let hop = 0; cur && hop < 6; hop += 1) {
      if (this.isTarget(cur)) return cur;
      if (cur.verification !== 'MERGED' || cur.mergedInto == null) return undefined;
      cur = this.byId.get(cur.mergedInto);
    }
    return undefined;
  }

  match(raw: string): MasterMatch {
    const key = normalizeSupplierName(raw);
    if (!key) return { kind: 'BLANK' };
    const same = this.byKey.get(key) ?? [];
    if (same.length === 1) return { kind: 'EXACT', supplier: same[0] };
    if (same.length > 1) {
      const spelt = same.filter((s) => s.name.trim().toLowerCase() === raw.trim().toLowerCase());
      if (spelt.length === 1) return { kind: 'EXACT', supplier: spelt[0] };
      return { kind: 'AMBIGUOUS', candidates: same };
    }
    for (const m of this.mergedByKey.get(key) ?? []) {
      const target = this.follow(m);
      if (target) return { kind: 'ALIAS', supplier: target };
    }
    const loose = this.byLoose.get(looseSupplierKey(raw)) ?? [];
    if (loose.length === 1) return { kind: 'LOOSE', supplier: loose[0] };
    if (loose.length > 1) return { kind: 'AMBIGUOUS', candidates: loose };
    return { kind: 'NONE' };
  }

  /** EXACT or ALIAS only: the sheet names this verified record (used for disagreements). */
  sure(raw: string): SupplierFact | undefined {
    const m = this.match(raw);
    return m.kind === 'EXACT' || m.kind === 'ALIAS' ? m.supplier : undefined;
  }
}

const MATCH_WORDS: Record<MatchKind, string> = {
  EXACT: 'the same name as',
  ALIAS: 'a name a past correction mapped to',
  LOOSE: 'the same name apart from M/S, company-form words or punctuation as',
  AMBIGUOUS: 'a name several Supplier Master records share',
  NONE: 'a name that is not in the Supplier Master',
  BLANK: 'no supplier',
};

const evidenceMatchKind = (k: MatchKind): Evidence['matchKind'] | undefined =>
  (k === 'EXACT' || k === 'ALIAS' || k === 'LOOSE' ? k : undefined);

/* ── Sheet reading for the scan ─────────────────────────────────────────────────────────────── */

interface TabRow {
  row: number; name: string; docNo: string; poNo: string; code: string; gst: string; address: string; city: string; state: string;
  /** p8: the row's document date (no fallback) and its document's FY (planFinancialYears; null = not known). */
  date: string | null; fy: string | null;
  /** p8, GRN tab: the row's 'P.o Date' as written, and its FY (rule R2). */
  poDateRaw: string; poFy: string | null;
}
/**
 * byDoc: document rows by fyKey(FY, number) (p8: numbers restart every 1 April); the Supplier
 * Master tab's rows by name. byPo: GRN tab rows by the PO number they name (FY by the P.o Date
 * is on each row).
 */
interface TabData { sheet: string; rows: TabRow[]; byDoc: Map<string, TabRow[]>; byPo: Map<string, TabRow[]> }

async function columnMapOf(sheet: string): Promise<ColumnMap[] | null> {
  const row = await queryOne<{ column_map: ColumnMap[] }>(
    'SELECT column_map FROM google_sheet_mappings WHERE sheet_name = $1', [sheet],
  );
  return row?.column_map ?? null;
}

async function readTab(
  reader: SheetReader, sheet: string, docField: string | null,
  /** p8: number (normalised) -> the FYs the ERP holds it in, for rows with a blank date. */
  erpFys: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): Promise<TabData> {
  const mapped = await columnMapOf(sheet);
  // The GRN tab's 'P.o Date' (the FY of the PO a row names) is read as the sync reads it.
  const columns = mapped && docField === 'grn_no' ? withImplicitColumns('grns', mapped) : mapped;
  if (!columns) throw new Error(`the ERP has no column mapping for the ${sheet} tab (restart the backend so it is seeded)`);
  const grid = await reader(sheet);
  const header = (grid[0] ?? []).map((c) => String(c ?? '').trim());
  const index = resolveColumns(header, columns);
  if (!index.has('supplier_name')) throw new Error(`the ${sheet} tab has no supplier name column`);
  if (docField && !index.has(docField)) throw new Error(`the ${sheet} tab has no ${docField === 'po_no' ? 'PO No' : 'GRN No'} column`);
  const cell = (r: unknown[], field: string) => {
    const i = index.get(field);
    return i === undefined ? '' : String(r[i] ?? '').trim();
  };
  const data: TabData = { sheet, rows: [], byDoc: new Map(), byPo: new Map() };
  grid.slice(1).forEach((r, i) => {
    const cells = r ?? [];
    const row: TabRow = {
      row: i + 2,
      name: cell(cells, 'supplier_name'),
      docNo: docField ? normalizeDocNo(cell(cells, docField)) : '',
      poNo: docField === 'grn_no' ? normalizeDocNo(cell(cells, 'po_no')) : '',
      code: cell(cells, 'supplier_code'),
      gst: cell(cells, 'gst_no'),
      address: cell(cells, 'address'),
      city: cell(cells, 'city'),
      state: cell(cells, 'state'),
      date: docField ? parseSheetDateOrNull(cell(cells, 'date')) : null,
      fy: null,
      poDateRaw: docField === 'grn_no' ? cell(cells, 'po_date') : '',
      poFy: null,
    };
    row.poFy = tryFinancialYearOf(parseSheetDateOrNull(row.poDateRaw));
    if (!row.name && !row.docNo) return;
    data.rows.push(row);
  });
  if (docField) {
    // p8: the FY of each row's document, as the sync decides it (a tab without a date column:
    // every such document was dated the day it was synced, so this FY).
    const plan = planFinancialYears(data.rows.map((r) => ({ no: r.docNo, date: r.date })), erpFys,
      index.has('date') ? null : currentFinancialYear());
    data.rows.forEach((r, i) => { r.fy = plan.fy[i] ?? null; });
  }
  for (const row of data.rows) {
    if (row.docNo) {
      const k = fyKey(row.fy, row.docNo);
      (data.byDoc.get(k) ?? data.byDoc.set(k, []).get(k)!).push(row);
    }
    if (row.poNo && row.poNo !== '-') (data.byPo.get(row.poNo) ?? data.byPo.set(row.poNo, []).get(row.poNo)!).push(row);
  }
  return data;
}

/** Distinct non-blank names of some tab rows, by normalised key (first spelling kept), with their rows. */
function namesOf(rows: TabRow[]): { name: string; rows: number[] }[] {
  const out = new Map<string, { name: string; rows: number[] }>();
  for (const r of rows) {
    const k = normalizeSupplierName(r.name);
    if (!k) continue;
    (out.get(k) ?? out.set(k, { name: r.name, rows: [] }).get(k)!).rows.push(r.row);
  }
  return [...out.values()];
}

/* ── The scan ───────────────────────────────────────────────────────────────────────────────── */

interface DocFact {
  type: DocumentType;
  id: number;
  no: string;
  supplierId: number;
  status: string;
  sourceValue: string | null;
  /** GRN: the POs it receives against (header po_id and its lines). */
  poIds: number[];
  /** p8: the document's financial year, and its date ('YYYY-MM-DD'). */
  fy: string;
  date: string;
}

interface OpenRow {
  id: number;
  status: string;
  reason: string;
  assessment: string;
  proposed_supplier_id: number | null;
  original_supplier_id: number;
  evidence: Evidence[];
  source_value: string | null;
  detected_by: 'SCAN' | 'SYNC' | 'MIGRATION';
}

export interface Finding {
  type: DocumentType;
  documentId: number;
  documentNo: string;
  supplierId: number;
  reason: ExceptionReason;
  assessment: ExceptionAssessment;
  proposedSupplierId: number | null;
  evidence: Evidence[];
  sourceValue: string | null;
  sourceRef: Record<string, unknown>;
}

export interface ScanResult {
  scanned: number;
  opened: number;
  refreshed: number;
  unchanged: number;
  /** OPEN rows the scan found nothing new for, left as they were (their evidence comes from a tab not read this time, or the finding no longer applies). */
  kept: number;
  byAssessment: Record<ExceptionAssessment, number>;
  sheetRead: boolean;
  sheetError?: string;
  tabsRead: string[];
  dryRun: boolean;
}

/** What makes two findings the same, ignoring row numbers (a sheet grows) and wording. */
function fingerprint(f: { reason: string; assessment: string; proposed: number | null; supplierId: number; evidence: Evidence[] }): string {
  const ev = f.evidence
    .map((e) => [e.source, normalizeSupplierName(e.value ?? ''), e.ref ?? '', e.supplierId ?? '', e.matchKind ?? ''].join('~'))
    .sort();
  return JSON.stringify([f.reason, f.assessment, f.proposed ?? null, Number(f.supplierId), ev]);
}

const addCandidate = (cands: Map<number, Evidence[]>, s: SupplierFact | undefined, e: Evidence) => {
  if (!s) return;
  const list = cands.get(s.id) ?? cands.set(s.id, []).get(s.id)!;
  list.push(e);
};

const supplierBits = (s: SupplierFact | undefined) =>
  (s ? { supplierId: s.id, supplierCode: s.code, supplierName: s.name } : {});

/**
 * Classifies a document on a supplier that is not VERIFIED: the evidence for each candidate
 * master supplier, then the orchestrator's rule (sheet-suppliers.mjs):
 *   - exactly one candidate, and (PO only) the PO tab does not name a supplier the master lacks:
 *     PROPOSED_STRONG with two or more pieces of evidence, or (PO) an EXACT/ALIAS/LOOSE match of
 *     the PO tab or the holder's own name; otherwise PROPOSED_SINGLE_SOURCE;
 *   - two or more candidates, or the PO tab naming a non-master supplier while other evidence
 *     names a master one: CONFLICTING_EVIDENCE (never a proposal);
 *   - nothing: SUPPLIER_MAPPING_UNVERIFIED.
 */
function classifyUnverified(
  doc: DocFact, idx: MasterIndex, ctx: ScanContext, openReason: string | undefined,
): Finding {
  const cur = idx.byId.get(doc.supplierId)!;
  const evidence: Evidence[] = [];
  const cands = new Map<number, Evidence[]>();
  let sheetNamesOther = false;
  let sourceValue: string | null = doc.sourceValue;
  let sourceRef: Record<string, unknown> = {};

  const ownTab = doc.type === 'PO' ? ctx.poTab : ctx.grnTab;
  const ownRows = ownTab?.byDoc.get(fyKey(doc.fy, normalizeDocNo(doc.no))) ?? [];
  if (ownTab) {
    const names = namesOf(ownRows);
    sourceRef = { sheet: ownTab.sheet, rows: ownRows.map((r) => r.row), readAt: ctx.readAt };
    if (names.length === 1) {
      const n = names[0]!;
      const m = idx.match(n.name);
      sourceValue = n.name;
      const e: Evidence = {
        source: doc.type === 'PO' ? 'PO_TAB' : 'GRN_TAB', ref: ownTab.sheet, row: n.rows[0], rows: n.rows, value: n.name,
        matchKind: evidenceMatchKind(m.kind), ...supplierBits(m.supplier),
        note: `The ${ownTab.sheet} tab names "${n.name}" for this ${docWord(doc.type)}: ${MATCH_WORDS[m.kind]}` +
          (m.supplier ? ` ${label(m.supplier)}.` : m.candidates ? ` (${m.candidates.map(label).join(', ')}).` : '.'),
      };
      evidence.push(e);
      addCandidate(cands, m.supplier, e);
      if (doc.type === 'PO' && !m.supplier) sheetNamesOther = true;
      const listed = ctx.supplierTab && !m.supplier ? ctx.supplierTab.byDoc.get(normalizeSupplierName(n.name)) : undefined;
      if (listed?.length) evidence.push(listedEvidence(listed[0]!));
    } else if (names.length > 1) {
      sourceValue = names.map((n) => n.name).join(' / ');
      evidence.push({
        source: doc.type === 'PO' ? 'PO_TAB' : 'GRN_TAB', ref: ownTab.sheet, rows: ownRows.map((r) => r.row),
        value: sourceValue, note: `The ${ownTab.sheet} tab names more than one supplier for this ${docWord(doc.type)}.`,
      });
    } else {
      evidence.push({
        source: doc.type === 'PO' ? 'PO_TAB' : 'GRN_TAB', ref: ownTab.sheet, rows: ownRows.map((r) => r.row), value: '',
        note: ownRows.length > 0
          ? `The ${ownTab.sheet} tab leaves the supplier blank for this ${docWord(doc.type)}.`
          : `This ${docWord(doc.type)} is not on the ${ownTab.sheet} tab.`,
      });
      if (ownRows.length > 0) sourceValue = '';
    }
  }

  // The holder's own name (a sync holder's name is the cell it was made from). Placeholders
  // ('General Supplier', SUP-UNSPECIFIED) are not names of anyone.
  if (!PLACEHOLDER_ORIGINS.has(cur.origin)) {
    const own = cur.name.replace(HOLDER_SUFFIX, '');
    const m = idx.match(own);
    if (m.supplier) {
      const e: Evidence = {
        source: 'HOLDER_NAME', value: own, matchKind: evidenceMatchKind(m.kind), ...supplierBits(m.supplier),
        note: `The unverified record's own name "${own}" is ${MATCH_WORDS[m.kind]} ${label(m.supplier)}.`,
      };
      evidence.push(e);
      addCandidate(cands, m.supplier, e);
    } else if (ctx.supplierTab && cur.origin === 'SYNC_UNMATCHED') {
      const listed = ctx.supplierTab.byDoc.get(normalizeSupplierName(own));
      if (listed?.length && !evidence.some((e) => e.source === 'SUPPLIER_MASTER_TAB')) evidence.push(listedEvidence(listed[0]!));
    }
  }

  if (doc.type === 'PO') {
    // Receipts: posted ERP GRNs against this PO on a verified supplier.
    const bySupplier = new Map<number, string[]>();
    for (const g of ctx.grnsOfPo.get(doc.id) ?? []) {
      if (g.status !== 'POSTED') continue;
      const s = idx.byId.get(g.supplierId);
      if (!idx.isTarget(s)) continue;
      (bySupplier.get(s.id) ?? bySupplier.set(s.id, []).get(s.id)!).push(g.no);
    }
    for (const [sid, grnNos] of bySupplier) {
      const s = idx.byId.get(sid)!;
      const e: Evidence = {
        source: 'ERP_GRN', ref: grnNos.join(', '), ...supplierBits(s),
        note: `Posted GRN ${grnNos.join(', ')} against this PO is on ${label(s)}.`,
      };
      evidence.push(e);
      addCandidate(cands, s, e);
    }
    // Store GRN tab rows naming this PO.
    if (ctx.grnTab) {
      for (const n of namesOf(rowsNamingPo(ctx.grnTab, doc, ctx))) {
        const m = idx.match(n.name);
        const e: Evidence = {
          source: 'GRN_TAB', ref: GRN_TAB, row: n.rows[0], rows: n.rows, value: n.name,
          matchKind: evidenceMatchKind(m.kind), ...supplierBits(m.supplier),
          note: `Store GRN row(s) naming this PO name "${n.name}"` + (m.supplier ? `: ${MATCH_WORDS[m.kind]} ${label(m.supplier)}.` : ', which is not in the Supplier Master.'),
        };
        evidence.push(e);
        addCandidate(cands, m.supplier, e);
      }
    }
  } else {
    // A GRN: the PO(s) it receives against, else the PO the GRN tab names.
    const poIds = doc.poIds.length > 0 ? doc.poIds : tabNamedPo(ownRows, ctx);
    const fromTab = doc.poIds.length === 0;
    for (const pid of poIds) {
      const po = ctx.pos.get(pid);
      if (!po) continue;
      const s = idx.byId.get(po.supplierId);
      const e: Evidence = {
        source: fromTab ? 'GRN_TAB' : 'ERP_PO', ref: po.no, ...supplierBits(idx.isTarget(s) ? s : undefined),
        note: (fromTab ? `The GRN tab names PO ${po.no}, ` : `Its PO ${po.no} `) +
          (idx.isTarget(s) ? `is on ${label(s)}.` : `is on ${s ? label(s) : 'an unknown supplier'}, which is not verified either.`),
      };
      evidence.push(e);
      if (idx.isTarget(s)) addCandidate(cands, s, e);
    }
  }

  const list = [...cands];
  let assessment: ExceptionAssessment;
  let proposed: number | null = null;
  if (list.length === 1 && !sheetNamesOther) {
    const [sid, items] = list[0]!;
    proposed = sid;
    const strongMatch = doc.type === 'PO'
      && items.some((e) => (e.source === 'PO_TAB' || e.source === 'HOLDER_NAME') && e.matchKind != null);
    assessment = items.length >= 2 || strongMatch ? 'PROPOSED_STRONG' : 'PROPOSED_SINGLE_SOURCE';
  } else if (list.length >= 1) {
    assessment = 'CONFLICTING_EVIDENCE';
  } else {
    assessment = 'SUPPLIER_MAPPING_UNVERIFIED';
  }

  const reason: ExceptionReason = openReason && openReason !== 'DOCUMENT_DISAGREES' && (EXCEPTION_REASONS as readonly string[]).includes(openReason)
    ? openReason as ExceptionReason
    : PLACEHOLDER_ORIGINS.has(cur.origin) ? 'PLACEHOLDER_SUPPLIER' : 'NO_MASTER_MATCH';
  return {
    type: doc.type, documentId: doc.id, documentNo: doc.no, supplierId: doc.supplierId, reason, assessment,
    proposedSupplierId: proposed, evidence, sourceValue, sourceRef,
  };
}

function listedEvidence(r: TabRow): Evidence {
  const bits = [r.code && `code ${r.code}`, r.gst && `GSTIN ${r.gst}`, [r.city, r.state].filter(Boolean).join(', ')].filter(Boolean).join(', ');
  return {
    source: 'SUPPLIER_MASTER_TAB', ref: SUPPLIER_TAB, row: r.row, value: r.name,
    note: `"${r.name}" is listed on the sheet's Supplier Master tab${bits ? ` (${bits})` : ''} but not in the ERP's Supplier Master: ` +
      'if it is a genuine supplier, confirm it as new.',
  };
}

/**
 * p8: the ERP PO a GRN tab row names, by rule R2 (google-sync/fy-rules.ts): its number, the FY
 * of its 'P.o Date' and the row's GRN date choose among the ERP POs of that number (one per FY).
 * Null when the ERP holds none, or the row does not tell which.
 */
function poOfTabRow(r: TabRow, ctx: ScanContext): number | null {
  if (!r.poNo || r.poNo === '-') return null;
  const cands = (ctx.poIdsByNo.get(r.poNo) ?? []).map((id) => ctx.pos.get(id)!)
    .map((p) => ({ id: p.id, poNo: p.no, fy: p.fy, poDate: p.date, holdsItem: true }));
  const c = choosePoForGrn(cands, r.poDateRaw || null, r.poFy, r.date);
  return 'po' in c ? c.po.id : null;
}

/** p8: the GRN tab rows that name this PO (its number, and its FY by rule R2). */
function rowsNamingPo(tab: TabData, po: DocFact, ctx: ScanContext): TabRow[] {
  return (tab.byPo.get(normalizeDocNo(po.no)) ?? []).filter((r) => poOfTabRow(r, ctx) === po.id);
}

/** The single ERP PO the GRN tab rows name in their Po No column, if exactly one. */
function tabNamedPo(rows: TabRow[], ctx: ScanContext): number[] {
  const named = [...new Set(rows.filter((r) => r.poNo && r.poNo !== '-').map((r) => poOfTabRow(r, ctx)))];
  if (named.length !== 1 || named[0] == null) return [];
  return [named[0]];
}

interface ScanContext {
  pos: Map<number, DocFact>;
  /** p8: normalised PO number -> the ERP POs of that number (one per financial year). */
  poIdsByNo: Map<string, number[]>;
  grnsOfPo: Map<number, DocFact[]>;
  poTab?: TabData;
  grnTab?: TabData;
  supplierTab?: TabData;
  readAt: string;
}

/**
 * A document on a VERIFIED supplier that disagrees with other evidence: a GRN whose PO is on
 * another verified supplier, or a tab row naming (exactly, or through a merged alias) another
 * verified supplier. Never a proposal to apply in bulk: CONFLICTING_EVIDENCE.
 */
function classifyVerified(doc: DocFact, idx: MasterIndex, ctx: ScanContext): Finding | null {
  const cur = idx.byId.get(doc.supplierId)!;
  const evidence: Evidence[] = [];
  const others = new Set<number>();
  let sourceValue: string | null = doc.sourceValue;
  let sourceRef: Record<string, unknown> = {};
  if (doc.type === 'GRN') {
    for (const pid of doc.poIds) {
      const po = ctx.pos.get(pid);
      if (!po || po.supplierId === doc.supplierId) continue;
      const s = idx.byId.get(po.supplierId);
      if (!idx.isTarget(s)) continue; // the PO's own register row covers a PO on an unverified record
      others.add(s.id);
      evidence.push({
        source: 'ERP_PO', ref: po.no, ...supplierBits(s),
        note: `This GRN is on ${label(cur)}, but its PO ${po.no} is on ${label(s)}. A GRN takes its PO's supplier.`,
      });
    }
  }
  const tab = doc.type === 'PO' ? ctx.poTab : ctx.grnTab;
  if (tab) {
    const rows = tab.byDoc.get(fyKey(doc.fy, normalizeDocNo(doc.no))) ?? [];
    const names = namesOf(rows);
    if (names.length === 1) {
      const n = names[0]!;
      const s = idx.sure(n.name);
      if (s && s.id !== doc.supplierId) {
        others.add(s.id);
        sourceValue = n.name;
        sourceRef = { sheet: tab.sheet, rows: rows.map((r) => r.row), readAt: ctx.readAt };
        evidence.push({
          source: doc.type === 'PO' ? 'PO_TAB' : 'GRN_TAB', ref: tab.sheet, row: n.rows[0], rows: n.rows, value: n.name,
          matchKind: 'EXACT', ...supplierBits(s),
          note: `The ${tab.sheet} tab names ${label(s)} for this ${docWord(doc.type)}, but the ERP has it on ${label(cur)}.`,
        });
      }
    }
  }
  if (others.size === 0) return null;
  return {
    type: doc.type, documentId: doc.id, documentNo: doc.no, supplierId: doc.supplierId,
    reason: 'DOCUMENT_DISAGREES', assessment: 'CONFLICTING_EVIDENCE',
    proposedSupplierId: others.size === 1 ? [...others][0]! : null,
    evidence, sourceValue, sourceRef,
  };
}

export interface ScanOptions {
  dryRun: boolean;
  /** Reads a tab; null = Google is not configured (database evidence only). */
  reader: SheetReader | null;
  /** Why there is no reader, reported as sheetError. */
  readerUnavailableReason?: string;
  actor: AuditActor;
}

/** Loads the facts, reads the tabs, classifies every document in scope. Writes nothing. */
export async function buildFindings(reader: SheetReader | null): Promise<{
  findings: Finding[]; scanned: number; tabsRead: string[]; errors: string[];
}> {
  const suppliers = await query<{ id: number; supplier_code: string; supplier_name: string; verification_status: Verification; origin: string; is_active: boolean; deleted_at: string | null; merged_into_supplier_id: number | null; gst_no: string | null }>(
    `SELECT id, supplier_code, supplier_name, verification_status, origin, is_active, deleted_at, merged_into_supplier_id, gst_no FROM suppliers`,
  );
  const idx = new MasterIndex(suppliers.map((s) => ({
    id: Number(s.id), code: s.supplier_code, name: s.supplier_name, verification: s.verification_status, origin: s.origin,
    active: Boolean(s.is_active), deleted: s.deleted_at != null, mergedInto: s.merged_into_supplier_id == null ? null : Number(s.merged_into_supplier_id),
    gst: s.gst_no ?? '',
  })));

  const poRows = await query<{ id: number; po_no: string; supplier_id: number; status: string; supplier_source_value: string | null; financial_year: string; po_date: string }>(
    `SELECT id, po_no, supplier_id, status, supplier_source_value, financial_year, to_char(po_date, 'YYYY-MM-DD') AS po_date FROM purchase_order_headers`,
  );
  const grnRows = await query<{ id: number; grn_no: string; supplier_id: number; status: string; po_id: number | null; supplier_source_value: string | null; financial_year: string; grn_date: string }>(
    `SELECT id, grn_no, supplier_id, status, po_id, supplier_source_value, financial_year, to_char(grn_date, 'YYYY-MM-DD') AS grn_date FROM grn_headers`,
  );
  // A line removed from its GRN (migration 147) no longer ties the GRN to that PO (evidence, grnsOfPo).
  const links = await query<{ grn_id: number; po_id: number }>(
    `SELECT DISTINCT gl.grn_id, pol.po_id FROM grn_lines gl JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
      WHERE gl.voided_at IS NULL`,
  );
  const poLinks = new Map<number, Set<number>>();
  for (const g of grnRows) if (g.po_id != null) (poLinks.get(Number(g.id)) ?? poLinks.set(Number(g.id), new Set()).get(Number(g.id))!).add(Number(g.po_id));
  for (const l of links) (poLinks.get(Number(l.grn_id)) ?? poLinks.set(Number(l.grn_id), new Set()).get(Number(l.grn_id))!).add(Number(l.po_id));

  const pos = new Map<number, DocFact>();
  const poIdsByNo = new Map<string, number[]>();
  for (const p of poRows) {
    const d: DocFact = {
      type: 'PO', id: Number(p.id), no: p.po_no, supplierId: Number(p.supplier_id), status: p.status, sourceValue: p.supplier_source_value, poIds: [],
      fy: p.financial_year, date: p.po_date,
    };
    pos.set(d.id, d);
    const k = normalizeDocNo(p.po_no);
    (poIdsByNo.get(k) ?? poIdsByNo.set(k, []).get(k)!).push(d.id);
  }
  const grns: DocFact[] = grnRows.map((g) => ({
    type: 'GRN', id: Number(g.id), no: g.grn_no, supplierId: Number(g.supplier_id), status: g.status,
    sourceValue: g.supplier_source_value, poIds: [...(poLinks.get(Number(g.id)) ?? [])].sort((a, b) => a - b),
    fy: g.financial_year, date: g.grn_date,
  }));
  /** p8: number -> the FYs the ERP holds it in (a tab row with a blank date takes the only one). */
  const fysOf = (docs: Iterable<DocFact>) => {
    const m = new Map<string, Set<string>>();
    for (const d of docs) {
      const k = normalizeDocNo(d.no);
      (m.get(k) ?? m.set(k, new Set()).get(k)!).add(d.fy);
    }
    return m;
  };
  const grnsOfPo = new Map<number, DocFact[]>();
  for (const g of grns) for (const pid of g.poIds) (grnsOfPo.get(pid) ?? grnsOfPo.set(pid, []).get(pid)!).push(g);

  const ctx: ScanContext = { pos, poIdsByNo, grnsOfPo, readAt: new Date().toISOString() };
  const tabsRead: string[] = [];
  const errors: string[] = [];
  if (reader) {
    const attempt = async (sheet: string, field: string | null, erpFys?: Map<string, Set<string>>): Promise<TabData | undefined> => {
      try {
        const t = await readTab(reader, sheet, field, erpFys);
        tabsRead.push(sheet);
        return t;
      } catch (err) {
        errors.push(`${sheet}: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      }
    };
    ctx.poTab = await attempt(PO_TAB, 'po_no', fysOf(pos.values()));
    ctx.grnTab = await attempt(GRN_TAB, 'grn_no', fysOf(grns));
    const st = await attempt(SUPPLIER_TAB, null);
    if (st) {
      // The Supplier Master tab is looked up by name.
      for (const r of st.rows) {
        const k = normalizeSupplierName(r.name);
        if (k) (st.byDoc.get(k) ?? st.byDoc.set(k, []).get(k)!).push(r);
      }
      ctx.supplierTab = st;
    }
  }

  const open = await query<{ po_id: number | null; grn_id: number | null; reason: string }>(
    `SELECT po_id, grn_id, reason FROM supplier_mapping_exceptions WHERE status = 'OPEN'`,
  );
  const openReason = new Map<string, string>();
  for (const o of open) openReason.set(o.po_id != null ? `PO:${o.po_id}` : `GRN:${o.grn_id}`, o.reason);

  const findings: Finding[] = [];
  let scanned = 0;
  for (const doc of [...pos.values(), ...grns]) {
    const s = idx.byId.get(doc.supplierId);
    if (!s) continue; // the foreign key makes this impossible; /verify reports SUPPLIER_MISSING
    if (s.verification !== 'VERIFIED') {
      scanned += 1;
      findings.push(classifyUnverified(doc, idx, ctx, openReason.get(`${doc.type}:${doc.id}`)));
    } else {
      const f = classifyVerified(doc, idx, ctx);
      if (f) { scanned += 1; findings.push(f); }
    }
  }
  return { findings, scanned, tabsRead, errors };
}

export async function scanSupplierMapping(opts: ScanOptions): Promise<ScanResult> {
  const { findings, scanned, tabsRead, errors } = await buildFindings(opts.reader);
  const readSet = new Set(tabsRead);
  const byAssessment = Object.fromEntries(EXCEPTION_ASSESSMENTS.map((a) => [a, 0])) as Record<ExceptionAssessment, number>;
  const result: ScanResult = {
    scanned, opened: 0, refreshed: 0, unchanged: 0, kept: 0, byAssessment,
    sheetRead: tabsRead.length > 0, tabsRead, dryRun: opts.dryRun,
  };
  const sheetError = [opts.reader ? null : (opts.readerUnavailableReason ?? 'Google Sheets is not configured.'), ...errors]
    .filter(Boolean).join(' ');
  if (sheetError) result.sheetError = `${sheetError} The scan used the database evidence only for what it could not read.`.trim();

  const write = async (tx: Queryable) => {
    const rows = await txQuery<OpenRow & { po_id: number | null; grn_id: number | null; resolved_at: string | null }>(
      tx,
      `SELECT DISTINCT ON (COALESCE(po_id, -grn_id)) *
         FROM supplier_mapping_exceptions
        ORDER BY COALESCE(po_id, -grn_id), (status = 'OPEN') DESC, id DESC`,
    );
    const latest = new Map(rows.map((r) => [r.po_id != null ? `PO:${r.po_id}` : `GRN:${r.grn_id}`, r]));
    const seen = new Set<string>();
    for (const f of findings) {
      const key = `${f.type}:${f.documentId}`;
      seen.add(key);
      const prev = latest.get(key);
      const fp = fingerprint({ reason: f.reason, assessment: f.assessment, proposed: f.proposedSupplierId, supplierId: f.supplierId, evidence: f.evidence });
      const upsert = async (detectedBy: 'SCAN' | 'SYNC' | 'MIGRATION') => {
        if (opts.dryRun) return;
        await recordSupplierException(tx, {
          documentType: f.type, poId: f.type === 'PO' ? f.documentId : undefined, grnId: f.type === 'GRN' ? f.documentId : undefined,
          documentNo: f.documentNo, originalSupplierId: f.supplierId, sourceValue: f.sourceValue as unknown as string,
          sourceRef: f.sourceRef, reason: f.reason, assessment: f.assessment, evidence: f.evidence as unknown as Array<Record<string, unknown>>,
          proposedSupplierId: f.proposedSupplierId, detectedBy,
        });
      };
      if (prev && prev.status === 'OPEN') {
        // A row whose evidence came from a tab this scan could not read keeps that evidence.
        const fromUnread = (prev.evidence ?? []).some((e) => {
          const tab = TAB_OF_SOURCE[e.source];
          return tab != null && !readSet.has(tab);
        });
        if (fromUnread) { result.kept += 1; byAssessment[prev.assessment as ExceptionAssessment] += 1; continue; }
        const same = fingerprint({
          reason: prev.reason, assessment: prev.assessment, proposed: prev.proposed_supplier_id == null ? null : Number(prev.proposed_supplier_id),
          supplierId: Number(prev.original_supplier_id), evidence: prev.evidence ?? [],
        }) === fp && (prev.source_value ?? null) === (f.sourceValue ?? null);
        await upsert(prev.detected_by);
        if (same) result.unchanged += 1; else result.refreshed += 1;
        byAssessment[f.assessment] += 1;
        continue;
      }
      if (prev && prev.status === 'DISMISSED' && Number(prev.original_supplier_id) === f.supplierId) {
        const same = fingerprint({
          reason: prev.reason, assessment: prev.assessment, proposed: prev.proposed_supplier_id == null ? null : Number(prev.proposed_supplier_id),
          supplierId: Number(prev.original_supplier_id), evidence: prev.evidence ?? [],
        }) === fp;
        if (same) { result.unchanged += 1; continue; } // dismissed with this very evidence: stays dismissed
      }
      await upsert('SCAN');
      result.opened += 1;
      byAssessment[f.assessment] += 1;
    }
    for (const [key, prev] of latest) {
      if (prev.status === 'OPEN' && !seen.has(key)) {
        result.kept += 1;
        byAssessment[prev.assessment as ExceptionAssessment] += 1;
      }
    }
    if (!opts.dryRun) {
      await auditIn(tx, {
        actor: opts.actor, action: 'UPDATE', entity: 'supplier_mapping', entityLabel: 'Supplier mapping scan',
        after: { ...result, byAssessment: { ...byAssessment } },
        message: `Supplier mapping scan: ${result.scanned} document(s) examined, ${result.opened} exception(s) opened, ` +
          `${result.refreshed} refreshed, ${result.unchanged} unchanged, ${result.kept} kept. ` +
          (result.sheetRead ? `Tabs read: ${tabsRead.join(', ')}.` : 'Database evidence only.') +
          ' No document was changed.',
      });
    }
  };
  const { withTransaction } = await import('../../db/index.js');
  await withTransaction(write);
  return result;
}

/* ── The register: reads ────────────────────────────────────────────────────────────────────── */

const SORTABLE: Record<string, string> = {
  documentNo: 'e.document_no',
  documentType: 'e.document_type',
  status: 'e.status',
  assessment: 'e.assessment',
  reason: 'e.reason',
  firstSeenAt: 'e.first_seen_at',
  lastSeenAt: 'e.last_seen_at',
  resolvedAt: 'e.resolved_at',
  supplier: 'cs.supplier_name',
  proposedSupplier: 'ps.supplier_name',
};

export const exceptionListSchema = listQuerySchema.extend({
  status: csvArray,
  assessment: csvArray,
  reason: csvArray,
  documentType: z.enum(['PO', 'GRN']).optional(),
  supplier: csvIdArray,
  q: z.string().trim().max(200).optional(),
});
export type ExceptionListQuery = z.infer<typeof exceptionListSchema>;

export const EXCEPTION_FROM = `
  FROM supplier_mapping_exceptions e
  LEFT JOIN purchase_order_headers h ON h.id = e.po_id
  LEFT JOIN grn_headers g ON g.id = e.grn_id
  JOIN suppliers cs ON cs.id = COALESCE(h.supplier_id, g.supplier_id)
  LEFT JOIN suppliers ps ON ps.id = e.proposed_supplier_id
  LEFT JOIN suppliers rs ON rs.id = e.resolved_supplier_id
  LEFT JOIN users ru ON ru.id = e.resolved_by`;

export const EXCEPTION_COLUMNS = `
  e.id, e.document_type, e.po_id, e.grn_id, e.document_no, e.status, e.reason, e.assessment, e.source_value,
  e.source_ref, e.evidence, e.detected_by, e.first_seen_at, e.last_seen_at, e.resolution_note, e.resolved_at,
  e.original_supplier_id, e.original_supplier_code, e.original_supplier_name,
  cs.id AS cur_id, cs.supplier_code AS cur_code, cs.supplier_name AS cur_name, cs.verification_status AS cur_verification,
  ps.id AS prop_id, ps.supplier_code AS prop_code, ps.supplier_name AS prop_name, ps.verification_status AS prop_verification,
  rs.id AS res_id, rs.supplier_code AS res_code, rs.supplier_name AS res_name, rs.verification_status AS res_verification,
  ru.id AS resolved_by_id, ru.employee_name AS resolved_by_name,
  COALESCE(h.po_date, g.grn_date) AS document_date, COALESCE(h.status, g.status) AS document_status`;

/** The register list's filter, shared with its export (io/datasets.ts supplier-exceptions). */
export function buildExceptionFilter(q: Partial<ExceptionListQuery>, skip: { status?: boolean; assessment?: boolean } = {}): SqlBuilder {
  const b = new SqlBuilder();
  if (!skip.status) b.addIn('e.status', q.status);
  if (!skip.assessment) b.addIn('e.assessment', q.assessment);
  b.addIn('e.reason', q.reason);
  b.add('e.document_type = ?', q.documentType);
  if (q.supplier?.length) {
    const p = b.push(q.supplier);
    b.addRaw(`(e.original_supplier_id = ANY(${p}) OR cs.id = ANY(${p}) OR e.proposed_supplier_id = ANY(${p}) OR e.resolved_supplier_id = ANY(${p}))`);
  }
  const term = q.q || q.search;
  if (term) {
    const p = b.push(`%${term.toLowerCase()}%`);
    b.addRaw(
      `(lower(e.document_no) LIKE ${p} OR lower(COALESCE(e.source_value, '')) LIKE ${p} ` +
      `OR lower(e.original_supplier_name) LIKE ${p} OR lower(e.original_supplier_code) LIKE ${p} ` +
      `OR lower(cs.supplier_name) LIKE ${p} OR lower(cs.supplier_code) LIKE ${p} ` +
      `OR lower(COALESCE(ps.supplier_name, '')) LIKE ${p} OR lower(COALESCE(e.resolution_note, '')) LIKE ${p})`,
    );
  }
  return b;
}

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const ref = (id: unknown, code: unknown, name: unknown, verification?: unknown) => (id == null ? null : {
  id: Number(id), code: String(code ?? ''), name: String(name ?? ''),
  ...(verification !== undefined ? { verificationStatus: verification as Verification } : {}),
});

export function toExceptionRow(r: Row) {
  return {
    id: Number(r.id),
    documentType: r.document_type as DocumentType,
    poId: r.po_id == null ? null : Number(r.po_id),
    grnId: r.grn_id == null ? null : Number(r.grn_id),
    documentNo: r.document_no as string,
    documentDate: r.document_date ?? null,
    documentStatus: r.document_status ?? null,
    status: r.status as string,
    reason: r.reason as string,
    assessment: r.assessment as string,
    sourceValue: r.source_value as string | null,
    detectedBy: r.detected_by as string,
    firstSeenAt: r.first_seen_at,
    lastSeenAt: r.last_seen_at,
    originalSupplier: ref(r.original_supplier_id, r.original_supplier_code, r.original_supplier_name)!,
    currentSupplier: ref(r.cur_id, r.cur_code, r.cur_name, r.cur_verification)!,
    proposedSupplier: ref(r.prop_id, r.prop_code, r.prop_name, r.prop_verification),
    resolvedSupplier: ref(r.res_id, r.res_code, r.res_name, r.res_verification),
    resolutionNote: r.resolution_note as string,
    resolvedBy: r.resolved_by_id == null ? null : { id: Number(r.resolved_by_id), name: String(r.resolved_by_name ?? '') },
    resolvedAt: r.resolved_at ?? null,
    evidenceCount: Array.isArray(r.evidence) ? r.evidence.length : 0,
  };
}
export type ExceptionRow = ReturnType<typeof toExceptionRow>;

export async function listExceptions(q: ExceptionListQuery) {
  const b = buildExceptionFilter(q);
  const total = Number((await queryOne<{ n: string }>(`SELECT COUNT(*) AS n ${EXCEPTION_FROM} ${b.where()}`, b.params))?.n ?? 0);
  const dir = q.sortDir === 'asc' ? 'ASC' : 'DESC';
  const order = `${(q.sortBy && SORTABLE[q.sortBy]) || SORTABLE.lastSeenAt} ${dir}`;
  const limit = b.push(q.pageSize);
  const offset = b.push((q.page - 1) * q.pageSize);
  const rows = await query<Row>(
    `SELECT ${EXCEPTION_COLUMNS} ${EXCEPTION_FROM} ${b.where()} ORDER BY ${order}, e.id DESC LIMIT ${limit} OFFSET ${offset}`,
    b.params,
  );
  // Tiles: rows per status under the other filters, and OPEN rows per assessment.
  const sb = buildExceptionFilter(q, { status: true });
  const byStatusRows = await query<{ status: string; n: string }>(
    `SELECT e.status, COUNT(*) AS n ${EXCEPTION_FROM} ${sb.where()} GROUP BY e.status`, sb.params,
  );
  const ab = buildExceptionFilter(q, { status: true, assessment: true });
  ab.addRaw(`e.status = 'OPEN'`);
  const byAssessmentRows = await query<{ assessment: string; n: string }>(
    `SELECT e.assessment, COUNT(*) AS n ${EXCEPTION_FROM} ${ab.where()} GROUP BY e.assessment`, ab.params,
  );
  const byStatus = Object.fromEntries(EXCEPTION_STATUSES.map((s) => [s, 0])) as Record<string, number>;
  for (const r of byStatusRows) byStatus[r.status] = Number(r.n);
  const byAssessment = Object.fromEntries(EXCEPTION_ASSESSMENTS.map((s) => [s, 0])) as Record<string, number>;
  for (const r of byAssessmentRows) byAssessment[r.assessment] = Number(r.n);
  return { rows: rows.map(toExceptionRow), total, totals: { byStatus, byAssessment } };
}

export async function getException(id: number) {
  const r = await queryOne<Row>(`SELECT ${EXCEPTION_COLUMNS} ${EXCEPTION_FROM} WHERE e.id = $1`, [id]);
  if (!r) throw NotFoundError('Supplier exception');
  const linkedGrns = r.document_type === 'PO'
    ? await query<Row>(
      `SELECT g.id, g.grn_no, g.grn_date, g.status, g.supplier_id, s.supplier_code, s.supplier_name, s.verification_status,
              (SELECT x.id FROM supplier_mapping_exceptions x WHERE x.grn_id = g.id AND x.status = 'OPEN') AS open_exception_id
         FROM grn_headers g JOIN suppliers s ON s.id = g.supplier_id
        WHERE g.po_id = $1
           OR EXISTS (SELECT 1 FROM grn_lines gl JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
                       WHERE gl.grn_id = g.id AND pol.po_id = $1 AND gl.voided_at IS NULL) -- a removed line (migration 147) links nothing
        ORDER BY g.grn_date, g.id`,
      [r.po_id],
    )
    : [];
  const linkedPos = r.document_type === 'GRN'
    ? await query<Row>(
      `SELECT DISTINCT p.id, p.po_no, p.po_date, p.status, p.supplier_id, s.supplier_code, s.supplier_name, s.verification_status,
              (SELECT x.id FROM supplier_mapping_exceptions x WHERE x.po_id = p.id AND x.status = 'OPEN') AS open_exception_id
         FROM purchase_order_headers p JOIN suppliers s ON s.id = p.supplier_id
        WHERE p.id = (SELECT po_id FROM grn_headers WHERE id = $1)
           OR p.id IN (SELECT pol.po_id FROM grn_lines gl JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
                        WHERE gl.grn_id = $1 AND gl.voided_at IS NULL) -- a removed line (migration 147) links nothing
        ORDER BY p.po_no`,
      [r.grn_id],
    )
    : [];
  const history = await query<Row>(
    `SELECT ${EXCEPTION_COLUMNS} ${EXCEPTION_FROM}
      WHERE ${r.document_type === 'PO' ? 'e.po_id' : 'e.grn_id'} = $1 AND e.id <> $2 ORDER BY e.id DESC`,
    [r.po_id ?? r.grn_id, id],
  );
  return {
    ...toExceptionRow(r),
    evidence: (r.evidence ?? []) as Evidence[],
    sourceRef: r.source_ref ?? {},
    linkedGrns: linkedGrns.map((g) => ({
      id: Number(g.id), grnNo: g.grn_no, grnDate: g.grn_date, status: g.status, supplierId: Number(g.supplier_id),
      supplierCode: g.supplier_code, supplierName: g.supplier_name, supplierVerification: g.verification_status,
      openExceptionId: g.open_exception_id == null ? null : Number(g.open_exception_id),
    })),
    linkedPos: linkedPos.map((p) => ({
      id: Number(p.id), poNo: p.po_no, poDate: p.po_date, status: p.status, supplierId: Number(p.supplier_id),
      supplierCode: p.supplier_code, supplierName: p.supplier_name, supplierVerification: p.verification_status,
      openExceptionId: p.open_exception_id == null ? null : Number(p.open_exception_id),
    })),
    history: history.map(toExceptionRow),
  };
}

/** The OPEN register row of a document, for the PO/GRN screens' banner. */
export async function openExceptionOf(type: DocumentType, id: number): Promise<number | null> {
  const row = await queryOne<{ id: number }>(
    `SELECT id FROM supplier_mapping_exceptions WHERE ${type === 'PO' ? 'po_id' : 'grn_id'} = $1 AND status = 'OPEN'`, [id],
  );
  return row ? Number(row.id) : null;
}

/* ── Corrections ────────────────────────────────────────────────────────────────────────────── */

interface ExceptionLock {
  id: number;
  document_type: DocumentType;
  po_id: number | null;
  grn_id: number | null;
  document_no: string;
  status: string;
  reason: string;
  assessment: string;
  evidence: Evidence[];
  proposed_supplier_id: number | null;
  original_supplier_id: number;
  source_value: string | null;
  detected_by: 'SCAN' | 'SYNC' | 'MIGRATION';
  resolved_at: string | null;
}

async function lockException(tx: Queryable, id: number): Promise<ExceptionLock> {
  const e = await txQueryOne<ExceptionLock>(tx, 'SELECT * FROM supplier_mapping_exceptions WHERE id = $1 FOR UPDATE', [id]);
  if (!e) throw NotFoundError('Supplier exception');
  if (e.status !== 'OPEN') {
    throw ConflictError(
      `The exception for ${e.document_type} ${e.document_no} was already resolved (${e.status.replace(/_/g, ' ').toLowerCase()}). ` +
        'Reload the list to see what was done.',
      { status: e.status },
    );
  }
  return e;
}

interface DocHeader { id: number; no: string; supplier_id: number; status: string }

async function lockDocument(tx: Queryable, type: DocumentType, id: number): Promise<DocHeader> {
  const row = type === 'PO'
    ? await txQueryOne<DocHeader>(tx, 'SELECT id, po_no AS no, supplier_id, status FROM purchase_order_headers WHERE id = $1 FOR UPDATE', [id])
    : await txQueryOne<DocHeader>(tx, 'SELECT id, grn_no AS no, supplier_id, status FROM grn_headers WHERE id = $1 FOR UPDATE', [id]);
  if (!row) throw NotFoundError(type === 'PO' ? 'Purchase order' : 'GRN');
  return { ...row, id: Number(row.id), supplier_id: Number(row.supplier_id) };
}

interface Follower { id: number; grn_no: string; supplier_id: number; status: string }

/** The GRNs of a PO: header po_id, or a line received against one of its lines (a removed line, migration 147, is not). */
async function grnsOfPo(tx: Queryable, poId: number): Promise<Follower[]> {
  return (await txQuery<Follower>(
    tx,
    `SELECT g.id, g.grn_no, g.supplier_id, g.status FROM grn_headers g
      WHERE g.po_id = $1
         OR EXISTS (SELECT 1 FROM grn_lines gl JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
                     WHERE gl.grn_id = g.id AND pol.po_id = $1 AND gl.voided_at IS NULL)
      ORDER BY g.id`,
    [poId],
  )).map((g) => ({ ...g, id: Number(g.id), supplier_id: Number(g.supplier_id) }));
}

/** The POs a GRN receives against (header po_id and its lines, a removed line excepted: migration 147), with their suppliers. */
async function posOfGrn(tx: Queryable, grnId: number): Promise<{ id: number; po_no: string; supplier_id: number; verification_status: Verification; supplier_code: string; supplier_name: string }[]> {
  return (await txQuery<{ id: number; po_no: string; supplier_id: number; verification_status: Verification; supplier_code: string; supplier_name: string }>(
    tx,
    `SELECT DISTINCT p.id, p.po_no, p.supplier_id, s.verification_status, s.supplier_code, s.supplier_name
       FROM purchase_order_headers p JOIN suppliers s ON s.id = p.supplier_id
      WHERE p.id = (SELECT po_id FROM grn_headers WHERE id = $1)
         OR p.id IN (SELECT pol.po_id FROM grn_lines gl JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
                      WHERE gl.grn_id = $1 AND gl.voided_at IS NULL)
      ORDER BY p.po_no`,
    [grnId],
  )).map((p) => ({ ...p, id: Number(p.id), supplier_id: Number(p.supplier_id) }));
}

export interface CorrectionPlan {
  exception: ExceptionLock;
  document: DocHeader;
  from: SupplierState;
  to: SupplierState;
  /** GRNs of a PO on the same supplier: they move with it. */
  movers: Follower[];
  /** GRNs of a PO on a third supplier: they stay, and get a DOCUMENT_DISAGREES row. */
  disagreeing: Follower[];
}

/**
 * Everything a correction would do, checked: the exception is OPEN, the document is still on the
 * supplier the user saw, the target is a VERIFIED active record, a moving GRN holds no other PO of
 * another supplier, and a GRN corrected alone does not leave its verified PO's supplier. Throws the
 * plain-language refusal; changes nothing (rows are only locked).
 */
export async function planCorrection(
  tx: Queryable, exceptionId: number, supplierId: number, expectedOriginalSupplierId: number,
): Promise<CorrectionPlan> {
  const exception = await lockException(tx, exceptionId);
  const type = exception.document_type;
  const document = await lockDocument(tx, type, Number(type === 'PO' ? exception.po_id : exception.grn_id));
  const from = (await loadSupplierState(tx, document.supplier_id))!;
  if (document.supplier_id !== Number(expectedOriginalSupplierId)) {
    throw ConflictError(
      `${docWord(type)} ${document.no} is now on ${label(from)}, not on the supplier you were shown. ` +
        'Someone changed it meanwhile: reload the exception and check again. Nothing was changed.',
      { currentSupplierId: document.supplier_id, expectedOriginalSupplierId },
    );
  }
  const to = await loadSupplierState(tx, supplierId);
  if (!to || to.deleted_at) throw NotFoundError('Supplier');
  if (to.verification_status !== 'VERIFIED' || !to.is_active) {
    throw BusinessRuleError(
      `${label(to)} is ${to.verification_status !== 'VERIFIED' ? 'not a verified Supplier Master record' : 'inactive'}. ` +
        'A document can only be corrected to a verified, active Supplier Master supplier.',
      { supplierId, verificationStatus: to.verification_status, isActive: to.is_active },
    );
  }
  if (Number(to.id) === document.supplier_id) {
    throw BusinessRuleError(
      `${docWord(type)} ${document.no} is already on ${label(to)}. If that is right, dismiss the exception with a note instead.`,
    );
  }

  let movers: Follower[] = [];
  let disagreeing: Follower[] = [];
  if (type === 'PO') {
    const grns = await grnsOfPo(tx, document.id);
    movers = grns.filter((g) => g.supplier_id === document.supplier_id);
    disagreeing = grns.filter((g) => g.supplier_id !== document.supplier_id && g.supplier_id !== Number(to.id));
    for (const g of movers) {
      const others = (await posOfGrn(tx, g.id)).filter((p) => p.id !== document.id && p.supplier_id !== Number(to.id));
      if (others.length > 0) {
        throw BusinessRuleError(
          `GRN ${g.grn_no} receives against PO ${document.no} and also against ${others.map((p) => `PO ${p.po_no} (${label(p)})`).join(', ')}. ` +
            `A GRN has one supplier, so it cannot follow PO ${document.no} to ${label(to)} alone. ` +
            `Correct ${others.length === 1 ? 'that PO' : 'those POs'} to ${to.supplier_name} first, or review GRN ${g.grn_no} on its own. Nothing was changed.`,
          { grnId: g.id, otherPos: others.map((p) => p.po_no) },
        );
      }
    }
  } else {
    const pos = (await posOfGrn(tx, document.id))
      .filter((p) => p.verification_status === 'VERIFIED' && p.supplier_id !== Number(to.id));
    if (pos.length > 0) {
      throw BusinessRuleError(
        `GRN ${document.no} was received against ${pos.map((p) => `PO ${p.po_no}, which is on ${label(p)}`).join('; ')}. ` +
          `A GRN takes its PO's supplier: correct it to ${pos[0]!.supplier_name}, or correct the PO first. Nothing was changed.`,
        { pos: pos.map((p) => ({ poNo: p.po_no, supplierId: p.supplier_id })) },
      );
    }
  }
  return { exception, document, from, to, movers, disagreeing };
}

export interface CorrectionResult {
  exception: ExceptionRow;
  moved: { poIds: number[]; grnIds: number[]; stockLedgerRows: number; qcInspections: number };
  disagreements: number[];
  emptiedSupplier?: { id: number; verificationStatus: 'MERGED' | 'UNVERIFIED'; isActive: false; mergedIntoSupplierId: number | null };
}

const supplierSnap = (s: SupplierState) => ({ supplierId: Number(s.id), code: s.supplier_code, name: s.supplier_name });

function evidenceSummary(evidence: Evidence[]): string {
  const notes = evidence.map((e) => e.note).filter(Boolean).slice(0, 4);
  return notes.length ? ` Evidence: ${notes.join(' ')}` : '';
}

/** Applies a checked correction (planCorrection) inside the caller's transaction. */
export async function applyCorrection(
  tx: Queryable, plan: CorrectionPlan, note: string, actor: AuditActor, userId: number | null,
): Promise<CorrectionResult> {
  const { exception, document, from, to, movers, disagreeing } = plan;
  const type = exception.document_type;
  const toId = Number(to.id);
  const fromId = Number(from.id);

  // The document itself.
  await tx.query(
    `UPDATE ${type === 'PO' ? 'purchase_order_headers' : 'grn_headers'}
        SET supplier_id = $2, updated_at = now(), updated_by = $3 WHERE id = $1`,
    [document.id, toId, userId],
  );
  await auditIn(tx, {
    actor, action: 'SUPPLIER_CORRECT', entity: type === 'PO' ? 'purchase_order' : 'grn', entityId: document.id,
    entityLabel: document.no, before: supplierSnap(from), after: supplierSnap(to),
    message: `Supplier corrected from ${label(from)} to ${label(to)} (supplier exception ${exception.id}, ${exception.assessment}). ` +
      `Note: ${note}.${evidenceSummary(exception.evidence ?? [])}`,
  });

  // GRNs of a PO on the same supplier move with it, each with its own CORRECTED register row.
  for (const g of movers) {
    await tx.query('UPDATE grn_headers SET supplier_id = $2, updated_at = now(), updated_by = $3 WHERE id = $1', [g.id, toId, userId]);
    const followerNote = `Moved with its PO ${document.no}: ${note}`;
    const open = await txQueryOne<{ id: number }>(
      tx, `SELECT id FROM supplier_mapping_exceptions WHERE grn_id = $1 AND status = 'OPEN' FOR UPDATE`, [g.id],
    );
    if (open) {
      await tx.query(
        `UPDATE supplier_mapping_exceptions
            SET status = 'CORRECTED', resolved_supplier_id = $2, resolution_note = $3, resolved_by = $4,
                resolved_at = now(), updated_at = now()
          WHERE id = $1`,
        [open.id, toId, followerNote, userId],
      );
    } else {
      await tx.query(
        `INSERT INTO supplier_mapping_exceptions
           (document_type, grn_id, document_no, original_supplier_id, original_supplier_code, original_supplier_name,
            source_value, reason, assessment, evidence, proposed_supplier_id, status, resolved_supplier_id,
            resolution_note, resolved_by, resolved_at, detected_by)
         VALUES ('GRN', $1, $2, $3, $4, $5, NULL, $6, $7, $8::jsonb, $9, 'CORRECTED', $9, $10, $11, now(), $12)`,
        [g.id, g.grn_no, fromId, from.supplier_code, from.supplier_name, exception.reason, exception.assessment,
          JSON.stringify([{ source: 'ERP_PO', ref: document.no, supplierId: toId, note: `Received against PO ${document.no}.` }]),
          toId, followerNote, userId, exception.detected_by],
      );
    }
    await auditIn(tx, {
      actor, action: 'SUPPLIER_CORRECT', entity: 'grn', entityId: g.id, entityLabel: g.grn_no,
      before: supplierSnap(from), after: supplierSnap(to),
      message: `Supplier corrected from ${label(from)} to ${label(to)} with its PO ${document.no} (supplier exception ${exception.id}). Note: ${note}.`,
    });
  }

  // Copies of the supplier on the stock ledger and the QC inspections of the GRNs that moved.
  const grnIds = [...(type === 'GRN' ? [document.id] : []), ...movers.map((g) => g.id)];
  let stockLedgerRows = 0;
  let qcInspections = 0;
  if (grnIds.length > 0) {
    const sl = await tx.query(
      `UPDATE stock_ledger SET supplier_id = $2
        WHERE supplier_id = $3
          AND ((reference_type = 'GRN' AND reference_id = ANY($1::bigint[]))
               OR grn_line_id IN (SELECT id FROM grn_lines WHERE grn_id = ANY($1::bigint[])))`,
      [grnIds, toId, fromId],
    );
    stockLedgerRows = Number((sl as { affectedRows?: number }).affectedRows ?? 0);
    const qc = await tx.query(
      `UPDATE qc_inspections SET supplier_id = $2, supplier_name = $4, updated_at = now()
        WHERE grn_id = ANY($1::bigint[]) AND supplier_id = $3`,
      [grnIds, toId, fromId, to.supplier_name],
    );
    qcInspections = Number((qc as { affectedRows?: number }).affectedRows ?? 0);
  }

  // GRNs of the PO on a third supplier stay where they are, flagged.
  const disagreements: number[] = [];
  for (const g of disagreeing) {
    const open = await txQueryOne<{ id: number; reason: string; assessment: string; evidence: Evidence[]; proposed_supplier_id: number | null; source_value: string | null; source_ref: Record<string, unknown>; detected_by: 'SCAN' | 'SYNC' | 'MIGRATION' }>(
      tx, `SELECT * FROM supplier_mapping_exceptions WHERE grn_id = $1 AND status = 'OPEN'`, [g.id],
    );
    const item: Evidence = {
      source: 'ERP_PO', ref: document.no, supplierId: toId, supplierCode: to.supplier_code, supplierName: to.supplier_name,
      note: `Its PO ${document.no} was corrected to ${label(to)}; this GRN is on another supplier.`,
    };
    const gs = (await loadSupplierState(tx, g.supplier_id))!;
    let assessment: string = 'CONFLICTING_EVIDENCE';
    let proposed: number | null = toId;
    let reason: string = 'DOCUMENT_DISAGREES';
    if (open) {
      if (gs.verification_status !== 'VERIFIED') reason = open.reason;
      if (open.assessment === 'SUPPLIER_MAPPING_UNVERIFIED') assessment = 'PROPOSED_SINGLE_SOURCE';
      else if (open.proposed_supplier_id != null && Number(open.proposed_supplier_id) === toId) assessment = open.assessment;
      else proposed = null;
    }
    const r = await recordSupplierException(tx, {
      documentType: 'GRN', grnId: g.id, documentNo: g.grn_no, originalSupplierId: g.supplier_id,
      sourceValue: (open?.source_value ?? null) as unknown as string, sourceRef: open?.source_ref ?? {},
      reason, assessment,
      evidence: [...(open?.evidence ?? []).filter((e) => !(e.source === 'ERP_PO' && e.ref === document.no)), item] as unknown as Array<Record<string, unknown>>,
      proposedSupplierId: proposed, detectedBy: open?.detected_by ?? 'SCAN',
    });
    disagreements.push(r.id);
  }

  await tx.query(
    `UPDATE supplier_mapping_exceptions
        SET status = 'CORRECTED', resolved_supplier_id = $2, resolution_note = $3, resolved_by = $4,
            resolved_at = now(), updated_at = now()
      WHERE id = $1`,
    [exception.id, toId, note, userId],
  );

  const emptiedSupplier = await settleEmptiedSupplier(tx, from, actor, userId);
  const row = await txQueryOne<Row>(tx, `SELECT ${EXCEPTION_COLUMNS} ${EXCEPTION_FROM} WHERE e.id = $1`, [exception.id]);
  return {
    exception: toExceptionRow(row!),
    moved: {
      poIds: type === 'PO' ? [document.id] : [],
      grnIds,
      stockLedgerRows,
      qcInspections,
    },
    disagreements,
    ...(emptiedSupplier ? { emptiedSupplier } : {}),
  };
}

/**
 * The emptied-record rule: an UNVERIFIED record left without any PO, GRN or indent becomes
 * inactive. A sync holder (SYNC_UNMATCHED) whose every corrected document went to one supplier is
 * MERGED into it, so the sync follows its name to that supplier from now on. Never deleted.
 */
async function settleEmptiedSupplier(tx: Queryable, s: SupplierState, actor: AuditActor, userId: number | null) {
  if (s.verification_status !== 'UNVERIFIED') return undefined;
  const refs = await txQueryOne<{ n: number }>(
    tx,
    `SELECT ((SELECT COUNT(*) FROM purchase_order_headers WHERE supplier_id = $1)
           + (SELECT COUNT(*) FROM grn_headers WHERE supplier_id = $1)
           + (SELECT COUNT(*) FROM purchase_indent_headers WHERE suggested_supplier_id = $1))::int AS n`,
    [s.id],
  );
  if (Number(refs?.n ?? 0) > 0) return undefined;
  const targets = await txQuery<{ id: number }>(
    tx,
    `SELECT DISTINCT resolved_supplier_id AS id FROM supplier_mapping_exceptions
      WHERE original_supplier_id = $1 AND status = 'CORRECTED' AND resolved_supplier_id IS NOT NULL`,
    [s.id],
  );
  const merge = s.origin === 'SYNC_UNMATCHED' && targets.length === 1;
  const target = merge ? Number(targets[0]!.id) : null;
  await tx.query(
    `UPDATE suppliers
        SET is_active = FALSE, verification_status = $2, merged_into_supplier_id = $3, updated_at = now(), updated_by = $4
      WHERE id = $1`,
    [s.id, merge ? 'MERGED' : 'UNVERIFIED', target, userId],
  );
  await auditIn(tx, {
    actor, action: 'SUPPLIER_DEACTIVATE_EMPTIED', entity: 'supplier', entityId: s.id, entityLabel: `${s.supplier_code} ${s.supplier_name}`,
    before: { isActive: s.is_active, verificationStatus: s.verification_status, mergedIntoSupplierId: null },
    after: { isActive: false, verificationStatus: merge ? 'MERGED' : 'UNVERIFIED', mergedIntoSupplierId: target },
    message: merge
      ? `${label(s)} holds no document any more: every one was corrected to supplier ${target}. It is kept, inactive, as that ` +
        'supplier\'s alias, so the Google sync maps its name there from now on.'
      : `${label(s)} holds no document any more. It is kept, inactive and unverified (never deleted).`,
  });
  return {
    id: Number(s.id), verificationStatus: (merge ? 'MERGED' : 'UNVERIFIED') as 'MERGED' | 'UNVERIFIED',
    isActive: false as const, mergedIntoSupplierId: target,
  };
}

/* ── Strong proposals: preview + hash-checked bulk apply ────────────────────────────────────── */

export interface StrongProposal {
  exceptionId: number;
  documentType: DocumentType;
  documentId: number;
  documentNo: string;
  fromSupplier: { id: number; code: string; name: string };
  toSupplier: { id: number; code: string; name: string };
  followers: { grnId: number; grnNo: string }[];
  evidence: Evidence[];
  /** Why the correction would be refused; such a row cannot be applied in bulk. */
  blocked: string | null;
}

export async function previewStrongProposals(tx: Queryable): Promise<{ rows: StrongProposal[]; selectionHash: string; count: number }> {
  const list = await txQuery<Row>(
    tx,
    `SELECT e.id, e.document_type, COALESCE(e.po_id, e.grn_id) AS document_id, e.document_no, e.evidence,
            cs.id AS from_id, cs.supplier_code AS from_code, cs.supplier_name AS from_name,
            ps.id AS to_id, ps.supplier_code AS to_code, ps.supplier_name AS to_name
       FROM supplier_mapping_exceptions e
       LEFT JOIN purchase_order_headers h ON h.id = e.po_id
       LEFT JOIN grn_headers g ON g.id = e.grn_id
       JOIN suppliers cs ON cs.id = COALESCE(h.supplier_id, g.supplier_id)
       JOIN suppliers ps ON ps.id = e.proposed_supplier_id
      WHERE e.status = 'OPEN' AND e.assessment = 'PROPOSED_STRONG'
        AND ps.verification_status = 'VERIFIED' AND ps.is_active AND ps.deleted_at IS NULL
        AND cs.id = e.original_supplier_id AND ps.id <> cs.id
      ORDER BY e.document_type DESC, e.document_no, e.id`,
  );
  const rows: StrongProposal[] = [];
  for (const r of list) {
    const type = r.document_type as DocumentType;
    const docId = Number(r.document_id);
    let followers: { grnId: number; grnNo: string }[] = [];
    let blocked: string | null = null;
    if (type === 'PO') {
      followers = (await grnsOfPo(tx, docId)).filter((g) => g.supplier_id === Number(r.from_id)).map((g) => ({ grnId: g.id, grnNo: g.grn_no }));
      for (const f of followers) {
        const others = (await posOfGrn(tx, f.grnId)).filter((p) => p.id !== docId && p.supplier_id !== Number(r.to_id));
        if (others.length) { blocked = `GRN ${f.grnNo} also receives against ${others.map((p) => `PO ${p.po_no}`).join(', ')} of another supplier.`; break; }
      }
    } else {
      const pos = (await posOfGrn(tx, docId)).filter((p) => p.verification_status === 'VERIFIED' && p.supplier_id !== Number(r.to_id));
      if (pos.length) blocked = `Its PO ${pos[0]!.po_no} is on ${pos[0]!.supplier_name}.`;
    }
    rows.push({
      exceptionId: Number(r.id), documentType: type, documentId: docId, documentNo: r.document_no,
      fromSupplier: { id: Number(r.from_id), code: r.from_code, name: r.from_name },
      toSupplier: { id: Number(r.to_id), code: r.to_code, name: r.to_name },
      followers, evidence: (r.evidence ?? []) as Evidence[], blocked,
    });
  }
  const selectionHash = createHash('sha256').update(JSON.stringify(rows.map((p) => [
    p.exceptionId, p.documentType, p.documentId, p.fromSupplier.id, p.toSupplier.id, p.followers.map((f) => f.grnId), p.blocked,
  ]))).digest('hex');
  return { rows, selectionHash, count: rows.length };
}

export interface BulkApplyResult {
  applied: number;
  exceptions: number[];
  /** Rows that were already closed by a PO's correction (they moved with it). */
  movedWithTheirPo: number[];
  documents: { pos: number; grns: number };
}

export async function applyStrongProposals(
  tx: Queryable, input: { exceptionIds: number[]; selectionHash: string; note: string }, actor: AuditActor, userId: number | null,
): Promise<BulkApplyResult> {
  const preview = await previewStrongProposals(tx);
  if (preview.selectionHash !== input.selectionHash) {
    throw ConflictError(
      'The list of strong proposals changed since you previewed it (a document was corrected, or a scan or sync ran). ' +
        'Open the preview again and check it before applying. Nothing was changed.',
      { selectionHash: preview.selectionHash, count: preview.count },
    );
  }
  const byId = new Map(preview.rows.map((r) => [r.exceptionId, r]));
  const unknown = input.exceptionIds.filter((id) => !byId.has(id));
  if (unknown.length) {
    throw BusinessRuleError(
      `Exception(s) ${unknown.join(', ')} are not in the strong-proposal preview. Only previewed rows can be applied. Nothing was changed.`,
      { unknown },
    );
  }
  const blocked = input.exceptionIds.map((id) => byId.get(id)!).filter((r) => r.blocked);
  if (blocked.length) {
    throw BusinessRuleError(
      `${blocked.map((r) => `${r.documentType} ${r.documentNo}: ${r.blocked}`).join(' ')} Correct ${blocked.length === 1 ? 'it' : 'them'} one by one instead. Nothing was changed.`,
      { blocked: blocked.map((r) => r.exceptionId) },
    );
  }
  const chosen = [...new Set(input.exceptionIds)].map((id) => byId.get(id)!)
    .sort((a, b) => (a.documentType === b.documentType ? a.exceptionId - b.exceptionId : a.documentType === 'PO' ? -1 : 1));
  const applied: number[] = [];
  const movedWithTheirPo: number[] = [];
  let pos = 0;
  let grns = 0;
  for (const p of chosen) {
    const still = await txQueryOne<{ status: string }>(tx, 'SELECT status FROM supplier_mapping_exceptions WHERE id = $1', [p.exceptionId]);
    if (still?.status !== 'OPEN') { movedWithTheirPo.push(p.exceptionId); continue; }
    const plan = await planCorrection(tx, p.exceptionId, p.toSupplier.id, p.fromSupplier.id);
    const r = await applyCorrection(tx, plan, `${input.note} (bulk apply of strong proposals)`, actor, userId);
    applied.push(p.exceptionId);
    pos += r.moved.poIds.length;
    grns += r.moved.grnIds.length;
  }
  await auditIn(tx, {
    actor, action: 'SUPPLIER_BULK_CORRECT', entity: 'supplier_mapping', entityLabel: `Strong proposals ${input.selectionHash.slice(0, 12)}`,
    after: { selectionHash: input.selectionHash, exceptionIds: applied, movedWithTheirPo, documents: { pos, grns } },
    message: `${applied.length} strong proposal(s) applied (${pos} PO(s), ${grns} GRN(s)). Note: ${input.note}.`,
  });
  return { applied: applied.length, exceptions: applied, movedWithTheirPo, documents: { pos, grns } };
}

/* ── Confirm a sync holder as a genuine new supplier ────────────────────────────────────────── */

export interface ConfirmNewInput {
  supplierName: string;
  address: string; state: string; city: string; country: string; mobileNo: string; email: string;
  gstNo: string; gstExemptReason?: string;
  paymentTerms: string; currencyCode: string; contactPerson: string; pinCode: string; notes: string;
  gstReturnType: string; accountGroup: string; qualityPersonName: string; qualityPersonMobile: string; qualityPersonEmail: string;
  note: string;
}

export async function confirmNewSupplier(
  tx: Queryable, supplierId: number, body: ConfirmNewInput, actor: AuditActor, userId: number | null,
  generateCode: (tx: Queryable) => Promise<string>,
): Promise<{ supplier: { id: number; supplierCode: string; supplierName: string; verificationStatus: 'VERIFIED' }; confirmed: number; stillOpen: number }> {
  const before = await txQueryOne<Row>(tx, 'SELECT * FROM suppliers WHERE id = $1 FOR UPDATE', [supplierId]);
  if (!before || before.deleted_at) throw NotFoundError('Supplier');
  if (before.origin !== 'SYNC_UNMATCHED') {
    throw BusinessRuleError(
      before.origin === 'MASTER'
        ? `${label(before)} is already a Supplier Master record.`
        : `${label(before)} is a placeholder (${before.origin === 'SYNC_BLANK' ? 'made for blank supplier cells' : 'made by the store re-import'}), ` +
          'not a company. Correct each of its documents to the real supplier instead.',
      { origin: before.origin },
    );
  }
  if (before.verification_status !== 'UNVERIFIED') {
    throw BusinessRuleError(`${label(before)} is ${String(before.verification_status).toLowerCase()} already; there is nothing to confirm.`);
  }
  const gst = body.gstNo.trim().toUpperCase();
  const exempt = (body.gstExemptReason ?? '').trim();
  if (!gst && !exempt) {
    throw ValidationError('Enter the supplier\'s GSTIN, or say why it has none (unregistered supplier).', [
      { field: 'gstNo', message: 'Enter the GSTIN, or a reason it has none.' },
    ]);
  }
  const key = normalizeSupplierName(body.supplierName);
  const sameName = await txQueryOne<Row>(
    tx,
    `SELECT id, supplier_code, supplier_name, verification_status FROM suppliers
      WHERE deleted_at IS NULL AND id <> $1 AND (supplier_name_key(supplier_name) = $2 OR lower(supplier_name) = lower($3))
      ORDER BY (verification_status = 'VERIFIED') DESC, id LIMIT 1`,
    [supplierId, key, body.supplierName.trim()],
  );
  if (sameName) {
    throw sameName.verification_status === 'VERIFIED'
      ? BusinessRuleError(
        `${label(sameName)} is already in the Supplier Master under this name. Correct the documents to it instead of confirming a new supplier.`,
        { supplierId: Number(sameName.id) },
      )
      : ConflictError(`Another supplier record, ${label(sameName)}, already has this name. Choose a distinct name.`, { supplierId: Number(sameName.id) });
  }
  if (gst) {
    const sameGst = await txQueryOne<Row>(
      tx,
      `SELECT id, supplier_code, supplier_name FROM suppliers
        WHERE deleted_at IS NULL AND id <> $1 AND upper(gst_no) = $2 AND verification_status = 'VERIFIED' LIMIT 1`,
      [supplierId, gst],
    );
    if (sameGst) {
      throw BusinessRuleError(
        `GSTIN ${gst} already belongs to ${label(sameGst)} in the Supplier Master. If this is that supplier, correct the documents to it instead.`,
        { supplierId: Number(sameGst.id) },
      );
    }
  }
  const code = await generateCode(tx);
  const notes = [
    body.notes.trim(),
    exempt && !gst ? `Unregistered supplier (no GSTIN): ${exempt}` : '',
    `Confirmed as a new supplier from the Google sync holder ${before.supplier_code} "${before.supplier_name}".`,
  ].filter(Boolean).join('\n');
  await tx.query(
    `UPDATE suppliers
        SET supplier_code = $2, supplier_name = $3, address = $4, state = $5, city = $6, country = $7, mobile_no = $8,
            email = $9, gst_no = $10, payment_terms = $11, currency_code = $12, contact_person = $13, pin_code = $14,
            notes = $15, gst_return_type = $16, account_group = $17, quality_person_name = $18,
            quality_person_mobile = $19, quality_person_email = $20,
            is_active = TRUE, verification_status = 'VERIFIED', verified_at = now(), verified_by = $21,
            updated_at = now(), updated_by = $21
      WHERE id = $1`,
    [supplierId, code, body.supplierName.trim(), body.address, body.state, body.city, body.country, body.mobileNo, body.email,
      gst, body.paymentTerms, body.currencyCode || 'INR', body.contactPerson, body.pinCode, notes,
      body.gstReturnType || null, body.accountGroup || null, body.qualityPersonName || null,
      body.qualityPersonMobile || null, body.qualityPersonEmail || null, userId],
  );
  // Its documents with no other evidence are confirmed; any with evidence for another supplier
  // stay OPEN as disagreements to review (the supplier is verified now).
  const open = await txQuery<{ id: number; assessment: string }>(
    tx,
    `SELECT e.id, e.assessment FROM supplier_mapping_exceptions e
       LEFT JOIN purchase_order_headers h ON h.id = e.po_id
       LEFT JOIN grn_headers g ON g.id = e.grn_id
      WHERE e.status = 'OPEN' AND COALESCE(h.supplier_id, g.supplier_id) = $1
      FOR UPDATE OF e`,
    [supplierId],
  );
  const confirm = open.filter((r) => r.assessment === 'SUPPLIER_MAPPING_UNVERIFIED').map((r) => Number(r.id));
  const keep = open.filter((r) => r.assessment !== 'SUPPLIER_MAPPING_UNVERIFIED').map((r) => Number(r.id));
  if (confirm.length) {
    await tx.query(
      `UPDATE supplier_mapping_exceptions
          SET status = 'CONFIRMED_NEW', resolved_supplier_id = $2, resolution_note = $3, resolved_by = $4,
              resolved_at = now(), updated_at = now()
        WHERE id = ANY($1::bigint[])`,
      [confirm, supplierId, body.note, userId],
    );
  }
  if (keep.length) {
    await tx.query(
      `UPDATE supplier_mapping_exceptions SET reason = 'DOCUMENT_DISAGREES', updated_at = now() WHERE id = ANY($1::bigint[])`,
      [keep],
    );
  }
  await auditIn(tx, {
    actor, action: 'SUPPLIER_CONFIRM_NEW', entity: 'supplier', entityId: supplierId, entityLabel: `${code} ${body.supplierName.trim()}`,
    before: {
      supplierCode: before.supplier_code, supplierName: before.supplier_name, gstNo: before.gst_no,
      origin: before.origin, verificationStatus: before.verification_status, isActive: before.is_active,
    },
    after: {
      supplierCode: code, supplierName: body.supplierName.trim(), gstNo: gst, gstExemptReason: gst ? null : exempt,
      verificationStatus: 'VERIFIED', confirmedExceptions: confirm, stillOpenExceptions: keep,
    },
    message: `${before.supplier_code} "${before.supplier_name}" confirmed as the new Supplier Master supplier ${code}. ` +
      `${confirm.length} document(s) confirmed; ${keep.length} stay open because other evidence names another supplier. Note: ${body.note}.`,
  });
  return {
    supplier: { id: supplierId, supplierCode: code, supplierName: body.supplierName.trim(), verificationStatus: 'VERIFIED' },
    confirmed: confirm.length,
    stillOpen: keep.length,
  };
}

/* ── Dismiss ────────────────────────────────────────────────────────────────────────────────── */

export async function dismissException(tx: Queryable, id: number, note: string, actor: AuditActor, userId: number | null): Promise<ExceptionRow> {
  const e = await lockException(tx, id);
  const doc = await lockDocument(tx, e.document_type, Number(e.po_id ?? e.grn_id));
  const s = (await loadSupplierState(tx, doc.supplier_id))!;
  if (s.verification_status !== 'VERIFIED') {
    throw BusinessRuleError(
      `${docWord(e.document_type)} ${doc.no} is on ${label(s)}, which is not a verified Supplier Master record, so its exception cannot be dismissed: ` +
        'the document would still show a supplier nobody confirmed. Correct it to a Supplier Master supplier, or confirm the supplier as new.',
    );
  }
  await tx.query(
    `UPDATE supplier_mapping_exceptions
        SET status = 'DISMISSED', resolution_note = $2, resolved_by = $3, resolved_at = now(), updated_at = now()
      WHERE id = $1`,
    [id, note, userId],
  );
  await auditIn(tx, {
    actor, action: 'SUPPLIER_EXCEPTION_DISMISS', entity: 'supplier_mapping', entityId: id,
    entityLabel: `${e.document_type} ${e.document_no}`,
    before: { status: 'OPEN', reason: e.reason, assessment: e.assessment, proposedSupplierId: e.proposed_supplier_id },
    after: { status: 'DISMISSED', supplierId: doc.supplier_id },
    message: `Exception dismissed: ${docWord(e.document_type)} ${doc.no} stays on ${label(s)}. Note: ${note}.`,
  });
  const row = await txQueryOne<Row>(tx, `SELECT ${EXCEPTION_COLUMNS} ${EXCEPTION_FROM} WHERE e.id = $1`, [id]);
  return toExceptionRow(row!);
}

/* ── Verify ─────────────────────────────────────────────────────────────────────────────────── */

export interface VerifyCheck { code: string; label: string; count: number; sample: string[]; informational?: boolean }

const DOC_SUPPLIER = `(
  SELECT 'PO' AS t, h.id, h.po_no AS no, h.supplier_id FROM purchase_order_headers h
  UNION ALL
  SELECT 'GRN', g.id, g.grn_no, g.supplier_id FROM grn_headers g)`;

// A line removed from its GRN (migration 147) no longer pairs the GRN with that PO.
const GRN_PO = `(
  SELECT g.id AS grn_id, g.grn_no, g.supplier_id AS grn_supplier, p.id AS po_id, p.po_no, p.supplier_id AS po_supplier
    FROM grn_headers g JOIN purchase_order_headers p ON p.id = g.po_id
  UNION
  SELECT g.id, g.grn_no, g.supplier_id, p.id, p.po_no, p.supplier_id
    FROM grn_headers g JOIN grn_lines gl ON gl.grn_id = g.id AND gl.voided_at IS NULL
    JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
    JOIN purchase_order_headers p ON p.id = pol.po_id)`;

const VERIFY_CHECKS: { code: string; label: string; informational?: boolean; sql: string }[] = [
  {
    code: 'DOC_ON_UNVERIFIED_WITHOUT_ROW',
    label: 'POs and GRNs on an unverified supplier with no open exception',
    sql: `SELECT d.t || ' ' || d.no AS sample FROM ${DOC_SUPPLIER} d JOIN suppliers s ON s.id = d.supplier_id
           WHERE s.verification_status <> 'VERIFIED'
             AND NOT EXISTS (SELECT 1 FROM supplier_mapping_exceptions e WHERE e.status = 'OPEN'
                              AND ((d.t = 'PO' AND e.po_id = d.id) OR (d.t = 'GRN' AND e.grn_id = d.id)))`,
  },
  {
    code: 'OPEN_ROW_DOCUMENT_MOVED',
    label: 'Open exceptions whose document is no longer on the supplier they were opened for',
    sql: `SELECT e.document_type || ' ' || e.document_no AS sample FROM supplier_mapping_exceptions e
            LEFT JOIN purchase_order_headers h ON h.id = e.po_id LEFT JOIN grn_headers g ON g.id = e.grn_id
           WHERE e.status = 'OPEN' AND COALESCE(h.supplier_id, g.supplier_id) <> e.original_supplier_id`,
  },
  {
    code: 'OPEN_ROW_ON_VERIFIED_SUPPLIER',
    label: 'Open "unverified supplier" exceptions whose document is on a verified supplier',
    sql: `SELECT e.document_type || ' ' || e.document_no AS sample FROM supplier_mapping_exceptions e
            LEFT JOIN purchase_order_headers h ON h.id = e.po_id LEFT JOIN grn_headers g ON g.id = e.grn_id
            JOIN suppliers s ON s.id = COALESCE(h.supplier_id, g.supplier_id)
           WHERE e.status = 'OPEN' AND e.reason <> 'DOCUMENT_DISAGREES' AND s.verification_status = 'VERIFIED'`,
  },
  {
    code: 'GRN_PO_SUPPLIER_MISMATCH_WITHOUT_ROW',
    label: 'GRNs on another supplier than their PO, with no open exception on either',
    sql: `SELECT DISTINCT x.grn_no || ' / ' || x.po_no AS sample FROM ${GRN_PO} x
           WHERE x.grn_supplier <> x.po_supplier
             AND NOT EXISTS (SELECT 1 FROM supplier_mapping_exceptions e WHERE e.status = 'OPEN' AND (e.grn_id = x.grn_id OR e.po_id = x.po_id))`,
  },
  {
    code: 'LEDGER_SUPPLIER_DIFFERS',
    label: 'Stock ledger rows of a GRN naming another supplier than the GRN',
    sql: `SELECT g.grn_no AS sample FROM stock_ledger sl JOIN grn_headers g ON g.id = sl.reference_id
           WHERE sl.reference_type = 'GRN' AND sl.supplier_id IS NOT NULL AND sl.supplier_id <> g.supplier_id`,
  },
  {
    code: 'QC_SUPPLIER_DIFFERS',
    label: 'QC inspections naming another supplier than their GRN',
    sql: `SELECT q.grn_no AS sample FROM qc_inspections q JOIN grn_headers g ON g.id = q.grn_id
           WHERE q.supplier_id IS NOT NULL AND q.supplier_id <> g.supplier_id`,
  },
  {
    code: 'MERGED_ACTIVE_OR_REFERENCED',
    label: 'Merged supplier records still active or still on a document',
    sql: `SELECT s.supplier_code AS sample FROM suppliers s
           WHERE s.verification_status = 'MERGED'
             AND (s.is_active
                  OR EXISTS (SELECT 1 FROM purchase_order_headers h WHERE h.supplier_id = s.id)
                  OR EXISTS (SELECT 1 FROM grn_headers g WHERE g.supplier_id = s.id)
                  OR EXISTS (SELECT 1 FROM purchase_indent_headers i WHERE i.suggested_supplier_id = s.id))`,
  },
  {
    code: 'SUPPLIER_MISSING',
    label: 'POs and GRNs naming a missing or deleted supplier',
    sql: `SELECT d.t || ' ' || d.no AS sample FROM ${DOC_SUPPLIER} d LEFT JOIN suppliers s ON s.id = d.supplier_id
           WHERE s.id IS NULL OR s.deleted_at IS NOT NULL`,
  },
  {
    code: 'UNVERIFIED_WITHOUT_DOCUMENTS',
    label: 'Unverified supplier records holding no document (information only)',
    informational: true,
    sql: `SELECT s.supplier_code AS sample FROM suppliers s
           WHERE s.verification_status = 'UNVERIFIED' AND s.deleted_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM purchase_order_headers h WHERE h.supplier_id = s.id)
             AND NOT EXISTS (SELECT 1 FROM grn_headers g WHERE g.supplier_id = s.id)`,
  },
];

export async function verifySupplierMapping(): Promise<{ ok: boolean; checks: VerifyCheck[] }> {
  const checks: VerifyCheck[] = [];
  for (const c of VERIFY_CHECKS) {
    const n = await queryOne<{ n: number }>(`SELECT COUNT(*)::int AS n FROM (${c.sql}) q`);
    const sample = await query<{ sample: string }>(`SELECT sample FROM (${c.sql}) q ORDER BY sample LIMIT 5`);
    checks.push({
      code: c.code, label: c.label, count: Number(n?.n ?? 0), sample: sample.map((s) => s.sample),
      ...(c.informational ? { informational: true } : {}),
    });
  }
  return { ok: checks.every((c) => c.informational || c.count === 0), checks };
}
