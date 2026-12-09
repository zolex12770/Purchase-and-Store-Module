/**
 * Read-only data integrity checks: ONE definition shared by the integrity report
 * (GET /api/v1/admin/data-management/integrity, admin/integrity.routes.ts) and the
 * database doctor (db/cli-doctor.ts), so the screen and the CLI can never disagree.
 *
 * Every check is a single SELECT whose rows are the violations, one row per unit the
 * label counts (an item, a line, a document, a pair). Each row carries:
 *   doc_no    — the document or record number people search for (ZG/SS/1513 / MIS005)
 *   detail    — the figures that make it a violation, in plain words
 *   entity    — which screen the record opens on (item, indent, po, grn, requisition,
 *               direct_issue, inventory_item, stock_ledger, sync_error, sync_job, user)
 *   entity_id — that record's id (NULL when there is none)
 *   rank      — optional ordering weight (largest first); NULL otherwise
 * The count is COUNT(*) over those rows, the samples are the first five, and the
 * "rows" endpoint pages through the same SELECT, so the three always agree.
 *
 * Nothing here writes. A check whose SQL fails reports status ERROR / verified:false
 * with the reason instead of failing the report. Checks that would need the Google
 * sheets' current cell values are listed with verified:false and the reason: the ERP
 * never claims it has reconciled what it has not read.
 *
 * Source of the checks: the 2026-11-24 data audit (scratchpad maps/data-audit.md
 * section 1, codes I*, N*, P*, G*, R* quoted in `ref`), plus the eight ADR-005
 * invariants the doctor has always enforced (`invariant: true`; the doctor's exit
 * code still depends on these only).
 */
import type { Queryable } from '../db/driver.js';

export type IntegrityArea = 'items' | 'indents' | 'pos' | 'grns' | 'requisitions' | 'stock' | 'sync' | 'system';
export const INTEGRITY_AREAS: readonly IntegrityArea[] =
  ['items', 'indents', 'pos', 'grns', 'requisitions', 'stock', 'sync', 'system'];

export type IntegritySeverity = 'HIGH' | 'MEDIUM' | 'LOW';

export interface IntegrityCheck {
  /** Stable machine code (used in URLs and by the doctor). */
  code: string;
  area: IntegrityArea;
  /** Plain-language label: what a violation IS. */
  label: string;
  severity: IntegritySeverity;
  /** What one counted row is ("items", "PO lines", ...). */
  unit: string;
  /** Likely cause, from the audit. */
  cause: string;
  /** Who decides what to do about it (and with which existing tool, if any). */
  decides: string;
  /** Data audit reference (maps/data-audit.md section 1), e.g. "G1". */
  ref?: string;
  /** ADR-005 invariant: the doctor fails (exit 1) when it is not 0. */
  invariant?: boolean;
  /** The SELECT listing the violations (see the file header for its columns). */
  sql?: string;
  /** Set for checks that need the Google sheets: never run, always verified:false. */
  sheetOnly?: { reason: string };
}

export type CheckStatus = 'OK' | 'FINDINGS' | 'NOT_VERIFIED' | 'ERROR';

export interface IntegritySample {
  docNo: string;
  detail: string;
  entity: string | null;
  entityId: number | null;
}

export interface IntegrityCheckResult {
  code: string;
  area: IntegrityArea;
  label: string;
  severity: IntegritySeverity;
  unit: string;
  cause: string;
  decides: string;
  ref: string | null;
  invariant: boolean;
  /** true only when the check ran against the database; false for sheet-only checks and failures. */
  verified: boolean;
  status: CheckStatus;
  /** Number of violations; null when the check did not run. */
  count: number | null;
  samples: IntegritySample[];
  /** Why it was not verified (sheet-only reason, or the error), else null. */
  note: string | null;
  durationMs: number;
}

export interface IntegrityReport {
  generatedAt: string;
  schemaVersion: string | null;
  summary: {
    checks: number;
    verified: number;
    withFindings: number;
    clean: number;
    notVerified: number;
    failed: number;
    invariantFailures: number;
  };
  checks: IntegrityCheckResult[];
  /** Every check that is NOT verified (sheet-only or failed), with the reason. */
  notVerified: Array<{ code: string; label: string; reason: string }>;
}

/* ── SQL building blocks ──────────────────────────────────────────────────── */

/**
 * A unit code reduced to a comparable key: case, dots and spaces ignored, the
 * usual spellings folded together, and the counted units Nos / No / Pcs / Pc taken
 * as one (as domain/uom.ts sameUnit does), so only material differences count.
 */
function unitKey(expr: string): string {
  const k = `upper(regexp_replace(COALESCE(${expr}, ''), '[.[:space:]]', '', 'g'))`;
  return `(CASE
    WHEN ${k} IN ('NOS','NO','NUMBER','NUMBERS','PCS','PC','PIECE','PIECES') THEN 'NOS'
    WHEN ${k} IN ('KG','KGS','KILOGRAM','KILOGRAMS') THEN 'KG'
    WHEN ${k} IN ('GM','GMS','G','GRAM','GRAMS') THEN 'GM'
    WHEN ${k} IN ('MTR','MTRS','M','METER','METERS','METRE','METRES') THEN 'MTR'
    WHEN ${k} IN ('LTR','LTRS','L','LITRE','LITRES','LITER','LITERS') THEN 'LTR'
    WHEN ${k} IN ('SET','SETS') THEN 'SET'
    WHEN ${k} IN ('PAIR','PAIRS','PR') THEN 'PAIR'
    WHEN ${k} IN ('ROLL','ROLLS') THEN 'ROLL'
    WHEN ${k} IN ('BOX','BOXES') THEN 'BOX'
    WHEN ${k} IN ('PKT','PKTS','PACKET','PACKETS') THEN 'PKT'
    ELSE ${k} END)`;
}

/**
 * Whether supplier row `s` is an unverified record. Once migration 047 is in, its
 * verification_status decides; before it, the 047 backfill's own deterministic rule
 * (sync-made SUP_XXXXXX codes and the import placeholder SUP-UNSPECIFIED). to_jsonb
 * keeps the SQL valid on both schemas.
 */
const supplierUnverified = (s: string) => `(CASE
    WHEN (to_jsonb(${s}) -> 'verification_status') IS NOT NULL
      THEN COALESCE(to_jsonb(${s}) ->> 'verification_status', '') <> 'VERIFIED'
    ELSE (${s}.supplier_code ~ '^SUP_[A-Z0-9]{6}$' OR ${s}.supplier_code = 'SUP-UNSPECIFIED') END)`;

/** First day of the Indian financial year (1 April) that contains timestamp/date `d`. */
const fyStart = (d: string) => `make_date(extract(year from (${d})::date - interval '3 months')::int, 4, 1)`;

/** Net stock per item over every ledger entry (the Stock Reconciliation report's rule). */
const LEDGER_BALANCE = `(SELECT item_id, SUM(inward_qty - outward_qty) AS balance FROM stock_ledger GROUP BY item_id)`;

/** A GRN line held for quality inspection: no stock and no MLN until QC releases it (grn/routes.ts receiveLines). */
const HELD_FOR_QC = (gl: string) =>
  `EXISTS (SELECT 1 FROM qc_inspections qi WHERE qi.grn_line_id = ${gl}.id AND qi.status <> 'CANCELLED')`;

/** Days after which a pending document counts as stale. */
export const STALE_DAYS = 30;
/** Days after which an OPEN purchase order with nothing received counts as stale. */
export const STALE_PO_DAYS = 90;

/** A quantity as text without trailing zeros (10, 2.5, 0.0347); "blank" when NULL. */
const q = (n: string) => `COALESCE(trim_scale(round((${n})::numeric, 4))::text, 'blank')`;

/* ── The registry ─────────────────────────────────────────────────────────── */

export const INTEGRITY_CHECKS: readonly IntegrityCheck[] = [
  /* ── Items ─────────────────────────────────────────────────────────────── */
  {
    code: 'ITEM_NO_UOM', area: 'items', ref: 'I1', severity: 'MEDIUM', unit: 'items',
    label: 'Items without a unit of measure',
    cause: 'The Item Master row had no Unit, or the item was created without one.',
    decides: 'Purchase / store: set the unit in the Item Master sheet (the master); the ERP follows on the next sync.',
    sql: String.raw`
      SELECT i.item_code AS doc_no, i.item_description AS detail, 'item' AS entity, i.id AS entity_id, NULL::numeric AS rank
        FROM items i
       WHERE i.deleted_at IS NULL AND i.uom_id IS NULL`,
  },
  {
    code: 'ITEM_UOM_NOT_A_UNIT', area: 'items', ref: 'I2', severity: 'MEDIUM', unit: 'items',
    label: 'Items whose unit is not a valid, active unit (dates, numbers, #REF!)',
    cause: 'The Item Master sheet Unit cell held a date or number; an earlier import stored it as a unit (the sync now refuses it with INVALID_UNIT).',
    decides: 'Purchase / store: correct the Unit cell in the Item Master sheet. Words such as CHEMICALS are not detected here: the owner decides those.',
    sql: String.raw`
      SELECT i.item_code AS doc_no,
             'Unit "' || u.code || '"' || CASE WHEN u.category <> 'UOM' THEN ' is not a unit lookup'
                                              WHEN u.deleted_at IS NOT NULL OR NOT u.is_active THEN ' is switched off'
                                              ELSE ' is not a unit name' END
             || CASE WHEN i.is_active THEN '' ELSE ' (item inactive)' END AS detail,
             'item' AS entity, i.id AS entity_id, NULL::numeric AS rank
        FROM items i
        JOIN lookups u ON u.id = i.uom_id
       WHERE i.deleted_at IS NULL
         AND (u.category <> 'UOM' OR u.deleted_at IS NOT NULL OR NOT u.is_active
              OR u.code !~ '^[A-Za-z][A-Za-z ./-]{0,14}$')`,
  },
  {
    code: 'ITEM_CODE_DUPLICATE', area: 'items', ref: 'I3', severity: 'HIGH', unit: 'groups of items',
    label: 'Live items whose codes are the same when spaces are ignored',
    cause: 'Two Item Master rows typed the same code with different spacing.',
    decides: 'Owner: which record is the item; the other is merged or deleted by an administrator.',
    sql: String.raw`
      SELECT string_agg(i.item_code, ' ~ ' ORDER BY i.id) AS doc_no,
             count(*) || ' live items: ' || string_agg(i.item_code || CASE WHEN i.is_active THEN '' ELSE ' (inactive)' END, ', ' ORDER BY i.id) AS detail,
             'item' AS entity, min(i.id) AS entity_id, count(*)::numeric AS rank
        FROM items i
       WHERE i.deleted_at IS NULL
       GROUP BY upper(regexp_replace(i.item_code, '\s', '', 'g'))
      HAVING count(*) > 1`,
  },
  {
    code: 'ITEM_CODE_NEAR_DUPLICATE', area: 'items', ref: 'I3b', severity: 'LOW', unit: 'groups of items',
    label: 'Live items whose codes differ only by punctuation (ASB-3020 ~ ASB3020)',
    cause: 'Sheet rows with typing variants of one code; some were created by the 23-Nov GRN import.',
    decides: 'Owner: a merge list (which codes are the same item).',
    sql: String.raw`
      SELECT string_agg(i.item_code, ' ~ ' ORDER BY i.id) AS doc_no,
             count(*) || ' live items' || CASE WHEN count(*) FILTER (WHERE i.is_active) > 1 THEN ', more than one active' ELSE '' END AS detail,
             'item' AS entity, min(i.id) AS entity_id, count(*)::numeric AS rank
        FROM items i
       WHERE i.deleted_at IS NULL
       GROUP BY upper(regexp_replace(i.item_code, '[^A-Za-z0-9]', '', 'g'))
      HAVING count(DISTINCT upper(regexp_replace(i.item_code, '\s', '', 'g'))) > 1
         AND upper(regexp_replace(min(i.item_code), '[^A-Za-z0-9]', '', 'g')) <> ''`,
  },
  {
    code: 'ITEM_DESCRIPTION_DUPLICATE', area: 'items', ref: 'I4', severity: 'MEDIUM', unit: 'groups of items',
    label: 'Live items sharing one description (case and spacing ignored)',
    cause: 'PO / indent rows whose Item Code cell held a description: the sync created an item with that text as its code.',
    decides: 'Owner: which item the documents should point at (re-pointing needs an authorised correction).',
    sql: String.raw`
      SELECT string_agg(i.item_code, ' ~ ' ORDER BY i.id) AS doc_no,
             left(min(i.item_description), 120) AS detail,
             'item' AS entity, min(i.id) AS entity_id, count(*)::numeric AS rank
        FROM items i
       WHERE i.deleted_at IS NULL
       GROUP BY upper(regexp_replace(trim(i.item_description), '\s+', ' ', 'g'))
      HAVING count(*) > 1`,
  },
  {
    code: 'ITEM_CODE_LOOKS_LIKE_DESCRIPTION', area: 'items', ref: 'I5', severity: 'MEDIUM', unit: 'items',
    label: 'Items whose code looks like a description ("White Paint")',
    cause: 'A transaction tab row carried a description in the Item Code cell and the sync created an item from it.',
    decides: 'Purchase: name the real item for each; an authorised correction re-points the lines.',
    sql: String.raw`
      SELECT i.item_code AS doc_no,
             CASE WHEN i.is_active THEN 'active' ELSE 'inactive' END || ', created ' || to_char(i.created_at, 'YYYY-MM-DD') AS detail,
             'item' AS entity, i.id AS entity_id, NULL::numeric AS rank
        FROM items i
       WHERE i.deleted_at IS NULL AND i.item_code ~ '\s' AND i.item_code ~ '[a-z]{3,}'`,
  },
  {
    code: 'ITEM_PLACEHOLDER', area: 'items', ref: 'I6', severity: 'MEDIUM', unit: 'items',
    label: 'Placeholder items (description is just the code)',
    cause: 'Created by a sync from a transaction row naming an unknown code (65 by the 23-Nov GRN import).',
    decides: 'Owner: keep (and complete in the Item Master) or re-point the documents to the real item.',
    sql: String.raw`
      SELECT i.item_code AS doc_no,
             CASE WHEN i.is_active THEN 'active' ELSE 'inactive' END || ', created ' || to_char(i.created_at, 'YYYY-MM-DD')
             || CASE WHEN i.created_by IS NULL THEN ' by the sync' ELSE '' END AS detail,
             'item' AS entity, i.id AS entity_id, NULL::numeric AS rank
        FROM items i
       WHERE i.deleted_at IS NULL AND upper(trim(i.item_description)) = upper(trim(i.item_code))`,
  },
  {
    code: 'ITEM_CLASSIFICATION_MISSING', area: 'items', ref: 'I7', severity: 'MEDIUM', unit: 'active items',
    label: 'Active items missing item type, indent type, HSN code or GST rate',
    cause: 'The Item Master sheet mapping carries no item type, indent type or GST column.',
    decides: 'Owner: the source of item type / indent type / GST; then a code change to the mapping.',
    sql: String.raw`
      SELECT i.item_code AS doc_no,
             'Missing: ' || concat_ws(', ',
               CASE WHEN i.item_type_id IS NULL THEN 'item type' END,
               CASE WHEN i.indent_type_id IS NULL THEN 'indent type' END,
               CASE WHEN trim(i.hsn_code) = '' THEN 'HSN code' END,
               CASE WHEN i.gst_rate IS NULL THEN 'GST rate' END) AS detail,
             'item' AS entity, i.id AS entity_id, NULL::numeric AS rank
        FROM items i
       WHERE i.deleted_at IS NULL AND i.is_active
         AND (i.item_type_id IS NULL OR i.indent_type_id IS NULL OR trim(i.hsn_code) = '' OR i.gst_rate IS NULL)`,
  },
  {
    code: 'INACTIVE_ITEM_ON_OPEN_INDENT', area: 'items', ref: 'I8', severity: 'MEDIUM', unit: 'indent lines',
    label: 'Open indent lines on an inactive or deleted item',
    cause: 'The Item Master sync switches off every item no longer on the Item Master sheet, even when open documents use it.',
    decides: 'Owner: reactivate the item or close the line.',
    sql: String.raw`
      SELECT b.indent_no || ' / ' || b.item_code AS doc_no,
             'Indent ' || b.indent_status || ', pending ' || ${q('b.pending_qty')}
             || CASE WHEN i.deleted_at IS NOT NULL THEN ', item deleted' ELSE ', item inactive' END AS detail,
             'indent' AS entity, b.indent_id AS entity_id, NULL::numeric AS rank
        FROM v_indent_line_balance b
        JOIN items i ON i.id = b.item_id
       WHERE b.indent_status IN ('APPROVED', 'PENDING_APPROVAL') AND NOT b.is_closed AND b.pending_qty > 0
         AND (NOT i.is_active OR i.deleted_at IS NOT NULL)`,
  },
  {
    code: 'INACTIVE_ITEM_ON_OPEN_PO', area: 'items', ref: 'I8', severity: 'MEDIUM', unit: 'PO lines',
    label: 'Open PO lines on an inactive or deleted item',
    cause: 'As for indents: the item left the Item Master sheet while the PO is still open.',
    decides: 'Owner: reactivate the item or short-close the line.',
    sql: String.raw`
      SELECT b.po_no || ' / ' || b.item_code AS doc_no,
             'PO ' || b.po_status || ', pending ' || ${q('b.pending_grn_qty')}
             || CASE WHEN i.deleted_at IS NOT NULL THEN ', item deleted' ELSE ', item inactive' END AS detail,
             'po' AS entity, b.po_id AS entity_id, NULL::numeric AS rank
        FROM v_po_line_balance b
        JOIN items i ON i.id = b.item_id
       WHERE b.po_status IN ('OPEN', 'PARTIALLY_RECEIVED') AND NOT b.is_closed AND b.pending_grn_qty > 0
         AND (NOT i.is_active OR i.deleted_at IS NOT NULL)`,
  },
  {
    code: 'INACTIVE_ITEM_ON_OPEN_REQUISITION', area: 'items', ref: 'I8', severity: 'MEDIUM', unit: 'requisition lines',
    label: 'Open requisition lines on an inactive or deleted item',
    cause: 'As for indents: the item left the Item Master sheet while the requisition is still open.',
    decides: 'Store / HOD: reactivate the item or close the requisition.',
    sql: String.raw`
      SELECT rh.requisition_no || ' / ' || rl.item_code AS doc_no,
             'Requisition ' || rh.status || CASE WHEN i.deleted_at IS NOT NULL THEN ', item deleted' ELSE ', item inactive' END AS detail,
             'requisition' AS entity, rh.id AS entity_id, NULL::numeric AS rank
        FROM requisition_lines rl
        JOIN requisition_headers rh ON rh.id = rl.requisition_id
        JOIN items i ON i.id = rl.item_id
       WHERE rh.status IN ('PENDING_APPROVAL', 'APPROVED', 'PARTIALLY_ISSUED')
         AND (NOT i.is_active OR i.deleted_at IS NOT NULL)`,
  },
  {
    code: 'DELETED_ITEM_ON_DOCUMENT', area: 'items', severity: 'HIGH', unit: 'document lines',
    label: 'Document lines pointing at a deleted item',
    cause: 'An item was deleted while documents still used it (the master reconcile only deletes unused items).',
    decides: 'Administrator: restore the item.',
    sql: String.raw`
      SELECT d.doc_no, d.detail, d.entity, d.entity_id, NULL::numeric AS rank FROM (
        SELECT ih.indent_no || ' / ' || l.item_code AS doc_no, 'Indent line' AS detail, 'indent' AS entity, ih.id AS entity_id, l.item_id
          FROM purchase_indent_lines l JOIN purchase_indent_headers ih ON ih.id = l.indent_id
        UNION ALL
        SELECT ph.po_no || ' / ' || l.item_code, 'PO line', 'po', ph.id, l.item_id
          FROM purchase_order_lines l JOIN purchase_order_headers ph ON ph.id = l.po_id
        UNION ALL
        SELECT gh.grn_no || ' / ' || l.item_code, 'GRN line', 'grn', gh.id, l.item_id
          FROM grn_lines l JOIN grn_headers gh ON gh.id = l.grn_id
        UNION ALL
        SELECT rh.requisition_no || ' / ' || l.item_code, 'Requisition line', 'requisition', rh.id, l.item_id
          FROM requisition_lines l JOIN requisition_headers rh ON rh.id = l.requisition_id
      ) d JOIN items i ON i.id = d.item_id
       WHERE i.deleted_at IS NOT NULL`,
  },
  {
    code: 'LINE_ITEM_CODE_DIFFERS_FROM_MASTER', area: 'items', severity: 'MEDIUM', unit: 'document lines',
    label: 'Document lines whose item code differs from the item they point at',
    cause: 'An item code was changed after documents copied it, or a line was re-pointed without its code.',
    decides: 'Administrator: confirm which item the line is for.',
    sql: String.raw`
      SELECT d.doc_no || ' / ' || d.item_code AS doc_no, d.detail || ': line says ' || d.item_code || ', item is ' || i.item_code AS detail,
             d.entity, d.entity_id, NULL::numeric AS rank FROM (
        SELECT ih.indent_no AS doc_no, 'Indent line' AS detail, 'indent' AS entity, ih.id AS entity_id, l.item_id, l.item_code
          FROM purchase_indent_lines l JOIN purchase_indent_headers ih ON ih.id = l.indent_id
        UNION ALL
        SELECT ph.po_no, 'PO line', 'po', ph.id, l.item_id, l.item_code
          FROM purchase_order_lines l JOIN purchase_order_headers ph ON ph.id = l.po_id
        UNION ALL
        SELECT gh.grn_no, 'GRN line', 'grn', gh.id, l.item_id, l.item_code
          FROM grn_lines l JOIN grn_headers gh ON gh.id = l.grn_id
        UNION ALL
        SELECT rh.requisition_no, 'Requisition line', 'requisition', rh.id, l.item_id, l.item_code
          FROM requisition_lines l JOIN requisition_headers rh ON rh.id = l.requisition_id
      ) d JOIN items i ON i.id = d.item_id
       WHERE upper(trim(d.item_code)) <> upper(trim(i.item_code))`,
  },

  /* ── Stock ─────────────────────────────────────────────────────────────── */
  {
    code: 'STOCK_LEDGER_MISMATCH', area: 'stock', ref: 'I9', severity: 'HIGH', unit: 'live items',
    label: 'Item stock differs from the sum of its stock ledger',
    cause: 'Live stock was overwritten without a ledger row before 2026-10-16 and those items were not aligned; later sheet syncs carry the gap forward.',
    decides: 'Owner: which figure is true (sheet or ledger); then the existing Stock Alignment repair.',
    sql: String.raw`
      SELECT i.item_code AS doc_no,
             'Item stock ' || ${q('i.live_stock_qty')} || ', ledger ' || ${q('COALESCE(l.balance, 0)')}
             || CASE WHEN i.is_active THEN '' ELSE ' (inactive)' END AS detail,
             'item' AS entity, i.id AS entity_id, abs(COALESCE(l.balance, 0) - i.live_stock_qty) AS rank
        FROM items i
        LEFT JOIN ${LEDGER_BALANCE} l ON l.item_id = i.id
       WHERE i.deleted_at IS NULL AND abs(COALESCE(l.balance, 0) - i.live_stock_qty) > 0.0001`,
  },
  {
    code: 'DELETED_ITEM_HOLDS_STOCK', area: 'stock', ref: 'I9', severity: 'LOW', unit: 'deleted items',
    label: 'Deleted items still holding a stock figure',
    cause: 'Items soft-deleted on 15/16-Oct kept their imported stock figure; they have no ledger and no documents.',
    decides: 'Owner: zero them through an authorised correction.',
    sql: String.raw`
      SELECT i.item_code AS doc_no, 'Stock ' || ${q('i.live_stock_qty')} || ', deleted ' || to_char(i.deleted_at, 'YYYY-MM-DD') AS detail,
             'item' AS entity, i.id AS entity_id, abs(i.live_stock_qty) AS rank
        FROM items i
       WHERE i.deleted_at IS NOT NULL AND i.live_stock_qty <> 0`,
  },
  {
    code: 'NEGATIVE_ITEM_STOCK', area: 'stock', ref: 'I10', severity: 'HIGH', unit: 'live items',
    label: 'Items with negative stock (item figure or ledger sum)',
    cause: 'An issue or correction took more than was in stock.',
    decides: 'Store: physical count, then a stock adjustment.',
    sql: String.raw`
      SELECT i.item_code AS doc_no, 'Item stock ' || ${q('i.live_stock_qty')} || ', ledger ' || ${q('COALESCE(l.balance, 0)')} AS detail,
             'item' AS entity, i.id AS entity_id, NULL::numeric AS rank
        FROM items i
        LEFT JOIN ${LEDGER_BALANCE} l ON l.item_id = i.id
       WHERE i.deleted_at IS NULL AND (i.live_stock_qty < 0 OR COALESCE(l.balance, 0) < -0.0001)`,
  },
  {
    code: 'NEGATIVE_INVENTORY_STOCK', area: 'stock', ref: 'I10', severity: 'LOW', unit: 'inventory rows',
    label: 'Category inventory rows with negative stock',
    cause: 'The category stock sheet itself is negative (the inventory sync quarantines these as NEGATIVE_STOCK).',
    decides: 'Store: correct the category sheet.',
    sql: String.raw`
      SELECT ii.category || ' ' || ii.item_code AS doc_no, 'Stock ' || ${q('ii.live_stock_qty')} AS detail,
             'inventory_item' AS entity, ii.id AS entity_id, NULL::numeric AS rank
        FROM inventory_items ii
       WHERE ii.deleted_at IS NULL AND ii.live_stock_qty < 0`,
  },
  {
    code: 'INVENTORY_ERP_ONLY', area: 'stock', ref: 'I11', severity: 'MEDIUM', unit: 'inventory rows',
    label: 'Category inventory rows on no sheet (ERP_ONLY), never revisited',
    cause: 'One-off ERP-side creation on 15-Oct; category totals still count them.',
    decides: 'Owner: retire them (authorised correction) or confirm them.',
    sql: String.raw`
      SELECT ii.category || ' ' || ii.item_code AS doc_no,
             'Stock ' || ${q('ii.live_stock_qty')} || ', created ' || to_char(ii.created_at, 'YYYY-MM-DD') AS detail,
             'inventory_item' AS entity, ii.id AS entity_id, abs(ii.live_stock_qty) AS rank
        FROM inventory_items ii
       WHERE ii.deleted_at IS NULL AND ii.recon_status = 'ERP_ONLY'`,
  },
  {
    code: 'INVENTORY_ERP_ONLY_DUPLICATES_SHEET_ROW', area: 'stock', ref: 'I11', severity: 'MEDIUM', unit: 'inventory rows',
    label: 'ERP_ONLY inventory rows whose code is listed on another category sheet',
    cause: 'The same code was created in GENERAL on 15-Oct while another category sheet lists it: the stock is counted twice in category totals.',
    decides: 'Owner: retire the ERP_ONLY row (authorised correction).',
    sql: String.raw`
      SELECT ii.category || ' ' || ii.item_code AS doc_no,
             'Stock ' || ${q('ii.live_stock_qty')} || '; also on ' || string_agg(DISTINCT o.category, ', ') AS detail,
             'inventory_item' AS entity, ii.id AS entity_id, abs(ii.live_stock_qty) AS rank
        FROM inventory_items ii
        JOIN inventory_items o ON upper(trim(o.item_code)) = upper(trim(ii.item_code)) AND o.category <> ii.category
                              AND o.deleted_at IS NULL AND o.source_tab IS NOT NULL
       WHERE ii.deleted_at IS NULL AND ii.recon_status = 'ERP_ONLY'
       GROUP BY ii.id, ii.category, ii.item_code, ii.live_stock_qty`,
  },
  {
    code: 'INVENTORY_DUPLICATE_CATEGORY_CODE', area: 'stock', ref: 'I11', severity: 'LOW', unit: 'groups of rows',
    label: 'Category inventory rows repeating one code in one category (case / spaces ignored)',
    cause: 'A sheet row whose code differs only by case or a trailing space.',
    decides: 'Store: remove the repeat in the category sheet.',
    sql: String.raw`
      SELECT min(ii.category) || ' ' || string_agg('"' || ii.item_code || '"', ' ~ ' ORDER BY ii.id) AS doc_no,
             count(*) || ' rows' AS detail, 'inventory_item' AS entity, min(ii.id) AS entity_id, count(*)::numeric AS rank
        FROM inventory_items ii
       WHERE ii.deleted_at IS NULL
       GROUP BY ii.category, upper(trim(ii.item_code))
      HAVING count(*) > 1`,
  },
  {
    code: 'GRN_LINE_WITHOUT_MLN', area: 'stock', ref: 'G5', severity: 'HIGH', unit: 'GRN lines',
    label: 'Posted GRN lines without an MLN (and not held for QC)',
    cause: 'A GRN line was posted without going through the stock inward path.',
    decides: 'Store / administrator: investigate the GRN before any issue against it.',
    sql: String.raw`
      SELECT gh.grn_no || ' / ' || gl.item_code AS doc_no, 'Qty ' || ${q('gl.grn_qty')} || ', no MLN' AS detail,
             'grn' AS entity, gh.id AS entity_id, NULL::numeric AS rank
        FROM grn_lines gl
        JOIN grn_headers gh ON gh.id = gl.grn_id
       WHERE gh.status = 'POSTED'
         AND gl.voided_at IS NULL -- a line removed from its GRN (migration 147) holds no stock (one held for QC never got an MLN)
         AND NOT EXISTS (SELECT 1 FROM grn_line_mlns m WHERE m.grn_line_id = gl.id)
         AND NOT ${HELD_FOR_QC('gl')}`,
  },
  {
    code: 'GRN_LINE_STOCK_MISMATCH', area: 'stock', ref: 'G6', severity: 'HIGH', unit: 'GRN lines',
    label: 'Posted GRN lines whose stock ledger net differs from the usable quantity',
    cause: 'Stock for the line was written outside the GRN path, or a correction was not ledgered.',
    decides: 'Store / administrator: investigate; corrections go through the GRN screen.',
    sql: String.raw`
      SELECT gh.grn_no || ' / ' || gl.item_code AS doc_no,
             'Usable ' || ${q('COALESCE(gl.accepted_qty, gl.grn_qty)')} || ', ledger ' || ${q('COALESCE(l.net, 0)')} AS detail,
             'grn' AS entity, gh.id AS entity_id, abs(COALESCE(gl.accepted_qty, gl.grn_qty) - COALESCE(l.net, 0)) AS rank
        FROM grn_lines gl
        JOIN grn_headers gh ON gh.id = gl.grn_id
        LEFT JOIN (SELECT grn_line_id, SUM(inward_qty - outward_qty) AS net FROM stock_ledger
                    WHERE grn_line_id IS NOT NULL AND txn_type IN ('GRN_INWARD', 'GRN_REVERSAL') GROUP BY grn_line_id) l
               ON l.grn_line_id = gl.id
       WHERE gh.status = 'POSTED' AND NOT ${HELD_FOR_QC('gl')}
         AND abs(COALESCE(gl.accepted_qty, gl.grn_qty) - COALESCE(l.net, 0)) > 0.0001`,
  },
  {
    code: 'CANCELLED_GRN_STOCK_NOT_REVERSED', area: 'stock', severity: 'HIGH', unit: 'GRN lines',
    label: 'Lines of cancelled GRNs whose stock was not fully reversed',
    cause: 'A GRN was cancelled without its stock reversal.',
    decides: 'Administrator: investigate; never adjust by hand.',
    sql: String.raw`
      SELECT gh.grn_no || ' / ' || gl.item_code AS doc_no, 'Ledger net ' || ${q('l.net')} || ' after cancellation' AS detail,
             'grn' AS entity, gh.id AS entity_id, abs(l.net) AS rank
        FROM grn_lines gl
        JOIN grn_headers gh ON gh.id = gl.grn_id
        JOIN (SELECT grn_line_id, SUM(inward_qty - outward_qty) AS net FROM stock_ledger
               WHERE grn_line_id IS NOT NULL GROUP BY grn_line_id) l ON l.grn_line_id = gl.id
       WHERE gh.status = 'CANCELLED' AND abs(l.net) > 0.0001`,
  },
  {
    code: 'LEDGER_ROW_WITHOUT_DOCUMENT', area: 'stock', ref: 'G6', severity: 'LOW', unit: 'ledger rows',
    label: 'Stock ledger rows whose GRN, issue or adjustment does not exist',
    cause: 'A test posting on production (TEST-GRN-001 / TEST-ISS-001, net 0), or a document removed outside the ERP.',
    decides: 'Administrator: confirm they are test rows (listed as known; nothing to correct when the net is 0).',
    sql: String.raw`
      SELECT sl.reference_no AS doc_no,
             sl.txn_type || ' ' || ${q('sl.inward_qty - sl.outward_qty')} || ' on ' || COALESCE(i.item_code, '#' || sl.item_id)
             || ', ' || to_char(sl.created_at, 'YYYY-MM-DD') AS detail,
             'stock_ledger' AS entity, sl.id AS entity_id, NULL::numeric AS rank
        FROM stock_ledger sl
        LEFT JOIN items i ON i.id = sl.item_id
       WHERE (sl.txn_type IN ('GRN_INWARD', 'GRN_REVERSAL')
              AND NOT EXISTS (SELECT 1 FROM grn_headers h WHERE h.id = sl.reference_id AND h.grn_no = sl.reference_no))
          OR (sl.txn_type IN ('REQUISITION_ISSUE', 'REQUISITION_REVERSAL')
              AND NOT EXISTS (SELECT 1 FROM requisition_issues ri WHERE ri.issue_slip_no = sl.reference_no)
              AND NOT EXISTS (SELECT 1 FROM requisition_headers h WHERE h.id = sl.reference_id AND sl.reference_type = 'REQUISITION'))
          OR (sl.txn_type IN ('DIRECT_ISSUE', 'DIRECT_ISSUE_REVERSAL')
              AND NOT EXISTS (SELECT 1 FROM direct_issue_headers h WHERE h.id = sl.reference_id OR h.issue_no = sl.reference_no))
          OR (sl.txn_type IN ('STOCK_ADJUSTMENT', 'STOCK_ADJUSTMENT_REVERSAL')
              AND NOT EXISTS (SELECT 1 FROM stock_adjustments h WHERE h.id = sl.reference_id))`,
  },
  {
    code: 'DIRECT_ISSUE_LEDGER_MISMATCH', area: 'stock', ref: 'R4', severity: 'HIGH', unit: 'direct issues',
    label: 'Direct issues whose stock ledger does not match the issued quantity',
    cause: 'An issue saved without its ledger rows.',
    decides: 'Store / administrator: investigate the issue.',
    sql: String.raw`
      SELECT dh.issue_no AS doc_no, 'Issued ' || ${q('dl.qty')} || ', ledger out ' || ${q('COALESCE(l.qty, 0)')} AS detail,
             'direct_issue' AS entity, dh.id AS entity_id, NULL::numeric AS rank
        FROM direct_issue_headers dh
        JOIN (SELECT direct_issue_id, SUM(issue_qty) AS qty FROM direct_issue_lines GROUP BY direct_issue_id) dl ON dl.direct_issue_id = dh.id
        LEFT JOIN (SELECT reference_id, SUM(outward_qty - inward_qty) AS qty FROM stock_ledger
                    WHERE txn_type = 'DIRECT_ISSUE' GROUP BY reference_id) l ON l.reference_id = dh.id
       WHERE dh.status = 'ISSUED' AND abs(dl.qty - COALESCE(l.qty, 0)) > 0.0001`,
  },

  /* ── Indents ───────────────────────────────────────────────────────────── */
  {
    code: 'INDENT_LINE_QTY_NOT_POSITIVE', area: 'indents', ref: 'N1', severity: 'HIGH', unit: 'indent lines',
    label: 'Indent lines with a quantity of zero or less',
    cause: 'Not possible through the ERP (database rule); would mean data written outside it.',
    decides: 'Administrator.',
    sql: String.raw`
      SELECT ih.indent_no || ' / ' || il.item_code AS doc_no, 'Qty ' || ${q('il.indent_qty')} AS detail,
             'indent' AS entity, ih.id AS entity_id, NULL::numeric AS rank
        FROM purchase_indent_lines il JOIN purchase_indent_headers ih ON ih.id = il.indent_id
       WHERE il.indent_qty <= 0`,
  },
  {
    code: 'INDENT_LINE_OVER_ORDERED', area: 'indents', ref: 'N2', severity: 'HIGH', unit: 'indent lines', invariant: true,
    label: 'No indent line is over-ordered',
    cause: 'The PO sheet import records the full PO quantity against the first matching indent line, with no remaining-quantity check.',
    decides: 'Owner: may a PO order more than its indent? Then an authorised correction and a sync code change.',
    sql: String.raw`
      SELECT b.indent_no || ' / ' || b.item_code AS doc_no,
             'Ordered ' || ${q('b.ordered_qty')} || ' vs indent ' || ${q('b.indent_qty')} AS detail,
             'indent' AS entity, b.indent_id AS entity_id, (b.ordered_qty - b.indent_qty) AS rank
        FROM v_indent_line_balance b
       WHERE b.ordered_qty > b.indent_qty`,
  },
  {
    code: 'PO_SOURCE_INDENT_NOT_APPROVED', area: 'indents', ref: 'N3', severity: 'HIGH', unit: 'PO sources', invariant: true,
    label: 'Every PO source points at an approved indent',
    cause: 'Sheet indents arrive PENDING_APPROVAL (the mapping has no approval column) and the PO import links by number without a status check.',
    decides: 'Owner: repeat the historical approval of ordered sheet indents (as on 21-Oct)? Then an authorised correction.',
    sql: String.raw`
      SELECT ph.po_no || ' / ' || pol.item_code || ' <- ' || ih.indent_no AS doc_no,
             'Indent ' || ih.status || ', PO ' || ph.status AS detail,
             'po' AS entity, ph.id AS entity_id, NULL::numeric AS rank
        FROM po_indent_sources pis
        JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
        JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
        JOIN purchase_order_headers ph ON ph.id = pol.po_id
       WHERE ih.status NOT IN ('APPROVED', 'CLOSED')`,
  },
  {
    code: 'INDENT_REJECTED_WITHOUT_REASON', area: 'indents', severity: 'MEDIUM', unit: 'indents', invariant: true,
    label: 'Every rejected indent carries a reason',
    cause: 'Not possible through the ERP (database rule).',
    decides: 'Administrator.',
    sql: String.raw`
      SELECT ih.indent_no AS doc_no, 'Rejected without a reason' AS detail, 'indent' AS entity, ih.id AS entity_id, NULL::numeric AS rank
        FROM purchase_indent_headers ih
       WHERE ih.status = 'REJECTED' AND (ih.rejection_reason IS NULL OR trim(ih.rejection_reason) = '')`,
  },
  {
    code: 'INDENT_APPROVED_WITHOUT_APPROVAL_ROW', area: 'indents', ref: 'N4', severity: 'MEDIUM', unit: 'indents',
    label: 'Approved indents without an approval record',
    cause: 'An indent set to APPROVED outside the approval screen.',
    decides: 'Owner / administrator: record who approved it.',
    sql: String.raw`
      SELECT ih.indent_no AS doc_no, 'Approved ' || COALESCE(to_char(ih.approved_at, 'YYYY-MM-DD'), '(no date)') || ', no approval record' AS detail,
             'indent' AS entity, ih.id AS entity_id, NULL::numeric AS rank
        FROM purchase_indent_headers ih
       WHERE ih.status = 'APPROVED'
         AND NOT EXISTS (SELECT 1 FROM indent_approvals a WHERE a.indent_id = ih.id AND a.action = 'APPROVE')`,
  },
  {
    code: 'INDENT_REQUIRED_BY_MISSING', area: 'indents', ref: 'N5', severity: 'MEDIUM', unit: 'open indents',
    label: 'Open indents without a required-by date',
    cause: 'The indent sync maps "Required By" but never writes it.',
    decides: 'Code fix (write it from the sheet); a backfill needs an authorised sheet read.',
    sql: String.raw`
      SELECT ih.indent_no AS doc_no, ih.status || ', dated ' || to_char(ih.indent_date, 'YYYY-MM-DD') AS detail,
             'indent' AS entity, ih.id AS entity_id, NULL::numeric AS rank
        FROM purchase_indent_headers ih
       WHERE ih.status IN ('PENDING_APPROVAL', 'APPROVED') AND ih.required_by_date IS NULL
         AND NOT EXISTS (SELECT 1 FROM purchase_indent_lines il WHERE il.indent_id = ih.id AND il.required_by_date IS NOT NULL)`,
  },
  {
    code: 'PO_DATED_BEFORE_INDENT', area: 'indents', ref: 'N6', severity: 'LOW', unit: 'PO sources',
    label: 'Purchase orders dated before the indent they order',
    cause: 'Back-entry in the sheet.',
    decides: 'Owner (informational).',
    sql: String.raw`
      SELECT ph.po_no || ' / ' || pol.item_code || ' <- ' || ih.indent_no AS doc_no,
             'PO ' || to_char(ph.po_date, 'YYYY-MM-DD') || ', indent ' || to_char(ih.indent_date, 'YYYY-MM-DD') AS detail,
             'po' AS entity, ph.id AS entity_id, (ih.indent_date - ph.po_date)::numeric AS rank
        FROM po_indent_sources pis
        JOIN purchase_indent_headers ih ON ih.id = pis.indent_id
        JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
        JOIN purchase_order_headers ph ON ph.id = pol.po_id
       WHERE ph.status <> 'CANCELLED' AND ph.po_date < ih.indent_date`,
  },
  {
    code: 'INDENT_DUPLICATE_LINES', area: 'indents', ref: 'N7', severity: 'LOW', unit: 'groups of lines',
    label: 'Indents listing the same item on more than one line',
    cause: 'Sheet rows repeated; the indent sync appends a line per row.',
    decides: 'Purchase: the existing "duplicate indent lines" repair.',
    sql: String.raw`
      SELECT ih.indent_no || ' / ' || min(il.item_code) AS doc_no,
             count(*) || ' lines: ' || string_agg(${q('il.indent_qty')}, ' + ' ORDER BY il.line_no) AS detail,
             'indent' AS entity, ih.id AS entity_id, NULL::numeric AS rank
        FROM purchase_indent_lines il JOIN purchase_indent_headers ih ON ih.id = il.indent_id
       WHERE ih.status <> 'CANCELLED'
       GROUP BY ih.id, ih.indent_no, il.item_id
      HAVING count(*) > 1`,
  },
  {
    code: 'INDENT_LINE_UOM_DIFFERS', area: 'indents', ref: 'N8', severity: 'LOW', unit: 'indent lines',
    label: 'Indent lines whose unit differs from the item\'s unit',
    cause: 'The sheet unit differs from the Item Master unit.',
    decides: 'Owner.',
    sql: String.raw`
      SELECT ih.indent_no || ' / ' || il.item_code AS doc_no, 'Line ' || lu.code || ', item ' || iu.code AS detail,
             'indent' AS entity, ih.id AS entity_id, NULL::numeric AS rank
        FROM purchase_indent_lines il
        JOIN purchase_indent_headers ih ON ih.id = il.indent_id
        JOIN items i ON i.id = il.item_id
        JOIN lookups lu ON lu.id = il.uom_id
        JOIN lookups iu ON iu.id = i.uom_id
       WHERE ih.status <> 'CANCELLED' AND ${unitKey('lu.code')} <> ${unitKey('iu.code')}`,
  },
  {
    code: 'INDENT_TYPE_MISSING_OR_INACTIVE', area: 'indents', ref: 'N9', severity: 'MEDIUM', unit: 'indents',
    label: 'Indents whose indent type is missing or switched off',
    cause: 'The document-type sync replaced the INDENT_TYPE list and switched the old types off.',
    decides: 'Owner / code: the indent type rules (indent workflow package).',
    sql: String.raw`
      SELECT ih.indent_no AS doc_no,
             CASE WHEN t.id IS NULL THEN 'No indent type' ELSE 'Type ' || t.code || ' is switched off' END AS detail,
             'indent' AS entity, ih.id AS entity_id, NULL::numeric AS rank
        FROM purchase_indent_headers ih
        LEFT JOIN lookups t ON t.id = ih.indent_type_id
       WHERE ih.status <> 'CANCELLED' AND (t.id IS NULL OR NOT t.is_active OR t.deleted_at IS NOT NULL)`,
  },
  {
    code: 'INDENT_HEADER_FIELDS_MISSING', area: 'indents', ref: 'N9', severity: 'MEDIUM', unit: 'indents',
    label: 'Indents without department, cost centre or requester',
    cause: 'The indent sheet mapping carries none of these fields.',
    decides: 'Owner / code: the indent workflow package.',
    sql: String.raw`
      SELECT ih.indent_no AS doc_no,
             'Missing: ' || concat_ws(', ',
               CASE WHEN ih.department_id IS NULL THEN 'department' END,
               CASE WHEN ih.cost_centre_id IS NULL THEN 'cost centre' END,
               CASE WHEN ih.requested_by_user_id IS NULL THEN 'requester' END) AS detail,
             'indent' AS entity, ih.id AS entity_id, NULL::numeric AS rank
        FROM purchase_indent_headers ih
       WHERE ih.status <> 'CANCELLED'
         AND (ih.department_id IS NULL OR ih.cost_centre_id IS NULL OR ih.requested_by_user_id IS NULL)`,
  },
  {
    code: 'INDENT_STALE_PENDING_APPROVAL', area: 'indents', ref: 'N10', severity: 'MEDIUM', unit: 'indents',
    label: `Indents waiting for approval for more than ${STALE_DAYS} days`,
    cause: 'Sheet indents arrive pending and there is no approval routine for them.',
    decides: 'Owner: approve, reject or close.',
    sql: String.raw`
      SELECT ih.indent_no AS doc_no, (CURRENT_DATE - ih.indent_date) || ' days, dated ' || to_char(ih.indent_date, 'YYYY-MM-DD') AS detail,
             'indent' AS entity, ih.id AS entity_id, (CURRENT_DATE - ih.indent_date)::numeric AS rank
        FROM purchase_indent_headers ih
       WHERE ih.status = 'PENDING_APPROVAL' AND ih.indent_date < CURRENT_DATE - ${STALE_DAYS}`,
  },
  {
    code: 'INDENT_DATED_BEFORE_FY', area: 'indents', ref: 'N11', severity: 'LOW', unit: 'indents',
    label: 'Indents dated before the financial year in which they were recorded',
    cause: 'Possible day/month swap in the sheet, or a genuine carry-over (not verified).',
    decides: 'Owner: confirm the dates.',
    sql: String.raw`
      SELECT ih.indent_no AS doc_no, 'Dated ' || to_char(ih.indent_date, 'YYYY-MM-DD') || ', recorded ' || to_char(ih.created_at, 'YYYY-MM-DD') AS detail,
             'indent' AS entity, ih.id AS entity_id, NULL::numeric AS rank
        FROM purchase_indent_headers ih
       WHERE ih.indent_date < ${fyStart('ih.created_at')}`,
  },
  {
    code: 'INDENT_WITHOUT_LINES', area: 'indents', severity: 'LOW', unit: 'indents',
    label: 'Indents (not draft or cancelled) without any line',
    cause: 'Lines removed outside the ERP or a failed import.',
    decides: 'Administrator.',
    sql: String.raw`
      SELECT ih.indent_no AS doc_no, ih.status AS detail, 'indent' AS entity, ih.id AS entity_id, NULL::numeric AS rank
        FROM purchase_indent_headers ih
       WHERE ih.status NOT IN ('DRAFT', 'CANCELLED')
         AND NOT EXISTS (SELECT 1 FROM purchase_indent_lines il WHERE il.indent_id = ih.id)`,
  },

  /* ── Purchase orders ───────────────────────────────────────────────────── */
  {
    code: 'PO_LINE_RATE_ZERO', area: 'pos', ref: 'P1', severity: 'HIGH', unit: 'PO lines',
    label: 'PO lines with a rate of 0',
    cause: 'The sheet row had no rate at first import; an existing line is never updated by the sync.',
    decides: 'Purchase / owner: enter the rate (an authorised correction when the sync already reports it, see the next check).',
    sql: String.raw`
      SELECT ph.po_no || ' / ' || pol.item_code AS doc_no, 'Line ' || pol.line_no || ', PO ' || ph.status || ', qty ' || ${q('pol.po_qty')} AS detail,
             'po' AS entity, ph.id AS entity_id, NULL::numeric AS rank
        FROM purchase_order_lines pol JOIN purchase_order_headers ph ON ph.id = pol.po_id
       WHERE ph.status NOT IN ('DRAFT', 'CANCELLED') AND pol.rate = 0`,
  },
  {
    code: 'PO_RATE_ZERO_SHEET_HAS_RATE', area: 'pos', ref: 'P1b', severity: 'HIGH', unit: 'PO lines',
    label: 'Zero-rate PO lines for which the sync reports a rate on the sheet',
    cause: 'The sheet was given a rate after import; the sync keeps the ERP value and records VALUE_MISMATCH.',
    decides: 'Purchase / owner: approve taking the sheet rate (evidence = the sync\'s own error row).',
    sql: String.raw`
      SELECT doc_no, detail, entity, entity_id, rank FROM (
        SELECT DISTINCT ON (pol.id)
               ph.po_no || ' / ' || pol.item_code AS doc_no,
               'Line ' || pol.line_no || ': ERP rate 0, the sheet says ' || (e.incoming_value ->> 'rate') || ' (sync error #' || e.id || ')' AS detail,
               'po' AS entity, ph.id AS entity_id, NULL::numeric AS rank
          FROM purchase_order_lines pol
          JOIN purchase_order_headers ph ON ph.id = pol.po_id
          JOIN google_sync_errors e ON e.resolved_at IS NULL AND e.error_code = 'VALUE_MISMATCH'
                                   AND upper(e.business_key) = upper(ph.po_no || ' / ' || pol.item_code)
         WHERE ph.status NOT IN ('DRAFT', 'CANCELLED') AND pol.rate = 0
           AND (CASE WHEN (e.incoming_value ->> 'rate') ~ '^[0-9]+(\.[0-9]+)?$' THEN (e.incoming_value ->> 'rate')::numeric ELSE 0 END) > 0
         ORDER BY pol.id, e.id DESC
      ) x`,
  },
  {
    code: 'PO_VALUE_MISMATCH_OPEN', area: 'pos', ref: 'P2', severity: 'MEDIUM', unit: 'sync conflicts',
    label: 'PO lines the sheet shows with another quantity or rate (open sync conflicts)',
    cause: 'The sheet was edited after import; the ERP keeps its value.',
    decides: 'Owner: which side wins, line by line.',
    sql: String.raw`
      SELECT COALESCE(e.business_key, e.sheet_name) AS doc_no, left(e.error_message, 200) AS detail,
             'sync_error' AS entity, e.id AS entity_id, NULL::numeric AS rank
        FROM google_sync_errors e
       WHERE e.resolved_at IS NULL AND e.error_code = 'VALUE_MISMATCH'`,
  },
  {
    code: 'PO_INDENT_LINE_WITHOUT_SOURCE', area: 'pos', ref: 'P3', severity: 'MEDIUM', unit: 'PO lines',
    label: 'Indent-based PO lines without an indent source',
    cause: 'The row named an indent that has no line for that item (often a description used as the item code).',
    decides: 'Purchase: name the indent line; re-pointing needs an authorised correction.',
    sql: String.raw`
      SELECT ph.po_no || ' / ' || pol.item_code AS doc_no, 'PO ' || ph.status || ', no indent source' AS detail,
             'po' AS entity, ph.id AS entity_id, NULL::numeric AS rank
        FROM purchase_order_lines pol JOIN purchase_order_headers ph ON ph.id = pol.po_id
       WHERE ph.source_mode = 'INDENT' AND ph.status <> 'CANCELLED'
         AND NOT EXISTS (SELECT 1 FROM po_indent_sources s WHERE s.po_line_id = pol.id)`,
  },
  {
    code: 'PO_STATUS_NOT_DERIVED', area: 'pos', ref: 'P4', severity: 'HIGH', unit: 'POs', invariant: true,
    label: 'Stored PO status matches the derived status',
    cause: 'A receipt changed without the PO status recompute.',
    decides: 'Administrator: the status recompute (runs after every sync).',
    sql: String.raw`
      SELECT b.po_no AS doc_no, 'Stored ' || b.status || ', derived ' || b.derived_status AS detail,
             'po' AS entity, b.po_id AS entity_id, NULL::numeric AS rank
        FROM v_po_header_balance b
       WHERE b.status <> b.derived_status`,
  },
  {
    code: 'PO_MONEY_COLUMNS_INCONSISTENT', area: 'pos', severity: 'HIGH', unit: 'PO lines', invariant: true,
    label: 'Generated money columns are consistent',
    cause: 'Not possible through the ERP (generated columns).',
    decides: 'Administrator.',
    sql: String.raw`
      SELECT ph.po_no || ' / ' || pol.item_code AS doc_no, 'Amount ' || pol.amount || ' for ' || pol.po_qty || ' x ' || pol.final_rate AS detail,
             'po' AS entity, ph.id AS entity_id, NULL::numeric AS rank
        FROM purchase_order_lines pol JOIN purchase_order_headers ph ON ph.id = pol.po_id
       WHERE pol.final_rate <> round(pol.rate * (1 - pol.discount_pct / 100), 4)
          OR pol.amount <> round(pol.po_qty * round(pol.rate * (1 - pol.discount_pct / 100), 4), 2)`,
  },
  {
    code: 'NEGATIVE_PENDING', area: 'pos', severity: 'HIGH', unit: 'lines', invariant: true,
    label: 'No negative pending quantities',
    cause: 'Not possible through the balance views (pending is never below 0).',
    decides: 'Administrator.',
    sql: String.raw`
      SELECT b.indent_no || ' / ' || b.item_code AS doc_no, 'Indent pending ' || b.pending_qty AS detail, 'indent' AS entity, b.indent_id AS entity_id, NULL::numeric AS rank
        FROM v_indent_line_balance b WHERE b.pending_qty < 0
      UNION ALL
      SELECT b.po_no || ' / ' || b.item_code, 'PO pending ' || b.pending_grn_qty, 'po', b.po_id, NULL::numeric
        FROM v_po_line_balance b WHERE b.pending_grn_qty < 0`,
  },
  {
    code: 'PO_DELIVERY_DATE_MISSING', area: 'pos', ref: 'P5', severity: 'MEDIUM', unit: 'open POs',
    label: 'Open POs without a delivery date',
    cause: 'The sheet\'s Delivery Date cells are empty or the column header differs (not verified).',
    decides: 'Purchase / owner (PO fields package).',
    sql: String.raw`
      SELECT ph.po_no AS doc_no, ph.status || ', dated ' || to_char(ph.po_date, 'YYYY-MM-DD') AS detail,
             'po' AS entity, ph.id AS entity_id, NULL::numeric AS rank
        FROM purchase_order_headers ph
       WHERE ph.status IN ('OPEN', 'PARTIALLY_RECEIVED') AND ph.delivery_date IS NULL
         AND NOT EXISTS (SELECT 1 FROM purchase_order_lines pol WHERE pol.po_id = ph.id AND pol.delivery_date IS NOT NULL)`,
  },
  {
    code: 'PO_DUPLICATE_LINES', area: 'pos', ref: 'P6', severity: 'MEDIUM', unit: 'groups of lines',
    label: 'POs listing the same item on more than one line',
    cause: 'The sheet lists the item twice; receipts link to the first line only.',
    decides: 'Owner: merge or keep (genuine separate specifications are possible).',
    sql: String.raw`
      SELECT ph.po_no || ' / ' || min(pol.item_code) AS doc_no,
             count(*) || ' lines: ' || string_agg(${q('pol.po_qty')} || ' @ ' || ${q('pol.rate')}, ' + ' ORDER BY pol.line_no) AS detail,
             'po' AS entity, ph.id AS entity_id, NULL::numeric AS rank
        FROM purchase_order_lines pol JOIN purchase_order_headers ph ON ph.id = pol.po_id
       WHERE ph.status <> 'CANCELLED'
       GROUP BY ph.id, ph.po_no, pol.item_id
      HAVING count(*) > 1`,
  },
  {
    code: 'PO_CHARGES_GST_BASE', area: 'pos', ref: 'P7', severity: 'MEDIUM', unit: 'POs',
    label: 'POs with charges or a discount and GST (tax base formula to confirm)',
    cause: 'GST is computed on line amounts only: freight / packing / insurance are untaxed and the header discount is taken after GST.',
    decides: 'Owner: the GST formula (PO fields package).',
    sql: String.raw`
      SELECT ph.po_no AS doc_no,
             concat_ws(', ',
               CASE WHEN ph.freight_value > 0 THEN 'freight ' || ph.freight_value END,
               CASE WHEN ph.packing_value > 0 THEN 'packing ' || ph.packing_value END,
               CASE WHEN ph.insurance_value > 0 THEN 'insurance ' || ph.insurance_value END,
               CASE WHEN ph.discount_value > 0 THEN 'discount ' || ph.discount_value END) || ' with GST lines' AS detail,
             'po' AS entity, ph.id AS entity_id, NULL::numeric AS rank
        FROM purchase_order_headers ph
       WHERE ph.status <> 'CANCELLED'
         AND (ph.freight_value > 0 OR ph.packing_value > 0 OR ph.insurance_value > 0 OR ph.discount_value > 0)
         AND EXISTS (SELECT 1 FROM purchase_order_lines pol WHERE pol.po_id = ph.id AND pol.gst_pct > 0)`,
  },
  {
    code: 'PO_LINE_GST_ZERO', area: 'pos', ref: 'P8', severity: 'HIGH', unit: 'PO lines',
    label: 'PO lines without GST',
    cause: 'The PO sheet mapping has no GST column and items carry no GST rate.',
    decides: 'Owner: the GST source (PO fields package).',
    sql: String.raw`
      SELECT ph.po_no || ' / ' || pol.item_code AS doc_no, 'PO ' || ph.status || CASE WHEN ph.created_by IS NULL THEN ', from the sheet' ELSE '' END AS detail,
             'po' AS entity, ph.id AS entity_id, NULL::numeric AS rank
        FROM purchase_order_lines pol JOIN purchase_order_headers ph ON ph.id = pol.po_id
       WHERE ph.status NOT IN ('DRAFT', 'CANCELLED') AND pol.gst_pct = 0
         -- A 0% the buyer entered (an exempt item) is the line's GST, not a missing one (owner P0 2026-12-01).
         AND pol.gst_source IS DISTINCT FROM 'MANUAL'`,
  },
  {
    code: 'PO_LINE_UOM_DIFFERS', area: 'pos', ref: 'P9', severity: 'HIGH', unit: 'PO lines',
    label: 'PO lines whose unit differs materially from the item\'s unit',
    cause: 'The PO sheet mapping has no unit column, so every sheet PO line got NOS.',
    decides: 'Owner: confirm the sheet\'s PO quantities are in the item\'s unit; then code fix + authorised correction.',
    sql: String.raw`
      SELECT ph.po_no || ' / ' || pol.item_code AS doc_no, 'Line ' || lu.code || ', item ' || iu.code AS detail,
             'po' AS entity, ph.id AS entity_id, NULL::numeric AS rank
        FROM purchase_order_lines pol
        JOIN purchase_order_headers ph ON ph.id = pol.po_id
        JOIN items i ON i.id = pol.item_id
        JOIN lookups lu ON lu.id = pol.uom_id
        JOIN lookups iu ON iu.id = i.uom_id
       WHERE ph.status <> 'CANCELLED' AND ${unitKey('lu.code')} <> ${unitKey('iu.code')}`,
  },
  {
    code: 'PO_STALE_OPEN', area: 'pos', ref: 'P10', severity: 'HIGH', unit: 'POs',
    label: `OPEN POs older than ${STALE_PO_DAYS} days with nothing received`,
    cause: 'Mostly store GRNs imported without a PO link (see the next check), or orders never delivered.',
    decides: 'Purchase: the existing "link store GRNs" repair, then short-close what is really dead.',
    sql: String.raw`
      SELECT b.po_no AS doc_no, b.age_days || ' days, pending value ' || b.pending_amount AS detail,
             'po' AS entity, b.po_id AS entity_id, b.age_days::numeric AS rank
        FROM v_po_header_balance b
       WHERE b.status = 'OPEN' AND b.total_received_qty = 0 AND b.po_date < CURRENT_DATE - ${STALE_PO_DAYS}`,
  },
  {
    code: 'OPEN_PO_WITH_UNLINKED_STORE_GRN', area: 'pos', ref: 'P10', severity: 'HIGH', unit: 'POs',
    label: 'OPEN POs with an unlinked store GRN of the same supplier and item',
    cause: 'The store GRNs imported on 14-Oct carry no PO link; the link repair was never applied.',
    decides: 'Owner: authorise the existing "link store GRNs" repair (dry run on a copy first).',
    sql: String.raw`
      SELECT ph.po_no AS doc_no, 'e.g. ' || min(gh.grn_no) || ' / ' || min(gl.item_code) AS detail,
             'po' AS entity, ph.id AS entity_id, NULL::numeric AS rank
        FROM purchase_order_headers ph
        JOIN purchase_order_lines pol ON pol.po_id = ph.id
        JOIN grn_lines gl ON gl.item_id = pol.item_id AND gl.po_line_id IS NULL
                         AND gl.voided_at IS NULL -- a line removed from its GRN (migration 147) is never linked
        JOIN grn_headers gh ON gh.id = gl.grn_id AND gh.status = 'POSTED' AND gh.supplier_id = ph.supplier_id
       WHERE ph.status = 'OPEN'
       GROUP BY ph.id, ph.po_no`,
  },
  {
    code: 'PO_ON_UNVERIFIED_SUPPLIER', area: 'pos', severity: 'MEDIUM', unit: 'POs',
    label: 'POs on an unverified supplier record (sync-made or import placeholder)',
    cause: 'The sync created a supplier for a sheet name it could not match, or the import used the placeholder supplier.',
    decides: 'Purchase Head: Supplier Exceptions (correct, confirm as new, or dismiss).',
    sql: String.raw`
      SELECT ph.po_no AS doc_no, s.supplier_code || ' ' || s.supplier_name || ', PO ' || ph.status AS detail,
             'po' AS entity, ph.id AS entity_id, NULL::numeric AS rank
        FROM purchase_order_headers ph JOIN suppliers s ON s.id = ph.supplier_id
       WHERE ph.status <> 'CANCELLED' AND ${supplierUnverified('s')}`,
  },
  {
    code: 'PO_DATED_BEFORE_FY', area: 'pos', ref: 'N11', severity: 'LOW', unit: 'POs',
    label: 'POs dated before the financial year in which they were recorded',
    cause: 'Possible day/month swap in the sheet, or a genuine carry-over (not verified).',
    decides: 'Owner: confirm the dates.',
    sql: String.raw`
      SELECT ph.po_no AS doc_no, 'Dated ' || to_char(ph.po_date, 'YYYY-MM-DD') || ', recorded ' || to_char(ph.created_at, 'YYYY-MM-DD') AS detail,
             'po' AS entity, ph.id AS entity_id, NULL::numeric AS rank
        FROM purchase_order_headers ph
       WHERE ph.po_date < ${fyStart('ph.created_at')}`,
  },
  {
    code: 'PO_LINE_QTY_NOT_POSITIVE', area: 'pos', severity: 'HIGH', unit: 'PO lines',
    label: 'PO lines with a quantity of zero or less',
    cause: 'Not possible through the ERP (database rule).',
    decides: 'Administrator.',
    sql: String.raw`
      SELECT ph.po_no || ' / ' || pol.item_code AS doc_no, 'Qty ' || ${q('pol.po_qty')} AS detail,
             'po' AS entity, ph.id AS entity_id, NULL::numeric AS rank
        FROM purchase_order_lines pol JOIN purchase_order_headers ph ON ph.id = pol.po_id
       WHERE pol.po_qty <= 0`,
  },
  {
    code: 'PO_SOURCES_EXCEED_LINE', area: 'pos', severity: 'MEDIUM', unit: 'PO lines',
    label: 'PO lines whose indent sources consume more than the line orders',
    cause: 'Sources written outside the PO screen.',
    decides: 'Administrator.',
    sql: String.raw`
      SELECT ph.po_no || ' / ' || pol.item_code AS doc_no, 'Sources ' || ${q('s.qty')} || ' vs PO qty ' || ${q('pol.po_qty')} AS detail,
             'po' AS entity, ph.id AS entity_id, (s.qty - pol.po_qty) AS rank
        FROM purchase_order_lines pol
        JOIN purchase_order_headers ph ON ph.id = pol.po_id
        JOIN (SELECT po_line_id, SUM(consumed_qty) AS qty FROM po_indent_sources GROUP BY po_line_id) s ON s.po_line_id = pol.id
       WHERE ph.status <> 'CANCELLED' AND s.qty > pol.po_qty + 0.0001`,
  },
  {
    code: 'PO_WITHOUT_LINES', area: 'pos', severity: 'LOW', unit: 'POs',
    label: 'POs (not draft or cancelled) without any line',
    cause: 'Lines removed outside the ERP or a failed import.',
    decides: 'Administrator.',
    sql: String.raw`
      SELECT ph.po_no AS doc_no, ph.status AS detail, 'po' AS entity, ph.id AS entity_id, NULL::numeric AS rank
        FROM purchase_order_headers ph
       WHERE ph.status NOT IN ('DRAFT', 'CANCELLED')
         AND NOT EXISTS (SELECT 1 FROM purchase_order_lines pol WHERE pol.po_id = ph.id)`,
  },

  /* ── GRNs ──────────────────────────────────────────────────────────────── */
  {
    code: 'GRN_LINE_NOT_LINKED_TO_PO', area: 'grns', ref: 'G1', severity: 'HIGH', unit: 'GRN lines',
    label: 'Posted GRN lines not linked to a PO line',
    cause: 'The 14-Oct store GRN import ran before the POs existed; the 23-Nov import linked only what it found.',
    decides: 'Owner: authorise the existing "link store GRNs" repair.',
    sql: String.raw`
      SELECT gh.grn_no || ' / ' || gl.item_code AS doc_no, 'Qty ' || ${q('gl.grn_qty')} || ', dated ' || to_char(gh.grn_date, 'YYYY-MM-DD') AS detail,
             'grn' AS entity, gh.id AS entity_id, NULL::numeric AS rank
        FROM grn_lines gl JOIN grn_headers gh ON gh.id = gl.grn_id
       WHERE gh.status = 'POSTED' AND gl.po_line_id IS NULL
         -- A line removed from its GRN (migration 147) is not a receipt and is never linked.
         AND gl.voided_at IS NULL`,
  },
  {
    code: 'GRN_PARTLY_LINKED', area: 'grns', ref: 'G1b', severity: 'MEDIUM', unit: 'GRNs',
    label: 'Posted GRNs with some lines linked to a PO and some not',
    cause: 'The 23-Nov import linked row by row.',
    decides: 'Owner: the "link store GRNs" repair links the rest or holds them.',
    sql: String.raw`
      SELECT gh.grn_no AS doc_no,
             count(*) FILTER (WHERE gl.po_line_id IS NOT NULL) || ' linked, ' || count(*) FILTER (WHERE gl.po_line_id IS NULL) || ' not' AS detail,
             'grn' AS entity, gh.id AS entity_id, NULL::numeric AS rank
        FROM grn_headers gh JOIN grn_lines gl ON gl.grn_id = gh.id
       WHERE gh.status = 'POSTED'
         AND gl.voided_at IS NULL -- a line removed from its GRN (migration 147) is not counted
       GROUP BY gh.id, gh.grn_no
      HAVING count(*) FILTER (WHERE gl.po_line_id IS NOT NULL) > 0 AND count(*) FILTER (WHERE gl.po_line_id IS NULL) > 0`,
  },
  {
    code: 'PO_LINE_OVER_RECEIVED', area: 'grns', ref: 'G2', severity: 'HIGH', unit: 'PO lines', invariant: true,
    label: 'No PO line is over-received',
    cause: 'The 23-Nov GRN import linked receipts without checking the PO line\'s pending quantity; some are probable duplicates.',
    decides: 'Owner: excess receipts (later release) and duplicates (cancel the GRN).',
    sql: String.raw`
      SELECT b.po_no || ' / ' || b.item_code AS doc_no, 'Received ' || ${q('b.received_qty')} || ' vs PO ' || ${q('b.po_qty')} AS detail,
             'po' AS entity, b.po_id AS entity_id, (b.received_qty - b.po_qty) AS rank
        FROM v_po_line_balance b
       WHERE b.received_qty > b.po_qty`,
  },
  {
    code: 'PROBABLE_DUPLICATE_RECEIPT', area: 'grns', ref: '1.7', severity: 'HIGH', unit: 'GRN line pairs',
    label: 'Sheet GRN lines that repeat an ERP GRN line on the same PO line with the same quantity',
    cause: 'The store recorded a receipt in the sheet that was already received on the ERP GRN screen.',
    decides: 'Owner: confirm, then cancel the duplicate GRN through the GRN screen.',
    sql: String.raw`
      SELECT gh.grn_no || ' ~ ' || eh.grn_no AS doc_no,
             ph.po_no || ' / ' || gl.item_code || ': both received ' || ${q('gl.grn_qty')} AS detail,
             'grn' AS entity, gh.id AS entity_id, NULL::numeric AS rank
        FROM grn_lines gl
        JOIN grn_headers gh ON gh.id = gl.grn_id AND gh.status = 'POSTED' AND gh.created_by IS NULL
        JOIN grn_lines el ON el.po_line_id = gl.po_line_id AND el.id <> gl.id AND round(el.grn_qty, 4) = round(gl.grn_qty, 4)
                         AND el.voided_at IS NULL -- an ERP line removed from its GRN (migration 147) received nothing
        JOIN grn_headers eh ON eh.id = el.grn_id AND eh.status = 'POSTED' AND eh.created_by IS NOT NULL
        JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
        JOIN purchase_order_headers ph ON ph.id = pol.po_id
       WHERE gl.po_line_id IS NOT NULL`,
  },
  {
    code: 'GRN_LINE_ITEM_DIFFERS_FROM_PO', area: 'grns', ref: 'G3', severity: 'HIGH', unit: 'GRN lines',
    label: 'GRN lines linked to a PO line of another item',
    cause: 'A link made outside the GRN screen.',
    decides: 'Administrator.',
    sql: String.raw`
      SELECT gh.grn_no || ' / ' || gl.item_code AS doc_no, 'Linked to ' || ph.po_no || ' / ' || pol.item_code AS detail,
             'grn' AS entity, gh.id AS entity_id, NULL::numeric AS rank
        FROM grn_lines gl
        JOIN grn_headers gh ON gh.id = gl.grn_id
        JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
        JOIN purchase_order_headers ph ON ph.id = pol.po_id
       WHERE gl.item_id <> pol.item_id`,
  },
  {
    code: 'GRN_ACCEPTED_REJECTED_MISMATCH', area: 'grns', ref: 'G4', severity: 'HIGH', unit: 'GRN lines',
    label: 'GRN lines whose accepted + rejected quantity differs from the received quantity',
    cause: 'Not possible through the ERP (database rule); would mean data written outside it.',
    decides: 'Administrator.',
    sql: String.raw`
      SELECT gh.grn_no || ' / ' || gl.item_code AS doc_no,
             'Received ' || ${q('gl.grn_qty')} || ', accepted ' || ${q('COALESCE(gl.accepted_qty, gl.grn_qty)')} || ', rejected ' || ${q('COALESCE(gl.rejected_qty, 0)')} AS detail,
             'grn' AS entity, gh.id AS entity_id, NULL::numeric AS rank
        FROM grn_lines gl JOIN grn_headers gh ON gh.id = gl.grn_id
       WHERE gh.status = 'POSTED' AND (gl.accepted_qty IS NOT NULL OR gl.rejected_qty IS NOT NULL)
         AND round(COALESCE(gl.accepted_qty, gl.grn_qty - COALESCE(gl.rejected_qty, 0)) + COALESCE(gl.rejected_qty, 0), 4) <> round(gl.grn_qty, 4)`,
  },
  {
    code: 'GRN_SUPPLIER_DIFFERS_FROM_PO', area: 'grns', ref: 'G7', severity: 'MEDIUM', unit: 'GRN lines',
    label: 'GRN lines linked to a PO of another supplier',
    cause: 'The 23-Nov GRN import linked by PO number without comparing suppliers.',
    decides: 'Purchase Head: Supplier Exceptions.',
    sql: String.raw`
      SELECT gh.grn_no || ' / ' || gl.item_code AS doc_no, gs.supplier_name || ' vs ' || ph.po_no || ' ' || ps.supplier_name AS detail,
             'grn' AS entity, gh.id AS entity_id, NULL::numeric AS rank
        FROM grn_lines gl
        JOIN grn_headers gh ON gh.id = gl.grn_id
        JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
        JOIN purchase_order_headers ph ON ph.id = pol.po_id
        JOIN suppliers gs ON gs.id = gh.supplier_id
        JOIN suppliers ps ON ps.id = ph.supplier_id
       WHERE gh.status <> 'CANCELLED' AND gh.supplier_id <> ph.supplier_id
         -- A line removed from its GRN (migration 147) no longer receives against that PO.
         AND gl.voided_at IS NULL`,
  },
  {
    code: 'GRN_SPANS_SEVERAL_POS', area: 'grns', ref: 'G8', severity: 'LOW', unit: 'GRNs',
    label: 'GRNs whose lines are linked to more than one PO',
    cause: 'Row-by-row linking of the 23-Nov import (legitimate for a combined delivery).',
    decides: 'Owner (informational).',
    sql: String.raw`
      SELECT gh.grn_no AS doc_no, string_agg(DISTINCT ph.po_no, ', ') AS detail, 'grn' AS entity, gh.id AS entity_id, count(DISTINCT ph.id)::numeric AS rank
        FROM grn_headers gh
        JOIN grn_lines gl ON gl.grn_id = gh.id AND gl.voided_at IS NULL -- a removed line (migration 147) links the GRN to no PO
        JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
        JOIN purchase_order_headers ph ON ph.id = pol.po_id
       WHERE gh.status <> 'CANCELLED'
       GROUP BY gh.id, gh.grn_no
      HAVING count(DISTINCT ph.id) > 1`,
  },
  {
    code: 'GRN_DUPLICATE_LINES', area: 'grns', ref: 'G9', severity: 'LOW', unit: 'groups of lines',
    label: 'GRNs listing the same item on more than one line',
    cause: 'One line per sheet row: split deliveries or repeats (not verified).',
    decides: 'Owner.',
    sql: String.raw`
      SELECT gh.grn_no || ' / ' || min(gl.item_code) AS doc_no,
             count(*) || ' lines: ' || string_agg(${q('gl.grn_qty')}, ' + ' ORDER BY gl.line_no) AS detail,
             'grn' AS entity, gh.id AS entity_id, NULL::numeric AS rank
        FROM grn_lines gl JOIN grn_headers gh ON gh.id = gl.grn_id
       WHERE gh.status <> 'CANCELLED'
         AND gl.voided_at IS NULL -- a line removed from its GRN (migration 147) is not a second line of the item
       GROUP BY gh.id, gh.grn_no, gl.item_id
      HAVING count(*) > 1`,
  },
  {
    code: 'GRN_DATED_BEFORE_PO', area: 'grns', ref: 'G10', severity: 'LOW', unit: 'GRN lines',
    label: 'GRN lines dated before the PO they are linked to',
    cause: 'The PO was raised after the receipt.',
    decides: 'None (informational).',
    sql: String.raw`
      SELECT gh.grn_no || ' / ' || gl.item_code AS doc_no,
             'GRN ' || to_char(gh.grn_date, 'YYYY-MM-DD') || ', ' || ph.po_no || ' ' || to_char(ph.po_date, 'YYYY-MM-DD') AS detail,
             'grn' AS entity, gh.id AS entity_id, (ph.po_date - gh.grn_date)::numeric AS rank
        FROM grn_lines gl
        JOIN grn_headers gh ON gh.id = gl.grn_id
        JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
        JOIN purchase_order_headers ph ON ph.id = pol.po_id
       WHERE gh.status = 'POSTED' AND gh.grn_date < ph.po_date
         -- A line removed from its GRN (migration 147) is not a receipt against that PO.
         AND gl.voided_at IS NULL`,
  },
  {
    code: 'GRN_TYPE_MISSING_OR_INACTIVE', area: 'grns', ref: 'G11', severity: 'MEDIUM', unit: 'GRNs',
    label: 'Posted GRNs whose GRN type is missing or switched off',
    cause: 'The store GRN imports set no type, or the switched-off STANDARD type (23-Nov import).',
    decides: 'Owner: the type-from-number repair (sync package) when approved.',
    sql: String.raw`
      SELECT gh.grn_no AS doc_no,
             CASE WHEN t.id IS NULL THEN 'No GRN type' ELSE 'Type ' || t.code || ' is switched off' END AS detail,
             'grn' AS entity, gh.id AS entity_id, NULL::numeric AS rank
        FROM grn_headers gh
        LEFT JOIN lookups t ON t.id = gh.grn_type_id
       WHERE gh.status = 'POSTED' AND (t.id IS NULL OR NOT t.is_active OR t.deleted_at IS NOT NULL)`,
  },
  {
    code: 'GRN_UNLINKED_ON_PLACEHOLDER_SUPPLIER', area: 'grns', ref: 'G12', severity: 'MEDIUM', unit: 'GRN lines',
    label: 'Unlinked posted GRN lines on the import placeholder supplier SUP-UNSPECIFIED',
    cause: 'The 14-Oct import had no supplier for these rows.',
    decides: 'Purchase Head: Supplier Exceptions, then the link repair.',
    sql: String.raw`
      SELECT gh.grn_no || ' / ' || gl.item_code AS doc_no, 'Qty ' || ${q('gl.grn_qty')} AS detail,
             'grn' AS entity, gh.id AS entity_id, NULL::numeric AS rank
        FROM grn_lines gl
        JOIN grn_headers gh ON gh.id = gl.grn_id
        JOIN suppliers s ON s.id = gh.supplier_id
       WHERE gh.status = 'POSTED' AND gl.po_line_id IS NULL AND s.supplier_code = 'SUP-UNSPECIFIED'
         -- A line removed from its GRN (migration 147) is not a receipt and is never linked.
         AND gl.voided_at IS NULL`,
  },
  {
    code: 'GRN_ON_UNVERIFIED_SUPPLIER', area: 'grns', severity: 'MEDIUM', unit: 'GRNs',
    label: 'GRNs on an unverified supplier record (sync-made or import placeholder)',
    cause: 'The sync created a supplier for a sheet name it could not match, or the import used the placeholder supplier.',
    decides: 'Purchase Head: Supplier Exceptions (correct, confirm as new, or dismiss).',
    sql: String.raw`
      SELECT gh.grn_no AS doc_no, s.supplier_code || ' ' || s.supplier_name AS detail,
             'grn' AS entity, gh.id AS entity_id, NULL::numeric AS rank
        FROM grn_headers gh JOIN suppliers s ON s.id = gh.supplier_id
       WHERE gh.status <> 'CANCELLED' AND ${supplierUnverified('s')}`,
  },
  {
    code: 'GRN_LINE_UOM_DIFFERS_FROM_PO', area: 'grns', ref: 'P9', severity: 'MEDIUM', unit: 'GRN lines',
    label: 'GRN lines whose unit differs materially from their PO line\'s unit',
    cause: 'Sheet PO lines all got NOS while the GRN carries the item\'s unit.',
    decides: 'Owner: as for PO line units.',
    sql: String.raw`
      SELECT gh.grn_no || ' / ' || gl.item_code AS doc_no, 'GRN ' || gu.code || ', ' || ph.po_no || ' ' || pu.code AS detail,
             'grn' AS entity, gh.id AS entity_id, NULL::numeric AS rank
        FROM grn_lines gl
        JOIN grn_headers gh ON gh.id = gl.grn_id
        JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
        JOIN purchase_order_headers ph ON ph.id = pol.po_id
        JOIN lookups gu ON gu.id = gl.uom_id
        JOIN lookups pu ON pu.id = pol.uom_id
       WHERE gh.status = 'POSTED' AND gl.voided_at IS NULL -- a line removed from its GRN (migration 147) received nothing
         AND ${unitKey('gu.code')} <> ${unitKey('pu.code')}`,
  },
  {
    code: 'GRN_WITHOUT_LINES', area: 'grns', severity: 'LOW', unit: 'GRNs',
    label: 'Posted GRNs without any line',
    cause: 'Lines removed outside the ERP or a failed import.',
    decides: 'Administrator.',
    sql: String.raw`
      SELECT gh.grn_no AS doc_no, gh.status AS detail, 'grn' AS entity, gh.id AS entity_id, NULL::numeric AS rank
        FROM grn_headers gh
       WHERE gh.status = 'POSTED'
         -- A line removed from its GRN (migration 147) does not count: the ERP never removes a GRN's last line.
         AND NOT EXISTS (SELECT 1 FROM grn_lines gl WHERE gl.grn_id = gh.id AND gl.voided_at IS NULL)`,
  },
  {
    code: 'DOCUMENT_NUMBER_NEAR_DUPLICATE', area: 'grns', severity: 'MEDIUM', unit: 'groups of documents',
    label: 'Indent, PO or GRN numbers that are the same once punctuation and case are ignored',
    cause: 'A number typed with different separators in the sheet.',
    decides: 'Owner: which document is the real one.',
    sql: String.raw`
      SELECT string_agg(d.no, ' ~ ' ORDER BY d.id) AS doc_no, min(d.kind) || ': ' || count(*) || ' documents' AS detail,
             min(d.entity) AS entity, min(d.id) AS entity_id, count(*)::numeric AS rank
        FROM (
          SELECT 'Indent' AS kind, 'indent' AS entity, id, indent_no AS no FROM purchase_indent_headers
          UNION ALL SELECT 'PO', 'po', id, po_no FROM purchase_order_headers
          UNION ALL SELECT 'GRN', 'grn', id, grn_no FROM grn_headers
        ) d
       GROUP BY d.kind, upper(regexp_replace(d.no, '[^A-Za-z0-9]', '', 'g'))
      HAVING count(*) > 1`,
  },

  /* ── Requisitions ──────────────────────────────────────────────────────── */
  {
    code: 'REQ_ISSUED_OVER_APPROVED', area: 'requisitions', ref: 'R1', severity: 'MEDIUM', unit: 'requisition lines',
    label: 'Requisition lines issued above the approved quantity',
    cause: 'An early ERP issue before the issue limit existed.',
    decides: 'Owner.',
    sql: String.raw`
      SELECT rh.requisition_no || ' / ' || rl.item_code AS doc_no,
             'Issued ' || ${q('iss.qty')} || ', approved ' || ${q('COALESCE(rl.approved_qty, rl.requested_qty)')} AS detail,
             'requisition' AS entity, rh.id AS entity_id, NULL::numeric AS rank
        FROM requisition_lines rl
        JOIN requisition_headers rh ON rh.id = rl.requisition_id
        JOIN (SELECT ril.requisition_line_id, SUM(ril.issue_qty) AS qty FROM requisition_issue_lines ril
                JOIN requisition_issues ri ON ri.id = ril.requisition_issue_id AND ri.status = 'POSTED'
               GROUP BY ril.requisition_line_id) iss ON iss.requisition_line_id = rl.id
       WHERE iss.qty > COALESCE(rl.approved_qty, rl.requested_qty) + 0.0001`,
  },
  {
    code: 'REQ_ISSUED_OVER_REQUESTED', area: 'requisitions', ref: 'R2', severity: 'LOW', unit: 'requisition lines',
    label: 'Requisition lines issued above the requested quantity',
    cause: 'As above.',
    decides: 'Owner.',
    sql: String.raw`
      SELECT rh.requisition_no || ' / ' || rl.item_code AS doc_no,
             'Issued ' || ${q('iss.qty')} || ', requested ' || ${q('rl.requested_qty')} AS detail,
             'requisition' AS entity, rh.id AS entity_id, NULL::numeric AS rank
        FROM requisition_lines rl
        JOIN requisition_headers rh ON rh.id = rl.requisition_id
        JOIN (SELECT ril.requisition_line_id, SUM(ril.issue_qty) AS qty FROM requisition_issue_lines ril
                JOIN requisition_issues ri ON ri.id = ril.requisition_issue_id AND ri.status = 'POSTED'
               GROUP BY ril.requisition_line_id) iss ON iss.requisition_line_id = rl.id
       WHERE iss.qty > rl.requested_qty + 0.0001`,
  },
  {
    code: 'REQ_ISSUE_LEDGER_MISMATCH', area: 'requisitions', ref: 'R4', severity: 'HIGH', unit: 'issue slips',
    label: 'Issue slips whose stock ledger does not match the issued quantity',
    cause: 'An issue saved without its ledger rows.',
    decides: 'Store / administrator: investigate the slip.',
    sql: String.raw`
      SELECT ri.issue_slip_no AS doc_no, rh.requisition_no || ': issued ' || ${q('il.qty')} || ', ledger out ' || ${q('COALESCE(l.qty, 0)')} AS detail,
             'requisition' AS entity, rh.id AS entity_id, NULL::numeric AS rank
        FROM requisition_issues ri
        JOIN requisition_headers rh ON rh.id = ri.requisition_id
        JOIN (SELECT requisition_issue_id, SUM(issue_qty) AS qty FROM requisition_issue_lines GROUP BY requisition_issue_id) il
             ON il.requisition_issue_id = ri.id
        LEFT JOIN (SELECT reference_no, SUM(outward_qty - inward_qty) AS qty FROM stock_ledger
                    WHERE txn_type = 'REQUISITION_ISSUE' GROUP BY reference_no) l
             ON l.reference_no = ri.issue_slip_no
       WHERE ri.status = 'POSTED' AND abs(il.qty - COALESCE(l.qty, 0)) > 0.0001`,
  },
  {
    code: 'REQ_APPROVED_WITHOUT_APPROVAL_ROW', area: 'requisitions', ref: 'R5', severity: 'LOW', unit: 'requisitions',
    label: 'Approved or issued requisitions without an approval record',
    cause: 'The sheet import sets the status from the HOD Approval Status cell without an approval record.',
    decides: 'Owner: a historical reconciliation (authorised correction), as for indents on 21-Oct.',
    sql: String.raw`
      SELECT rh.requisition_no AS doc_no, rh.status || CASE WHEN rh.hod_decided_at IS NULL THEN ', no HOD decision date' ELSE '' END AS detail,
             'requisition' AS entity, rh.id AS entity_id, NULL::numeric AS rank
        FROM requisition_headers rh
       WHERE rh.status IN ('APPROVED', 'PARTIALLY_ISSUED', 'FULLY_ISSUED', 'CLOSED')
         AND NOT EXISTS (SELECT 1 FROM requisition_approvals a WHERE a.requisition_id = rh.id AND a.action = 'APPROVE')`,
  },
  {
    code: 'REQ_STALE_PENDING_APPROVAL', area: 'requisitions', ref: 'R6', severity: 'MEDIUM', unit: 'requisitions',
    label: `Requisitions waiting for HOD approval for more than ${STALE_DAYS} days`,
    cause: 'Sheet-era backlog.',
    decides: 'HOD / owner: approve, reject or close.',
    sql: String.raw`
      SELECT rh.requisition_no AS doc_no, (CURRENT_DATE - rh.requisition_date) || ' days' AS detail,
             'requisition' AS entity, rh.id AS entity_id, (CURRENT_DATE - rh.requisition_date)::numeric AS rank
        FROM requisition_headers rh
       WHERE rh.status = 'PENDING_APPROVAL' AND rh.requisition_date < CURRENT_DATE - ${STALE_DAYS}`,
  },
  {
    code: 'REQ_STALE_APPROVED_NOT_ISSUED', area: 'requisitions', ref: 'R6', severity: 'MEDIUM', unit: 'requisitions',
    label: `Approved requisitions not issued for more than ${STALE_DAYS} days`,
    cause: 'Sheet-era backlog.',
    decides: 'Store / owner: issue or close.',
    sql: String.raw`
      SELECT rh.requisition_no AS doc_no, (CURRENT_DATE - rh.requisition_date) || ' days' AS detail,
             'requisition' AS entity, rh.id AS entity_id, (CURRENT_DATE - rh.requisition_date)::numeric AS rank
        FROM requisition_headers rh
       WHERE rh.status = 'APPROVED' AND rh.requisition_date < CURRENT_DATE - ${STALE_DAYS}
         AND NOT EXISTS (SELECT 1 FROM requisition_issues ri WHERE ri.requisition_id = rh.id AND ri.status = 'POSTED')`,
  },
  {
    code: 'REQ_DATE_IMPLAUSIBLE', area: 'requisitions', ref: 'R7', severity: 'LOW', unit: 'requisitions',
    label: 'Requisitions dated in the future or more than a year before they were recorded',
    cause: 'Sheet typos (not verified).',
    decides: 'Owner / store: confirm the date.',
    sql: String.raw`
      SELECT rh.requisition_no AS doc_no, 'Dated ' || to_char(rh.requisition_date, 'YYYY-MM-DD') || ', recorded ' || to_char(rh.created_at, 'YYYY-MM-DD') AS detail,
             'requisition' AS entity, rh.id AS entity_id, NULL::numeric AS rank
        FROM requisition_headers rh
       WHERE rh.requisition_date > CURRENT_DATE OR rh.requisition_date < rh.created_at::date - 365`,
  },

  /* ── Sync ──────────────────────────────────────────────────────────────── */
  {
    code: 'SYNC_OPEN_ERRORS', area: 'sync', ref: '1.6', severity: 'MEDIUM', unit: 'sync errors',
    label: 'Open Google sync errors and conflicts',
    cause: 'Rows the sync refused or could not match; each says what to correct.',
    decides: 'Purchase / store: correct the sheet row (or the ERP record) named in each.',
    sql: String.raw`
      SELECT COALESCE(e.business_key, e.sheet_name || COALESCE(' row ' || e.row_number, '')) AS doc_no,
             e.error_code || ' (' || e.sheet_name || '): ' || left(e.error_message, 200) AS detail,
             'sync_error' AS entity, e.id AS entity_id, NULL::numeric AS rank
        FROM google_sync_errors e
       WHERE e.resolved_at IS NULL AND e.severity IN ('ERROR', 'CONFLICT')`,
  },
  {
    code: 'SYNC_OPEN_WARNINGS', area: 'sync', ref: '1.6', severity: 'LOW', unit: 'sync warnings',
    label: 'Open Google sync warnings',
    cause: 'Rows the sync accepted with a reservation (an invalid unit, a repeated key).',
    decides: 'Purchase / store: correct the sheet row.',
    sql: String.raw`
      SELECT COALESCE(e.business_key, e.sheet_name || COALESCE(' row ' || e.row_number, '')) AS doc_no,
             e.error_code || ' (' || e.sheet_name || '): ' || left(e.error_message, 200) AS detail,
             'sync_error' AS entity, e.id AS entity_id, NULL::numeric AS rank
        FROM google_sync_errors e
       WHERE e.resolved_at IS NULL AND e.severity = 'WARNING'`,
  },
  {
    code: 'SYNC_FAILED_RUNS_RECENT', area: 'sync', ref: '1.6', severity: 'MEDIUM', unit: 'sync runs',
    label: 'Google sync runs that failed in the last 7 days',
    cause: 'The sheet could not be read or a run broke.',
    decides: 'Administrator: Google Sync screen.',
    sql: String.raw`
      SELECT 'Run #' || j.id AS doc_no, to_char(j.started_at, 'YYYY-MM-DD HH24:MI') || ' UTC: ' || left(COALESCE(j.message, 'failed'), 200) AS detail,
             'sync_job' AS entity, j.id AS entity_id, NULL::numeric AS rank
        FROM google_sync_jobs j
       WHERE j.status = 'FAILED' AND j.started_at > now() - interval '7 days'`,
  },
  {
    code: 'SYNC_RUN_STUCK', area: 'sync', severity: 'MEDIUM', unit: 'sync runs',
    label: 'Google sync runs still marked RUNNING after 2 hours',
    cause: 'The server stopped during a run.',
    decides: 'Administrator: Google Sync screen.',
    sql: String.raw`
      SELECT 'Run #' || j.id AS doc_no, 'Started ' || to_char(j.started_at, 'YYYY-MM-DD HH24:MI') || ' UTC' AS detail,
             'sync_job' AS entity, j.id AS entity_id, NULL::numeric AS rank
        FROM google_sync_jobs j
       WHERE j.status = 'RUNNING' AND j.started_at < now() - interval '2 hours'`,
  },

  /* ── System ────────────────────────────────────────────────────────────── */
  {
    code: 'NO_ACTIVE_SUPER_ADMIN', area: 'system', severity: 'HIGH', unit: 'problems', invariant: true,
    label: 'At least one active Super Admin exists',
    cause: 'Every Super Admin was deactivated or deleted.',
    decides: 'Administrator: npm run admin:recover.',
    sql: String.raw`
      SELECT 'SUPER_ADMIN' AS doc_no, 'No active Super Admin account' AS detail, 'user' AS entity, NULL::bigint AS entity_id, NULL::numeric AS rank
       WHERE NOT EXISTS (
         SELECT 1 FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
          WHERE r.code = 'SUPER_ADMIN' AND u.is_active AND u.deleted_at IS NULL)`,
  },

  /* ── Need the Google sheets: never claimed reconciled ─────────────────── */
  {
    code: 'SHEET_RATES_FOR_ZERO_RATE_LINES', area: 'pos', ref: 'P1c', severity: 'MEDIUM', unit: 'PO lines',
    label: 'Whether the PO sheet holds rates for the zero-rate lines without an open mismatch',
    cause: 'The sync reports only lines whose sheet value differs.', decides: 'Owner.',
    sheetOnly: { reason: 'Needs a read of the PO tab of the store sheet; the ERP does not read Google Sheets for this report.' },
  },
  {
    code: 'SHEET_REQUIRED_BY_DATES', area: 'indents', ref: 'N5', severity: 'MEDIUM', unit: 'indents',
    label: 'Whether the indent sheet holds required-by dates',
    cause: 'The column is mapped but never written.', decides: 'Owner.',
    sheetOnly: { reason: 'Needs a read of the indent tab; not authorised for this report.' },
  },
  {
    code: 'SHEET_DELIVERY_DATES', area: 'pos', ref: 'P5', severity: 'MEDIUM', unit: 'POs',
    label: 'Whether the PO sheet holds delivery dates',
    cause: 'The cells may be empty or the header may differ.', decides: 'Owner.',
    sheetOnly: { reason: 'Needs a read of the PO tab; not authorised for this report.' },
  },
  {
    code: 'SHEET_PO_QUANTITY_UNITS', area: 'pos', ref: 'P9', severity: 'HIGH', unit: 'PO lines',
    label: 'Which unit the PO sheet\'s quantities are in',
    cause: 'The PO tab has no unit column.', decides: 'Owner.',
    sheetOnly: { reason: 'Only the business (or a read of the PO tab) can say whether a quantity is in Nos or the item\'s unit.' },
  },
  {
    code: 'SHEET_ACCEPTED_REJECTED', area: 'grns', ref: 'G4', severity: 'MEDIUM', unit: 'GRN lines',
    label: 'Whether the GRN sheet recorded rejections the ERP does not hold',
    cause: 'The Accepted / Rejected columns were mapped but ignored by earlier imports.', decides: 'Owner.',
    sheetOnly: { reason: 'Needs a read of the GRN tab; not authorised for this report.' },
  },
  {
    code: 'SHEET_GRN_ROWS_COMPLETE', area: 'grns', severity: 'HIGH', unit: 'GRN rows',
    label: 'Whether every store-sheet GRN row is in the ERP',
    cause: 'Only the sync compares the GRN tab with the ERP (its conflicts appear under "Open Google sync errors").', decides: 'Purchase / store.',
    sheetOnly: { reason: 'Needs a read of the GRN tab; the sync\'s own conflicts are the only evidence the ERP holds.' },
  },
  {
    code: 'SHEET_DATE_TYPOS', area: 'requisitions', ref: 'N11/R7', severity: 'LOW', unit: 'documents',
    label: 'Whether the early or future document dates are typos',
    cause: 'Possible day/month swaps.', decides: 'Owner.',
    sheetOnly: { reason: 'Needs the paper or sheet record of each document.' },
  },
  {
    code: 'SHEET_ITEM_UNITS', area: 'items', ref: 'I2', severity: 'MEDIUM', unit: 'items',
    label: 'The correct unit of items whose unit is a date or number',
    cause: 'The Item Master Unit cell holds a date or number.', decides: 'Purchase / store.',
    sheetOnly: { reason: 'Only the Item Master sheet (the master) can be corrected; the ERP follows it.' },
  },
  {
    code: 'SHEET_STOCK_TRUTH', area: 'stock', ref: 'I9', severity: 'HIGH', unit: 'items',
    label: 'Which stock figure is true where item stock and ledger differ',
    cause: 'Live stock was overwritten without a ledger row before 2026-10-16.', decides: 'Owner.',
    sheetOnly: { reason: 'Needs the category stock sheets and a physical count; the exact overwrite moment is not verified.' },
  },
  {
    code: 'SHEET_DUPLICATE_LINES_GENUINE', area: 'pos', ref: 'P6/G9', severity: 'LOW', unit: 'lines',
    label: 'Whether repeated PO / GRN lines are genuine (separate specifications or deliveries)',
    cause: 'The sheet lists an item more than once.', decides: 'Owner.',
    sheetOnly: { reason: 'Needs the sheet rows and the business\'s judgement.' },
  },
  {
    code: 'SHEET_SUPPLIER_NAMES', area: 'pos', severity: 'MEDIUM', unit: 'documents',
    label: 'Supplier names on the PO / GRN sheets against the ERP\'s suppliers',
    cause: 'Sync-made supplier records hold names the master does not know.', decides: 'Purchase Head.',
    sheetOnly: { reason: 'Compared by the Supplier Exceptions scan, which reads the sheets read-only when Google is configured.' },
  },
];

/* ── Runner ───────────────────────────────────────────────────────────────── */

export function findIntegrityCheck(code: string): IntegrityCheck | undefined {
  const c = code.trim().toUpperCase();
  return INTEGRITY_CHECKS.find((k) => k.code === c);
}

export interface RunOptions {
  /** Restrict to one area. */
  area?: IntegrityArea;
  /** Restrict to these codes. */
  codes?: string[];
  /** The checks to run (tests inject a failing one); defaults to INTEGRITY_CHECKS. */
  checks?: readonly IntegrityCheck[];
  /**
   * Run each check under a SAVEPOINT. Required when `db` is a transaction: a failing
   * statement aborts the transaction, so without it one broken check would fail the rest.
   */
  savepoints?: boolean;
  sampleLimit?: number;
}

const firstLine = (err: unknown) => (err instanceof Error ? err.message : String(err)).split('\n')[0]!.slice(0, 300);

function baseResult(check: IntegrityCheck): Omit<IntegrityCheckResult, 'verified' | 'status' | 'count' | 'samples' | 'note' | 'durationMs'> {
  return {
    code: check.code, area: check.area, label: check.label, severity: check.severity, unit: check.unit,
    cause: check.cause, decides: check.decides, ref: check.ref ?? null, invariant: Boolean(check.invariant),
  };
}

interface Row { doc_no: string | null; detail: string | null; entity: string | null; entity_id: string | number | null; total?: string | number }

const toSample = (r: Row): IntegritySample => ({
  docNo: r.doc_no ?? '',
  detail: r.detail ?? '',
  entity: r.entity ?? null,
  entityId: r.entity_id == null ? null : Number(r.entity_id),
});

const ORDER = 'ORDER BY r.rank DESC NULLS LAST, r.doc_no, r.entity_id';

/** Runs one check. Never throws: a failure is reported as status ERROR. */
export async function runIntegrityCheck(
  db: Queryable, check: IntegrityCheck, opts: { savepoints?: boolean; sampleLimit?: number } = {},
): Promise<IntegrityCheckResult> {
  const base = baseResult(check);
  if (check.sheetOnly || !check.sql) {
    return {
      ...base, verified: false, status: 'NOT_VERIFIED', count: null, samples: [],
      note: check.sheetOnly?.reason ?? 'This check has no database query.', durationMs: 0,
    };
  }
  const started = Date.now();
  const limit = opts.sampleLimit ?? 5;
  if (opts.savepoints) await db.query('SAVEPOINT integrity_check');
  try {
    const res = await db.query<Row>(
      `SELECT r.doc_no, r.detail, r.entity, r.entity_id, count(*) OVER () AS total
         FROM (${check.sql}) r ${ORDER} LIMIT ${limit}`,
    );
    let count = res.rows.length > 0 ? Number(res.rows[0]!.total) : 0;
    if (limit === 0) {
      const c = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${check.sql}) r`);
      count = Number(c.rows[0]?.n ?? 0);
    }
    if (opts.savepoints) await db.query('RELEASE SAVEPOINT integrity_check');
    return {
      ...base, verified: true, status: count === 0 ? 'OK' : 'FINDINGS', count,
      samples: res.rows.map(toSample), note: null, durationMs: Date.now() - started,
    };
  } catch (err) {
    if (opts.savepoints) {
      await db.query('ROLLBACK TO SAVEPOINT integrity_check').catch(() => undefined);
      await db.query('RELEASE SAVEPOINT integrity_check').catch(() => undefined);
    }
    return {
      ...base, verified: false, status: 'ERROR', count: null, samples: [],
      note: `This check could not run: ${firstLine(err)}`, durationMs: Date.now() - started,
    };
  }
}

/** Runs every (selected) check and assembles the report. Never throws for a single check. */
export async function runIntegrityChecks(db: Queryable, opts: RunOptions = {}): Promise<IntegrityReport> {
  const all = opts.checks ?? INTEGRITY_CHECKS;
  const codes = opts.codes?.map((c) => c.toUpperCase());
  const selected = all.filter((c) => (!opts.area || c.area === opts.area) && (!codes || codes.includes(c.code)));

  const results: IntegrityCheckResult[] = [];
  for (const check of selected) {
    // Sequential on purpose: PGlite runs one statement at a time, and a pg server
    // should not get dozens of heavy scans at once from a report.
    results.push(await runIntegrityCheck(db, check, { savepoints: opts.savepoints, sampleLimit: opts.sampleLimit }));
  }

  let schemaVersion: string | null = null;
  if (opts.savepoints) await db.query('SAVEPOINT integrity_schema');
  try {
    const v = await db.query<{ version: string }>('SELECT max(version) AS version FROM schema_migrations');
    schemaVersion = v.rows[0]?.version ?? null;
    if (opts.savepoints) await db.query('RELEASE SAVEPOINT integrity_schema');
  } catch {
    if (opts.savepoints) await db.query('ROLLBACK TO SAVEPOINT integrity_schema').catch(() => undefined);
  }

  const verified = results.filter((r) => r.verified);
  return {
    generatedAt: new Date().toISOString(),
    schemaVersion,
    summary: {
      checks: results.length,
      verified: verified.length,
      withFindings: results.filter((r) => r.status === 'FINDINGS').length,
      clean: results.filter((r) => r.status === 'OK').length,
      notVerified: results.filter((r) => r.status === 'NOT_VERIFIED').length,
      failed: results.filter((r) => r.status === 'ERROR').length,
      invariantFailures: results.filter((r) => r.invariant && r.status !== 'OK').length,
    },
    checks: results,
    notVerified: results.filter((r) => !r.verified).map((r) => ({ code: r.code, label: r.label, reason: r.note ?? '' })),
  };
}

export interface IntegrityRowsPage {
  code: string;
  label: string;
  rows: IntegritySample[];
  total: number;
  page: number;
  pageSize: number;
}

/** One page of a check's violations (the same SELECT and order as its count and samples). */
export async function integrityCheckRows(
  db: Queryable, check: IntegrityCheck, page: number, pageSize: number,
): Promise<IntegrityRowsPage> {
  if (!check.sql) throw new Error(`${check.code} is not a database check.`);
  const offset = (page - 1) * pageSize;
  const res = await db.query<Row>(
    `SELECT r.doc_no, r.detail, r.entity, r.entity_id, count(*) OVER () AS total
       FROM (${check.sql}) r ${ORDER} LIMIT $1 OFFSET $2`,
    [pageSize, offset],
  );
  let total = res.rows.length > 0 ? Number(res.rows[0]!.total) : 0;
  if (res.rows.length === 0 && offset > 0) {
    const c = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${check.sql}) r`);
    total = Number(c.rows[0]?.n ?? 0);
  }
  return { code: check.code, label: check.label, rows: res.rows.map(toSample), total, page, pageSize };
}

/** Every violation of a check (for the CSV download), at most `cap` + 1 rows. */
export async function integrityCheckAllRows(db: Queryable, check: IntegrityCheck, cap: number): Promise<IntegritySample[]> {
  if (!check.sql) throw new Error(`${check.code} is not a database check.`);
  const res = await db.query<Row>(
    `SELECT r.doc_no, r.detail, r.entity, r.entity_id FROM (${check.sql}) r ${ORDER} LIMIT $1`, [cap + 1],
  );
  return res.rows.map(toSample);
}
