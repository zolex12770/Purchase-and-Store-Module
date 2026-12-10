/**
 * Premium Corporate A4 Purchase Order Print & PDF Layout (F-C-04-03).
 *
 * Single rendering source for:
 *   1. Official Print Format embedded preview & Print Preview modal
 *   2. Direct browser print (`window.print()`)
 *   3. Server Chromium PDF download (`printHtmlToPdf` with `preferCSSPageSize: true`)
 *
 * Layout guarantees (owner directive 8-Dec-2026):
 *   - Every page carries the page header: the title bar (P.O. No., PURCHASE ORDER, Doc No., Page x of y)
 *     and the company block. Page 1 adds the supplier and order boxes; every later page a strip with the
 *     P.O. No., the PO date and the supplier. Every page with item rows repeats the table's header row.
 *   - The item code is not printed (the description, specification, HSN, quantity, unit, rates and
 *     amounts are; the screens, the Excel copy and the database keep the code).
 *   - The footer (item totals, GST breakup, amounts, grand total, amount in words, exchange rate, terms,
 *     note, signatures) stays at the BOTTOM of the LAST page, the blank space between the last rows and
 *     the footer. When it does not fit below the last rows, the last row moves to a new page and the
 *     footer goes under it there (a PO whose only row is on page 1 moves the footer alone, under the
 *     header of the new page). No page holds only a header, and no page is left empty.
 *   - Terms longer than a page flow over pages, whole terms at a time, right after the totals; the
 *     signatures end at the bottom of the last page with the last terms above them.
 *   - Rows and footer blocks are never split. The page breaks are planned here from the width of the
 *     text in the print font (text-metrics.ts) with a safety margin, so the preview, the browser print
 *     and the PDF break at the same places and nothing overflows a page.
 *   - A PO with an exchange-rate snapshot (migration 150) prints in its own currency: loaders.ts
 *     converts the figures; here the headings carry the currency code, figures use thousands grouping,
 *     and the exchange rate is printed under the amount in words.
 *   - No audit/debug output (`REPRINT`, printed timestamps, first-printed timestamps, or printed-by
 *     metadata) on either Print or Download output.
 */
import { escapeHtml as esc, PRINT_DOCUMENT_CSP_META } from '../../core/html.js';
import { formatIndian } from '../../domain/money.js';
import type { DocModel, Field, PoPrintMeta } from './model.js';
import {
  exchangeRateText, formatForeignRate, formatInternational, formatPrintMoney, poPrintCurrency, type PoPrintCurrency,
} from './po-currency.js';
import { textWidth, wrappedLineCount, type FontWeight } from './text-metrics.js';

const IST = 'Asia/Kolkata';

const PO_FRAME = '#1e3a5f';
const PO_INNER_BORDER = '#cbd5e1';
const PO_SUB_BORDER = '#64748b';
const PO_NAVY = '#163663';
const PO_NAVY_DARK = '#0f294a';
const PO_TINT_BG = '#eff6ff';
const PO_SOFT_BG = '#f8fafc';
const PO_ACCENT = '#b91c1c';
const MAX_ITEMS_PER_PAGE = 5;
const DEFAULT_PO_NOTE = 'Please Send Order Acceptance Immediately.\nSupply the Material with challan and Invoice in duplicate with separate cenvat copy.';
const DEAR_LINE_1 = 'Dear Sir,';
const DEAR_LINE_2 = 'We are pleased to place our order for the following items according to the';

type ItemRow = DocModel['lines']['rows'][number];

const blank = (v: unknown): boolean => v == null || (typeof v === 'string' && v.trim() === '');
const show = (v: string | null | undefined): string => (blank(v) ? '—' : esc(v));

function istDate(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

const toDate = (v: unknown): Date | null => {
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
};

function fmtSlashDate(v: unknown): string {
  if (blank(v)) return '—';
  const ymd = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.trim()) ? v.trim() : null;
  const d = ymd ? null : toDate(v);
  const day = ymd ?? (d ? istDate(d) : null);
  if (!day) return String(v);
  const [y, m, dd] = day.split('-');
  return `${dd}/${m}/${y}`;
}

/** An INR rate as stored, with 2 to 5 decimals: 30.0000 stays "30.0000", 1250.5 prints "1,250.50". */
function fmtInrRate(v: unknown, minDecimals = 2, maxDecimals = 5): string {
  if (blank(v) || Number.isNaN(Number(v))) return '—';
  const sVal = String(v).trim();
  const dot = sVal.indexOf('.');
  const decLen = dot >= 0 ? Math.min(maxDecimals, Math.max(minDecimals, sVal.length - dot - 1)) : minDecimals;
  return formatIndian(sVal, decLen);
}

/** A quantity with 2 decimals at least (more when stored): Indian grouping, thousands grouping in a foreign-currency print. */
function fmtPrintQty(v: unknown, cur: PoPrintCurrency): string {
  const raw = blank(v) || Number.isNaN(Number(v)) ? '0' : String(v).trim();
  const out = cur.rate ? formatInternational(raw, Math.max(2, raw.split('.')[1]?.length ?? 0)) : formatIndian(raw, 2);
  return out.replace(/(\.\d{2}\d*?)0+$/, '$1');
}

function cssString(s: string): string {
  return `"${s.replace(/[\\"<>\r\n]/g, (c) => (c === '\r' || c === '\n' ? ' ' : `\\${c.charCodeAt(0).toString(16)} `))}"`;
}

function hasLogo(d: DocModel): boolean {
  return Boolean(d.company.logoDataUri && /^data:image\//i.test(d.company.logoDataUri));
}

function logoHtml(d: DocModel): string {
  return hasLogo(d) ? `<img class="logo" src="${esc(d.company.logoDataUri)}" alt="${esc(d.company.brand || d.company.name)}" />` : '';
}

function fieldsHtml(fields: Field[]): string {
  return fields.map(([k, v]) => `<div class="kv"><span class="k">${esc(k)}</span><span class="v">${show(v)}</span></div>`).join('');
}

/** The PO's terms grouped under their Terms Type in print order, then delivery address and foreign currency. */
export function poTermsGroups(
  m: Pick<PoPrintMeta, 'terms' | 'paymentTerms' | 'deliveryAddress' | 'currencyCode'>,
): { label: string; texts: string[] }[] {
  const sorted = m.terms.length > 0
    ? m.terms.map((t, i) => ({ t, i })).sort((a, b) => (a.t.typeOrder ?? 0) - (b.t.typeOrder ?? 0) || a.i - b.i).map((x) => x.t)
    : [];
  const list = [...sorted];
  if (m.paymentTerms && !list.some((t) => /payment/i.test(t.typeName))) {
    list.unshift({ typeName: 'Payment Terms', code: '', text: m.paymentTerms });
  }
  const groups: { label: string; texts: string[] }[] = [];
  for (const t of list) {
    const last = groups[groups.length - 1];
    if (last && last.label === t.typeName) last.texts.push(t.text);
    else groups.push({ label: t.typeName, texts: [t.text] });
  }
  if (m.deliveryAddress) groups.push({ label: 'Delivery Address', texts: [m.deliveryAddress] });
  if (m.currencyCode && m.currencyCode !== 'INR') groups.push({ label: 'Currency', texts: [m.currencyCode] });
  return groups;
}

export interface FlatTermRow {
  label: string;
  showLabel: boolean;
  seq: string;
  text: string;
  groupStart: boolean;
}

function flattenTerms(groups: { label: string; texts: string[] }[]): FlatTermRow[] {
  const out: FlatTermRow[] = [];
  groups.forEach((g, gi) => {
    g.texts.forEach((text, i) => {
      out.push({
        label: g.label,
        showLabel: i === 0,
        seq: g.texts.length > 1 ? `${i + 1}.` : '',
        text,
        groupStart: gi > 0 && i === 0,
      });
    });
  });
  return out;
}

/** Filters any accidental Indent reference line out of item material sub-details. */
export function cleanPoItemDetail(raw: unknown): string | null {
  if (blank(raw)) return null;
  const kept = String(raw)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^Indent\s*:/i.test(line));
  return kept.length > 0 ? kept.join('\n') : null;
}

/** The currency the PO's figures are printed in (loaders.ts has already converted them). */
function printCurrencyOf(m: PoPrintMeta): PoPrintCurrency {
  return poPrintCurrency(m.currencyCode, m.exchangeRate);
}

/** The line printed under the amount in words when the PO is in a foreign currency; null for an INR PO. */
function currencyNote(m: PoPrintMeta, cur: PoPrintCurrency): { label: string; text: string } | null {
  const rate = exchangeRateText(cur);
  if (rate) {
    const at = blank(m.exchangeRateAt) ? null : fmtSlashDate(m.exchangeRateAt);
    return {
      label: 'Exchange Rate :',
      text: `${rate}, fixed ${at ? `on ${at} ` : ''}for this order. All amounts are in ${cur.code}.`,
    };
  }
  const code = (m.currencyCode ?? '').trim().toUpperCase();
  if (code && code !== 'INR') {
    return { label: 'Currency :', text: `${code}. No exchange rate is recorded for this order, so its amounts are printed in INR as stored.` };
  }
  return null;
}

/* ── Geometry, fonts and the size of every block ──────────────────────────────
   The CSS below is written from these numbers, and the page plan measures with them. */

const MM = 96 / 25.4;
const FRAME_BORDER = 1.5;
/** The frame's inner width: A4 less the 7mm side margins, less the frame border. */
const FRAME_W = 196 * MM - 2 * FRAME_BORDER;
const SCREEN_FOOT_PX = 3 + 7.8 * 1.35;
/**
 * The frame's inner height on screen, the smaller of the two (297mm less 7mm + 10mm padding, the page
 * line under the frame and the frame border, about 1041.7px; print gives 277.5mm less the border, 1045.8px).
 */
const FRAME_H = (297 - 17) * MM - SCREEN_FOOT_PX - 2 * FRAME_BORDER;
/** Kept free on every page against rounding and small font differences between machines. */
const PAGE_SAFETY_PX = 14;
const PAGE_BUDGET_PX = FRAME_H - PAGE_SAFETY_PX;
/** The share of a box's width the text plan lets a line use (another font may be a little wider). */
const FIT = 0.96;

const LH = 1.35;

/** Item table columns: Sr. No., Description of Materials, Qty, Unit, Rate, Disc. %, Net Rate, Amount (percent). */
const COLS = [5, 42, 8, 6, 10, 6, 10, 13] as const;
const CELL_PAD_X = 5;
const CELL_PAD_Y = 4;
const CELL_PAD_BOT = 7;
const ROW_FONT = 8.6;
const SUB_FONT = 7.8;
const SUB_LH = 1.3;
const SUB_GAP = 2.5;
const TH_FONT = 8.5;
const TH_SUB_FONT = 7.4;

const TOP_PAD_Y = 5.5;
const TOP_BORDER = 1.5;
const TITLE_FONT = 14.5;
const TOP_FONT = 8.6;
const PAGENO_FONT = 7.8;
const PAGENO_LH = 1.3;

const BRAND_PAD_Y = 5;
const BRAND_PAD_X = 11;
const BRAND_GAP = 12;
const LOGO_H = 44;
const LOGO_MAX_W = 230;
const CNAME_FONT = 13.5;
const CNAME_LH = 1.2;
const CMETA_FONT = 8.1;
const CMETA_LH = 1.32;
const CMETA_GAP = 1.2;

const KV_FONT = 8.4;
const KV_LH = 1.32;
const KV_PAD_Y = 1.1;
const PARTY_PAD_Y = 4.5;
const PARTY_PAD_X = 9;

const SECTION_BORDER = 1.2;
const FOOTER_BORDER = 1.5;
const FILLER_MIN_PX = 18;
const CONT_FONT = 8.2;
const CONT_PAD_Y = 0;

const WORDS_FONT = 8.6;
const NOTE_FONT = 8.4;
const NOTE_LH = 1.35;
const TERMS_FONT = 8.2;
const TERMS_LH = 1.32;
const TERMS_LABEL_W = 192;
const TERMS_SEP_W = 9;
const TERMS_SEQ_W = 18;
const TERMS_CELL_PAD_X = 3;
const EMPTY_TERMS_BOX_PX = 48;

/** Width of an item-table column's text: its share of the frame less the cell padding and border. */
const colText = (i: number): number => (COLS[i]! / 100) * FRAME_W - 2 * CELL_PAD_X - 1;

const lines = (text: string | null | undefined, width: number, font: number, weight: FontWeight, opts: Parameters<typeof wrappedLineCount>[4] = {}): number =>
  wrappedLineCount(text, width * FIT, font, weight, opts);

/** The logo's printed width: 48px high at its own proportions (a PNG's size is read from its header), 240px at most. */
function logoWidthPx(d: DocModel): number {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/]{32})/i.exec(d.company.logoDataUri ?? '');
  if (m) {
    const head = Buffer.from(m[1]!, 'base64');
    if (head.length >= 24 && head.toString('latin1', 12, 16) === 'IHDR') {
      const w = head.readUInt32BE(16);
      const h = head.readUInt32BE(20);
      if (w > 0 && h > 0) return Math.min(LOGO_MAX_W, (LOGO_H * w) / h);
    }
  }
  return LOGO_MAX_W;
}

function topBarPx(d: DocModel): number {
  const right = d.company.poDocNo ? TOP_FONT * LH : 0;
  return 2 * TOP_PAD_Y + TOP_BORDER + Math.max(TITLE_FONT * LH, TOP_FONT * LH, right);
}

function contactLine(c: DocModel['company']): string {
  return [c.phone ? `Phone - ${c.phone}` : '', c.fax ? `Fax - ${c.fax}` : ''].filter(Boolean).join('   ');
}

function webLine(c: DocModel['company']): string {
  return [c.email ? `Email - ${c.email}` : '', c.website ? `WebSite - ${c.website}` : ''].filter(Boolean).join('   ');
}

function brandPx(d: DocModel): number {
  const c = d.company;
  const textW = FRAME_W - 2 * BRAND_PAD_X - (hasLogo(d) ? logoWidthPx(d) + BRAND_GAP : 0);
  const meta = [c.address, contactLine(c), webLine(c)]
    .filter((t) => !blank(t))
    .reduce((sum, t) => sum + CMETA_GAP + lines(t, textW, CMETA_FONT, 400) * CMETA_FONT * CMETA_LH, 0);
  const text = Math.max(1, lines(c.name, textW, CNAME_FONT, 800, { upper: true })) * CNAME_FONT * CNAME_LH + meta;
  return 2 * BRAND_PAD_Y + SECTION_BORDER + Math.max(hasLogo(d) ? LOGO_H : 0, text);
}

function partyPx(d: DocModel): number {
  const m = d.poMeta!;
  const cellW = FRAME_W / 2 - 2 * PARTY_PAD_X - 1;
  const kvRow = (n: number) => 2 * KV_PAD_Y + Math.max(1, n) * KV_FONT * KV_LH;
  const leftV = cellW - 76 - 9 - 4;
  const left = KV_FONT * KV_LH + 2
    + Math.max(1, lines(m.supplierName ?? '—', cellW, 9.6, 800, { upper: true })) * 9.6 * LH + 3
    + kvRow(lines(m.supplierAddress ?? '—', leftV, KV_FONT, 600))
    + kvRow(lines(m.supplierGst ?? '—', leftV, KV_FONT, 800))
    + kvRow(lines(`${m.supplierStateCode ?? '—'}   State Name : ${m.supplierStateName ?? '—'}`, leftV, KV_FONT, 700));
  const rightV = cellW - 92 - 9 - 4;
  const dateCol = 104;
  const right =
    kvRow(lines(d.docNo, rightV - dateCol, KV_FONT, 800))
    + kvRow(lines(m.quotationNo ?? '', rightV - dateCol, KV_FONT, 600))
    + kvRow(1)
    + kvRow(lines(m.supplierCode ?? '', rightV, KV_FONT, 600))
    + kvRow(lines(m.supplierContact ?? '', rightV, KV_FONT, 600))
    + kvRow(1)
    + kvRow(lines(m.supplierMobile ?? '', rightV, KV_FONT, 600))
    + kvRow(lines(m.supplierEmail ?? '', rightV, KV_FONT, 600))
    + (m.indentNos ? kvRow(lines(m.indentNos, rightV, KV_FONT, 600)) : 0);
  return 2 * PARTY_PAD_Y + SECTION_BORDER + Math.max(left, right);
}

function dearPx(): number {
  const l1 = lines(DEAR_LINE_1, FRAME_W - 18, KV_FONT, 400);
  const l2 = lines(DEAR_LINE_2, FRAME_W - 18, KV_FONT, 400);
  return 2 * 4 + SECTION_BORDER + (l1 + l2) * KV_FONT * KV_LH;
}

function theadPx(): number {
  return 2 * CELL_PAD_Y + TH_FONT * LH + 0.5 + TH_SUB_FONT * LH + SECTION_BORDER;
}

function itemRowPx(r: ItemRow): number {
  const descW = colText(1);
  const descLines = Math.max(1, lines(String(r.description ?? '—'), descW, ROW_FONT, 600));
  const detail = cleanPoItemDetail(r.detail);
  const sub = detail ? SUB_GAP + lines(detail, descW, SUB_FONT, 400, { preLine: true }) * SUB_FONT * SUB_LH : 0;
  const unitLines = Math.max(1, lines(blank(r.uom) ? '—' : String(r.uom), colText(3), ROW_FONT, 400));
  return CELL_PAD_Y + CELL_PAD_BOT + Math.max(descLines * ROW_FONT * LH + sub, unitLines * ROW_FONT * LH);
}

const EMPTY_PX = 24 + 9 * LH;
const CONT_PX = 0;

function amountInWordsText(d: DocModel, cur: PoPrintCurrency): string {
  const words = d.summary?.words;
  if (!words) return '—';
  return cur.rate ? words : `INR ${words.replace(/^Rupees\s+/, '')}`;
}

function hasExtraChargesOrDiscount(d: DocModel): boolean {
  if (!d.summary) return false;
  return d.summary.fields.some(([k]) => !['Subtotal', 'CGST', 'SGST', 'IGST', 'GST'].includes(k));
}

function summaryAmountFields(d: DocModel): Field[] {
  if (!d.summary) return [];
  if (hasExtraChargesOrDiscount(d)) return d.summary.fields;
  return d.summary.fields.filter(([k]) => k !== 'Subtotal');
}

function shouldShowGstBreakup(m: PoPrintMeta, cur: PoPrintCurrency): boolean {
  const rows = m.gstBreakup ?? [];
  return rows.length > 1 || (rows.length > 0 && Boolean(cur.rate));
}

/** Totals strip, GST breakup / amounts band, statutory block, amount in words and currency line. */
function summaryPx(d: DocModel, cur: PoPrintCurrency): number {
  const m = d.poMeta!;
  let h = d.lines.rows.length > 0 ? 2 * 4 + 9 * LH + SECTION_BORDER : 0;
  if (d.summary) {
    const gstRows = shouldShowGstBreakup(m, cur) ? (m.gstBreakup?.length ?? 0) : 0;
    const left = gstRows > 0 ? 10 + 8 * LH + 2.5 + (gstRows + 2) * (4 + 8.2 * LH + 1) + 1 : 0;
    const fields = summaryAmountFields(d);
    const right = (fields.length > 0 ? 7 + fields.length * (3 + ROW_FONT * LH) : 0)
      + FOOTER_BORDER + 8 + 10.2 * LH;
    h += Math.max(left, right);
    const stat = [d.company.gstNo, d.company.arnNo, d.company.tanNo].filter((v) => v && v.trim()).length;
    if (stat > 0) h += SECTION_BORDER + 8 + stat * (2 + 8.5 * LH);
    const label = textWidth('Amount in Words :   ', WORDS_FONT, 700);
    h += SECTION_BORDER + 9 + Math.max(1, lines(amountInWordsText(d, cur), FRAME_W - 18, WORDS_FONT, 400, { firstLineIndent: label })) * WORDS_FONT * LH;
  }
  const note = currencyNote(m, cur);
  if (note) {
    const label = textWidth(`${note.label}  `, WORDS_FONT, 700);
    h += SECTION_BORDER + 9 + Math.max(1, lines(note.text, FRAME_W - 18, WORDS_FONT, 400, { firstLineIndent: label })) * WORDS_FONT * LH;
  }
  return h;
}

const TERMS_BLOCK_PX = SECTION_BORDER + 5 + 6 + (9 * LH + 2 + 1 + 3);

function termRowPx(r: FlatTermRow): number {
  const valueW = FRAME_W - 18 - TERMS_LABEL_W - TERMS_SEP_W - TERMS_SEQ_W - 2 * TERMS_CELL_PAD_X;
  const v = lines(r.text, valueW, TERMS_FONT, 400);
  const k = r.showLabel ? lines(r.label, TERMS_LABEL_W - 2 * TERMS_CELL_PAD_X, TERMS_FONT, 700) : 0;
  return 3 + (r.groupStart ? 2 : 0) + Math.max(1, v, k) * TERMS_FONT * TERMS_LH;
}

function effectivePoNote(m: PoPrintMeta): string {
  return (m.remarks ?? '').trim() || DEFAULT_PO_NOTE;
}

function notePx(m: PoPrintMeta): number {
  const txt = effectivePoNote(m);
  const label = textWidth('Note :  ', NOTE_FONT, 700);
  return SECTION_BORDER + 9 + Math.max(1, lines(txt, FRAME_W - 18, NOTE_FONT, 400, { preLine: true, firstLineIndent: label })) * NOTE_FONT * NOTE_LH;
}

function signaturesPx(d: DocModel): number {
  const forLines = Math.max(1, lines(`For , ${d.company.name}`, FRAME_W / 2 - 20, 8.6, 700, { upper: true }));
  return SECTION_BORDER + 13 + forLines * 8.6 * LH + 28 + ROW_FONT * LH;
}

/** The estimated height (px) of every block of the printed PO, as the page plan uses them. */
export interface PoLayoutMetrics {
  pageBudget: number;
  page1Header: number;
  contHeader: number;
  thead: number;
  rows: number[];
  summary: number;
  termsBlock: number;
  termRows: number[];
  note: number;
  signatures: number;
}

export function measurePurchaseOrder(d: DocModel): PoLayoutMetrics {
  const m = d.poMeta!;
  const cur = printCurrencyOf(m);
  const top = topBarPx(d);
  const brand = brandPx(d);
  const party = partyPx(d);
  return {
    pageBudget: PAGE_BUDGET_PX,
    page1Header: top + brand + party + dearPx(),
    contHeader: top + brand + party,
    thead: theadPx(),
    rows: d.lines.rows.map(itemRowPx),
    summary: summaryPx(d, cur),
    termsBlock: TERMS_BLOCK_PX,
    termRows: flattenTerms(poTermsGroups(m)).map(termRowPx),
    note: notePx(m),
    signatures: signaturesPx(d),
  };
}

/* ── Page plan ───────────────────────────────────────────────────────────── */

export interface PoPagePlan {
  pageNumber: number;
  isFirst: boolean;
  /** The last page: its footer is anchored to the bottom of the page. */
  isLast: boolean;
  /** Item rows on this page; the table's header row is printed above them. */
  items: DocModel['lines']['rows'];
  /** The "Item Total Quantity / Value" strip (with the totals block, when the PO has lines). */
  includeTotalsBar: boolean;
  /** The totals block: GST breakup, amounts, grand total, amount in words, exchange rate. */
  includeBandAndWords: boolean;
  termsSlice: FlatTermRow[];
  /** The terms on this page continue those of the page before. */
  isTermsContinuation: boolean;
  includeNote: boolean;
  includeSignatures: boolean;
  /** Every page but the last ends with "Continued on next page". */
  showContinuedHint: boolean;
}

interface DraftPage {
  first: boolean;
  items: number[];
  summary: boolean;
  terms: number[];
  note: boolean;
  sigs: boolean;
}

export function paginatePurchaseOrder(d: DocModel): PoPagePlan[] {
  const m = d.poMeta!;
  const rows = d.lines.rows;
  const terms = flattenTerms(poTermsGroups(m));
  const x = measurePurchaseOrder(d);
  const hasNote = true;
  const pages: DraftPage[] = [];
  const newPage = (): DraftPage => {
    const p: DraftPage = { first: pages.length === 0, items: [], summary: false, terms: [], note: false, sigs: false };
    pages.push(p);
    return p;
  };

  const bodyPx = (p: DraftPage, last = false): number => {
    if (p.items.length > 0) return x.thead + p.items.reduce((s, i) => s + x.rows[i]!, 0) + FILLER_MIN_PX;
    if (last && rows.length > 0) return x.thead + FILLER_MIN_PX;
    return p.first && rows.length === 0 ? EMPTY_PX : 0;
  };
  const footerPx = (p: DraftPage, last: boolean): number => {
    if (!p.summary && p.terms.length === 0 && !p.note && !p.sigs) return 0;
    const flow = !last && bodyPx(p, false) === 0;
    const termsH = p.terms.length > 0
      ? x.termsBlock + p.terms.reduce((s, j) => s + x.termRows[j]!, 0)
      : (p.summary ? EMPTY_TERMS_BOX_PX : 0);
    return FOOTER_BORDER + (flow ? SECTION_BORDER : 0)
      + (p.summary ? x.summary : 0)
      + termsH
      + (p.note ? x.note : 0)
      + (p.sigs ? x.signatures : 0);
  };
  const fits = (p: DraftPage, last: boolean): boolean =>
    bodyPx(p, last) + footerPx(p, last) + (last ? 0 : CONT_PX) <= x.pageBudget - (p.first ? x.page1Header : x.contHeader);
  const allTerms = terms.map((_, j) => j);
  const setFooter = (p: DraftPage, on: boolean) => {
    p.summary = on;
    p.terms = on ? [...allTerms] : [];
    p.note = on && hasNote;
    p.sigs = on;
  };

  // 1. The item rows, page by page: up to 5 items per page wherever they fit
  //    (never push the 5th item to the next page unnecessarily when it fits).
  let page = newPage();
  rows.forEach((_, i) => {
    page.items.push(i);
    const overMaxCount = page.items.length > MAX_ITEMS_PER_PAGE;
    const overHeight = page.items.length > 1 && !fits(page, false);
    if (overMaxCount || overHeight) {
      page.items.pop();
      page = newPage();
      page.items.push(i);
    }
  });
  const lastItems = page;

  // 2. The whole footer together at the bottom of the last page: under the last rows ...
  setFooter(lastItems, true);
  if (fits(lastItems, true)) return finishPlan(pages, rows, terms);
  setFooter(lastItems, false);
  // ... or on a final page with empty item-table vertical columns above the bottom footer.
  // Keep full 5-item pages intact rather than breaking a 5-item page into 4 + 1.
  {
    const next = newPage();
    setFooter(next, true);
    if (fits(next, true)) return finishPlan(pages, rows, terms);
    pages.pop();
  }

  // 3. A footer taller than a page: the totals and the terms follow the rows, whole terms at a time,
  //    and the last terms, the note and the signatures end at the bottom of the last page.
  page = lastItems;
  page.summary = true;
  if (!fits(page, false)) {
    page.summary = false;
    page = newPage();
    page.summary = true;
  }
  const keepsSomething = (p: DraftPage): boolean => p.items.length > 0 || p.summary || p.terms.length > 1;
  for (let j = 0; j < terms.length; j += 1) {
    const placed = page.terms.length;
    page.terms.push(...allTerms.slice(j));
    page.note = hasNote;
    page.sigs = true;
    if (fits(page, true)) return finishPlan(pages, rows, terms);
    page.terms.length = placed;
    page.note = false;
    page.sigs = false;
    page.terms.push(j);
    if (!fits(page, false) && (page.items.length > 0 || page.summary || page.terms.length > 1)) {
      page.terms.pop();
      page = newPage();
      page.terms.push(j);
    }
  }
  page.note = hasNote;
  page.sigs = true;
  if (fits(page, true)) return finishPlan(pages, rows, terms);
  page.note = false;
  page.sigs = false;
  // The note and the signatures go to a new last page with the last terms above them (up to two).
  const tail = newPage();
  tail.note = hasNote;
  tail.sigs = true;
  while (tail.terms.length < 2 && page.terms.length > 0 && keepsSomething(page)) {
    tail.terms.unshift(page.terms.pop()!);
    if (!fits(tail, true)) {
      page.terms.push(tail.terms.shift()!);
      break;
    }
  }
  return finishPlan(pages, rows, terms);
}

function finishPlan(pages: DraftPage[], rows: DocModel['lines']['rows'], terms: FlatTermRow[]): PoPagePlan[] {
  return pages.map((p, i) => {
    const isLast = i === pages.length - 1;
    return {
      pageNumber: i + 1,
      isFirst: p.first,
      isLast,
      items: p.items.map((k) => rows[k]!),
      includeTotalsBar: p.summary && rows.length > 0,
      includeBandAndWords: p.summary,
      termsSlice: p.terms.map((j) => terms[j]!),
      isTermsContinuation: p.terms.length > 0 && p.terms[0]! > 0,
      includeNote: p.note,
      includeSignatures: p.sigs,
      showContinuedHint: !isLast,
    };
  });
}

/* ── CSS ──────────────────────────────────────────────────────────────────── */

const PO_CSS = `
  * { box-sizing: border-box; }
  html, body { background: #fff; margin: 0; padding: 0; }
  body {
    font-family: 'Segoe UI', Arial, sans-serif;
    color: #0f172a;
    font-size: 9px;
    line-height: ${LH};
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  @media screen {
    html { background: #e2e8f0; }
    body { width: 210mm; margin: 14px auto; padding: 0; background: transparent; }
    .po-page {
      width: 210mm;
      height: 297mm;
      min-height: 297mm;
      padding: 7mm 7mm 10mm 7mm;
      margin-bottom: 14px;
      background: #fff;
      box-shadow: 0 3px 16px rgba(15, 23, 42, 0.16);
      display: flex;
      flex-direction: column;
    }
    .po-screen-foot {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 7.8px;
      line-height: 1.35;
      color: #475569;
      padding-top: 3px;
      flex: none;
    }
  }
  @media print {
    body { width: auto; margin: 0; padding: 0; background: #fff; }
    .po-page {
      width: 100%;
      height: 277.5mm;
      min-height: 277.5mm;
      padding: 0;
      margin: 0;
      box-shadow: none;
      display: flex;
      flex-direction: column;
      break-after: page;
      page-break-after: always;
    }
    .po-page:last-of-type { break-after: auto; page-break-after: auto; }
    .po-screen-foot { display: none; }
  }

  .po-frame-box {
    flex: 1;
    display: flex;
    flex-direction: column;
    border: ${FRAME_BORDER}px solid ${PO_FRAME};
    background: #fff;
    min-height: 0;
  }

  .po-top {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: ${TOP_PAD_Y}px 10px;
    background: linear-gradient(90deg, ${PO_NAVY_DARK} 0%, ${PO_NAVY} 55%, #1e40af 100%);
    color: #ffffff;
    border-bottom: ${TOP_BORDER}px solid ${PO_FRAME};
  }
  .po-top-l, .po-top-r { width: 175px; font-size: ${TOP_FONT}px; color: #e2e8f0; white-space: nowrap; }
  .po-top-r { text-align: right; font-weight: 700; color: #ffffff; letter-spacing: 0.25px; }
  .po-top h1 {
    flex: 1;
    margin: 0;
    text-align: center;
    font-size: ${TITLE_FONT}px;
    letter-spacing: 1.1px;
    font-weight: 800;
    color: #ffffff;
    text-transform: uppercase;
  }
  .po-flag {
    display: inline-block;
    background: #fef2f2;
    color: ${PO_ACCENT};
    padding: 1px 6px;
    border-radius: 3px;
    font-weight: 800;
    margin-left: 2px;
    border: 1px solid #fecaca;
  }

  .po-brand {
    flex: none;
    display: flex;
    gap: ${BRAND_GAP}px;
    align-items: center;
    padding: ${BRAND_PAD_Y}px ${BRAND_PAD_X}px;
    border-bottom: ${SECTION_BORDER}px solid ${PO_FRAME};
    border-left: 4px solid ${PO_ACCENT};
    background: linear-gradient(180deg, #ffffff 0%, ${PO_SOFT_BG} 100%);
  }
  .logo { height: ${LOGO_H}px; width: auto; max-width: ${LOGO_MAX_W}px; object-fit: contain; display: block; flex: none; }
  .po-cname {
    font-size: ${CNAME_FONT}px;
    font-weight: 800;
    color: ${PO_NAVY_DARK};
    letter-spacing: 0.4px;
    text-transform: uppercase;
    line-height: ${CNAME_LH};
  }
  .po-cmeta { font-size: ${CMETA_FONT}px; color: #334155; margin-top: ${CMETA_GAP}px; line-height: ${CMETA_LH}; }

  table { border-collapse: collapse; }
  table thead { display: table-header-group; }
  table tr { break-inside: avoid; page-break-inside: avoid; }

  table.po-party {
    flex: none;
    width: 100%;
    border-bottom: ${SECTION_BORDER}px solid ${PO_FRAME};
    table-layout: fixed;
    background: #ffffff;
  }
  table.po-party > tbody > tr > td { vertical-align: top; padding: ${PARTY_PAD_Y}px ${PARTY_PAD_X}px; }
  table.po-party td.po-party-left {
    width: 50%;
    border-right: ${SECTION_BORDER}px solid ${PO_FRAME};
    line-height: 1.38;
    font-size: 8.5px;
    background: #ffffff;
  }
  table.po-party td.po-party-right { width: 50%; background: ${PO_SOFT_BG}; }
  .po-sup-lbl {
    font-size: 7.8px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    color: ${PO_NAVY};
    margin-bottom: 1px;
  }
  .po-sup-name {
    font-size: 9.6px;
    font-weight: 800;
    color: ${PO_NAVY_DARK};
    margin-bottom: 3px;
    text-transform: uppercase;
    line-height: ${LH};
    overflow-wrap: anywhere;
  }
  table.po-kv-table { width: 100%; font-size: ${KV_FONT}px; }
  table.po-kv-table td { padding: ${KV_PAD_Y}px 2px; vertical-align: top; line-height: ${KV_LH}; }
  tr.po-kv-hi td {
    background: ${PO_TINT_BG};
    color: ${PO_NAVY_DARK};
    font-weight: 700;
    border-bottom: 1px solid #bfdbfe;
  }
  tr.po-kv-hi td.po-kv-v, tr.po-kv-hi td.po-kv-d { font-weight: 800; color: #1e3a8a; }
  td.po-kv-k { color: #334155; font-weight: 600; white-space: nowrap; width: 92px; }
  td.po-kv-k-sm { color: #334155; font-weight: 600; white-space: nowrap; width: 76px; }
  td.po-kv-sep { width: 9px; text-align: center; color: #475569; font-weight: 700; }
  td.po-kv-v { font-weight: 600; color: #0f172a; overflow-wrap: anywhere; }
  td.po-kv-v b { font-weight: 800; }
  td.po-kv-d { text-align: left; white-space: nowrap; padding-left: 10px; font-weight: 600; color: #0f172a; }

  .po-dear {
    flex: none;
    padding: 3.5px 9px;
    border-bottom: ${SECTION_BORDER}px solid ${PO_FRAME};
    background: ${PO_TINT_BG};
    line-height: ${KV_LH};
    font-size: ${KV_FONT}px;
    color: ${PO_NAVY_DARK};
    font-weight: 500;
  }

  .po-items-stage {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }

  table.lines { width: 100%; margin: 0; table-layout: fixed; flex: none; }
  table.lines th {
    background: ${PO_NAVY};
    color: #ffffff;
    font-size: ${TH_FONT}px;
    font-weight: 700;
    padding: ${CELL_PAD_Y}px ${CELL_PAD_X}px;
    border-right: 1px solid rgba(255, 255, 255, 0.25);
    border-bottom: ${SECTION_BORDER}px solid ${PO_FRAME};
    text-align: center;
    vertical-align: middle;
    white-space: nowrap;
  }
  table.lines th .th-sub { display: block; font-size: ${TH_SUB_FONT}px; font-weight: 600; color: #cbd5e1; margin-top: 0.5px; }
  table.lines tbody tr:nth-child(even) td { background: ${PO_SOFT_BG}; }
  table.lines td {
    padding: ${CELL_PAD_Y}px ${CELL_PAD_X}px ${CELL_PAD_BOT}px;
    border-bottom: 1px solid #e2e8f0;
    border-right: 1px solid ${PO_INNER_BORDER};
    vertical-align: top;
    font-size: ${ROW_FONT}px;
    color: #0f172a;
  }
  table.lines th:last-child, table.lines td:last-child { border-right: none; }
  table.lines td.r { white-space: nowrap; font-variant-numeric: tabular-nums; font-weight: 600; }
  table.lines td.desc { overflow-wrap: anywhere; font-weight: 600; color: #0f172a; }
  table.lines td.uom { overflow-wrap: anywhere; font-weight: 600; color: #334155; }
  table.lines td.r { text-align: right; }
  table.lines td.c { text-align: center; }
  .sub { font-size: ${SUB_FONT}px; font-weight: 400; color: #475569; margin-top: ${SUB_GAP}px; line-height: ${SUB_LH}; white-space: pre-line; }
  .empty { padding: 12px 9px; color: #475569; font-style: italic; }

  /* Extends the 8 column borders cleanly through any open body space down to the footer or page bottom */
  .po-body-filler {
    flex: 1;
    display: flex;
    width: 100%;
    min-height: ${FILLER_MIN_PX}px;
    background: #fff;
  }
  .po-body-filler > div { border-right: 1px solid ${PO_INNER_BORDER}; height: 100%; }
  .po-body-filler > div:last-child { border-right: none; }
${COLS.map((w, i) => `  .po-col-${i + 1} { width: ${w}%; }`).join('\n')}

  .po-footer-block {
    flex: none;
    border-top: ${FOOTER_BORDER}px solid ${PO_FRAME};
    break-inside: avoid;
    page-break-inside: avoid;
    background: #fff;
  }
  /* The last page: the footer sits at the bottom, the blank space above it. */
  .po-footer-block--end { margin-top: auto; }
  /* A middle page holding only footer parts: they follow the header, closed by a rule. */
  .po-footer-block--flow { border-bottom: ${SECTION_BORDER}px solid ${PO_FRAME}; }

  table.po-totals-strip { width: 100%; table-layout: fixed; border-bottom: ${SECTION_BORDER}px solid ${PO_FRAME}; }
  table.po-totals-strip td {
    padding: 3.5px 5px;
    font-weight: 700;
    font-size: 9px;
    background: ${PO_TINT_BG};
    color: ${PO_NAVY_DARK};
    border-right: 1px solid ${PO_INNER_BORDER};
    white-space: nowrap;
  }
  table.po-totals-strip td:last-child { border-right: none; }
  table.po-totals-strip td.r { text-align: right; font-variant-numeric: tabular-nums; }

  table.po-band { width: 100%; break-inside: avoid; page-break-inside: avoid; }
  table.po-band > tbody > tr > td { vertical-align: top; padding: 0; }
  table.po-band td.po-band-l { padding: 4px 8px; background: #ffffff; }
  table.po-band td.po-band-r { width: 258px; border-left: ${SECTION_BORDER}px solid ${PO_FRAME}; background: ${PO_SOFT_BG}; }
  .po-gst-title { font-size: 8px; font-weight: 800; color: ${PO_NAVY}; text-transform: uppercase; letter-spacing: 0.45px; margin-bottom: 2.5px; }
  table.po-gst { width: 100%; font-size: 8.2px; }
  table.po-gst th { background: ${PO_TINT_BG}; color: ${PO_NAVY_DARK}; font-weight: 700; padding: 2px 5px; border: 1px solid ${PO_SUB_BORDER}; text-align: right; white-space: nowrap; }
  table.po-gst td { padding: 2px 5px; border: 1px solid ${PO_INNER_BORDER}; text-align: right; white-space: nowrap; color: #0f172a; }
  table.po-gst th:first-child, table.po-gst td:first-child { text-align: left; }
  table.po-gst tr.sum td { font-weight: 800; background: ${PO_SOFT_BG}; border-top: 1px solid ${PO_SUB_BORDER}; }
  .po-stat-band { border-top: ${SECTION_BORDER}px solid ${PO_INNER_BORDER}; padding: 4px 9px; background: ${PO_SOFT_BG}; }
  table.po-stat { font-size: 8.4px; }
  table.po-stat td { padding: 1px 2px; vertical-align: top; color: #334155; }
  .po-amounts { padding: 3px 8px; }
  .po-amounts .kv { display: flex; justify-content: space-between; gap: 8px; padding: 1.5px 0; font-size: ${ROW_FONT}px; }
  .po-amounts .kv .k { color: #334155; font-weight: 600; }
  .po-amounts .kv .v { font-weight: 700; text-align: right; white-space: nowrap; color: #0f172a; font-variant-numeric: tabular-nums; }
  .po-grand { border-top: ${FOOTER_BORDER}px solid ${PO_FRAME}; background: ${PO_NAVY}; padding: 4px 8px; }
  .po-grand .kv { display: flex; justify-content: space-between; gap: 8px; font-weight: 800; font-size: 9.8px; color: #ffffff; }
  .po-grand .kv .v { white-space: nowrap; font-variant-numeric: tabular-nums; color: #fef08a; }

  .po-words, .po-fx {
    padding: 4px 9px;
    border-top: ${SECTION_BORDER}px solid ${PO_INNER_BORDER};
    font-size: ${WORDS_FONT}px;
    background: ${PO_TINT_BG};
    color: ${PO_NAVY_DARK};
    overflow-wrap: anywhere;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .po-terms { border-top: ${SECTION_BORDER}px solid ${PO_FRAME}; padding: 4px 9px 6px; min-height: 46px; background: #ffffff; }
  .po-terms-title {
    font-size: 8.8px;
    font-weight: 800;
    color: ${PO_NAVY};
    text-transform: uppercase;
    letter-spacing: 0.4px;
    border-bottom: 1.5px solid #bfdbfe;
    padding-bottom: 1.5px;
    margin-bottom: 3px;
    break-after: avoid;
    page-break-after: avoid;
  }
  .po-terms-cont { font-weight: 600; text-transform: none; color: #475569; font-size: 8px; }
  table.po-terms-table { width: 100%; font-size: ${TERMS_FONT}px; table-layout: fixed; }
  table.po-terms-table td { padding: 1.5px ${TERMS_CELL_PAD_X}px; vertical-align: top; line-height: ${TERMS_LH}; }
  table.po-terms-table td.po-terms-k { width: ${TERMS_LABEL_W}px; font-weight: 700; color: ${PO_NAVY_DARK}; overflow-wrap: anywhere; }
  table.po-terms-table td.po-terms-sep { width: ${TERMS_SEP_W}px; text-align: center; font-weight: 700; color: ${PO_NAVY}; }
  table.po-terms-table td.po-terms-n { width: ${TERMS_SEQ_W}px; text-align: right; color: #475569; padding-right: 4px; }
  table.po-terms-table td.po-terms-v { overflow-wrap: anywhere; font-weight: 400; color: #1e293b; }
  table.po-terms-table tr.po-terms-next > td { border-top: 1px dotted #cbd5e1; padding-top: 2.5px; }

  .po-note {
    padding: 4.5px 9px;
    border-top: ${SECTION_BORDER}px solid ${PO_INNER_BORDER};
    font-size: ${NOTE_FONT}px;
    line-height: ${NOTE_LH};
    background: #fffbeb;
    color: #78350f;
    white-space: pre-line;
    overflow-wrap: anywhere;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  table.po-sigs { width: 100%; table-layout: fixed; border-top: ${SECTION_BORDER}px solid ${PO_FRAME}; background: ${PO_SOFT_BG}; break-inside: avoid; page-break-inside: avoid; }
  table.po-sigs td { width: 50%; padding: 5px 10px 6px; text-align: center; vertical-align: top; font-size: ${ROW_FONT}px; }
  table.po-sigs td:first-child { border-right: ${SECTION_BORDER}px solid ${PO_FRAME}; }
  .po-sig-for { font-weight: 700; color: ${PO_NAVY_DARK}; text-transform: uppercase; font-size: 8.5px; }
  .po-sig-space { height: 28px; display: flex; align-items: flex-end; justify-content: center; font-size: 8.6px; font-weight: 700; padding-bottom: 2px; color: #0f172a; }
  .po-sig-role { font-weight: 700; color: ${PO_NAVY}; }
  .po-sig-sub { font-size: 7.7px; color: #475569; }
`;

/* ── HTML Builders ────────────────────────────────────────────────────────── */

function colWidthsHead(cur: PoPrintCurrency): string {
  const code = esc(cur.code);
  return `
    <thead>
      <tr>
        <th class="c po-col-1">Sr. No.</th>
        <th class="po-col-2">Description of Materials</th>
        <th class="r po-col-3">Qty</th>
        <th class="c po-col-4">Unit</th>
        <th class="r po-col-5">Rate<span class="th-sub">${code}</span></th>
        <th class="r po-col-6">Disc. %</th>
        <th class="r po-col-7">Net Rate${cur.rate ? `<span class="th-sub">${code}</span>` : ''}</th>
        <th class="r po-col-8">Amount<span class="th-sub">${code}</span></th>
      </tr>
    </thead>`;
}

function fillerGridHtml(): string {
  return `<div class="po-body-filler" aria-hidden="true">
    ${COLS.map((_, i) => `<div class="po-col-${i + 1}"></div>`).join('\n    ')}
  </div>`;
}

function itemRowHtml(r: ItemRow, cur: PoPrintCurrency): string {
  const discPctNum = Number(r.disc ?? 0);
  const discStr = Number.isNaN(discPctNum) ? '0.000' : discPctNum.toFixed(3);
  const cleanDetail = cleanPoItemDetail(r.detail);
  const sub = cleanDetail ? `<div class="sub">${esc(cleanDetail)}</div>` : '';
  const rate = cur.rate ? formatForeignRate(r.rate) : fmtInrRate(r.rate, 2, 5);
  const netRate = cur.rate ? formatForeignRate(r.net_rate) : formatPrintMoney(r.net_rate, cur);
  return `<tr>
    <td class="c">${esc(String(r.sr ?? ''))}</td>
    <td class="desc">${esc(blank(r.description) ? '—' : String(r.description))}${sub}</td>
    <td class="r">${esc(fmtPrintQty(r.qty, cur))}</td>
    <td class="c uom">${esc(blank(r.uom) ? '—' : String(r.uom))}</td>
    <td class="r">${esc(rate)}</td>
    <td class="r">${esc(discStr)}</td>
    <td class="r">${esc(netRate)}</td>
    <td class="r">${esc(formatPrintMoney(r.amount, cur))}</td>
  </tr>`;
}

function topBarHtml(d: DocModel): string {
  const c = d.company;
  const showStatusFlag = d.status && ['Draft', 'Cancelled', 'Rejected', 'Short Closed'].includes(d.status);
  return `<div class="po-top">
    <div class="po-top-l">${showStatusFlag ? `<span class="po-flag">[${esc(d.status!.toUpperCase())}]</span>` : ''}</div>
    <h1>${esc(d.title)}</h1>
    <div class="po-top-r">${c.poDocNo ? `Doc No. : ${esc(c.poDocNo)}` : ''}</div>
  </div>`;
}

function brandHtml(d: DocModel): string {
  const c = d.company;
  const contact = contactLine(c);
  const web = webLine(c);
  return `<div class="po-brand">
      ${logoHtml(d)}
      <div>
        <div class="po-cname">${esc(c.name)}</div>
        ${c.address ? `<div class="po-cmeta">${esc(c.address)}</div>` : ''}
        ${contact ? `<div class="po-cmeta">${esc(contact)}</div>` : ''}
        ${web ? `<div class="po-cmeta">${esc(web)}</div>` : ''}
      </div>
    </div>`;
}

function partyHtml(d: DocModel): string {
  const m = d.poMeta!;
  const indentRow = m.indentNos
    ? `<tr><td class="po-kv-k">Ref. Indent No.</td><td class="po-kv-sep">:</td><td colspan="2" class="po-kv-v">${esc(m.indentNos)}</td></tr>`
    : '';
  return `<table class="po-party"><tbody><tr>
      <td class="po-party-left">
        <div class="po-sup-lbl">Name of Supplier</div>
        <div class="po-sup-name">${show(m.supplierName)}</div>
        <table class="po-kv-table"><tbody>
          <tr><td class="po-kv-k-sm">Address</td><td class="po-kv-sep">:</td><td class="po-kv-v">${show(m.supplierAddress)}</td></tr>
          <tr><td class="po-kv-k-sm">GSTIN No.</td><td class="po-kv-sep">:</td><td class="po-kv-v">${show(m.supplierGst)}</td></tr>
          <tr><td class="po-kv-k-sm">State Code</td><td class="po-kv-sep">:</td><td class="po-kv-v">${show(m.supplierStateCode)} &nbsp; State Name : ${show(m.supplierStateName)}</td></tr>
        </tbody></table>
      </td>
      <td class="po-party-right">
        <table class="po-kv-table"><tbody>
          <tr class="po-kv-hi">
            <td class="po-kv-k">P.O. NO.</td><td class="po-kv-sep">:</td>
            <td class="po-kv-v">${esc(d.docNo)}</td>
            <td class="po-kv-d">Date &nbsp;&nbsp; : &nbsp; ${esc(fmtSlashDate(d.docDate))}</td>
          </tr>
          <tr>
            <td class="po-kv-k">Quotation No.</td><td class="po-kv-sep">:</td>
            <td class="po-kv-v">${m.quotationNo ? esc(m.quotationNo) : ''}</td>
            <td class="po-kv-d">Date &nbsp;&nbsp; : &nbsp; ${m.quotationDate ? esc(fmtSlashDate(m.quotationDate)) : ''}</td>
          </tr>
          <tr><td class="po-kv-k">Expected Date</td><td class="po-kv-sep">:</td><td colspan="2" class="po-kv-v">${m.expectedDate ? esc(fmtSlashDate(m.expectedDate)) : '—'}</td></tr>
          <tr><td class="po-kv-k">Supplier Code</td><td class="po-kv-sep">:</td><td colspan="2" class="po-kv-v">${show(m.supplierCode)}</td></tr>
          <tr><td class="po-kv-k">Contact person</td><td class="po-kv-sep">:</td><td colspan="2" class="po-kv-v">${show(m.supplierContact)}</td></tr>
          <tr><td class="po-kv-k">Tel No.</td><td class="po-kv-sep">:</td><td colspan="2" class="po-kv-v"></td></tr>
          <tr><td class="po-kv-k">Mobile no</td><td class="po-kv-sep">:</td><td colspan="2" class="po-kv-v">${show(m.supplierMobile)}</td></tr>
          <tr><td class="po-kv-k">E-mail</td><td class="po-kv-sep">:</td><td colspan="2" class="po-kv-v">${show(m.supplierEmail)}</td></tr>
          ${indentRow}
        </tbody></table>
      </td>
    </tr></tbody></table>`;
}

/** Page 1: title bar, company block, supplier and order boxes, the salutation. */
function firstPageHeaderHtml(d: DocModel): string {
  return `${topBarHtml(d)}
    ${brandHtml(d)}
    ${partyHtml(d)}
    <div class="po-dear">
      <div>${esc(DEAR_LINE_1)}</div>
      <div>${esc(DEAR_LINE_2)}</div>
    </div>`;
}

/** Every later page repeats the full top bar, company block, supplier details, and order details. */
function contPageHeaderHtml(d: DocModel): string {
  return `${topBarHtml(d)}
    ${brandHtml(d)}
    ${partyHtml(d)}`;
}

function poGstHtml(m: PoPrintMeta, cur: PoPrintCurrency): string {
  const rows = m.gstBreakup ?? [];
  if (rows.length === 0) return '';
  const split: { head: string; key: 'cgst' | 'sgst' | 'igst' | 'tax' }[] = m.taxType === 'INTRA'
    ? [{ head: 'CGST', key: 'cgst' }, { head: 'SGST', key: 'sgst' }]
    : m.taxType === 'INTER' ? [{ head: 'IGST', key: 'igst' }] : [{ head: 'GST', key: 'tax' }];
  const money = (v: unknown) => esc(formatPrintMoney(v, cur));
  const total = (key: 'taxable' | 'cgst' | 'sgst' | 'igst' | 'tax') =>
    (rows.reduce((acc, r) => acc + Math.round(Number(r[key] ?? 0) * 100), 0) / 100).toFixed(2);
  const body = rows.map((r) => `<tr><td>${esc(`${r.rate}%`)}</td><td>${money(r.taxable)}</td>`
    + `${split.map((c) => `<td>${money(r[c.key])}</td>`).join('')}${split.length > 1 ? `<td>${money(r.tax)}</td>` : ''}</tr>`).join('');
  const sum = `<tr class="sum"><td>Total</td><td>${money(total('taxable'))}</td>`
    + `${split.map((c) => `<td>${money(total(c.key))}</td>`).join('')}${split.length > 1 ? `<td>${money(total('tax'))}</td>` : ''}</tr>`;
  return `<div class="po-gst-title">GST Breakup${cur.rate ? ` (${esc(cur.code)})` : ''}</div>
    <table class="po-gst">
      <thead><tr><th>GST Rate</th><th>Taxable Value</th>${split.map((c) => `<th>${c.head}</th>`).join('')}${split.length > 1 ? '<th>Total Tax</th>' : ''}</tr></thead>
      <tbody>${body}${sum}</tbody>
    </table>`;
}

function poTermsHtml(rows: FlatTermRow[], continued: boolean, showEmptyBox: boolean): string {
  if (rows.length === 0) {
    return showEmptyBox
      ? `<div class="po-terms"><div class="po-terms-title">Terms &amp; Condition</div></div>`
      : '';
  }
  const body = rows.map((r) => `
    <tr${r.groupStart ? ' class="po-terms-next"' : ''}>
      <td class="po-terms-k">${r.showLabel ? esc(r.label) : ''}</td>
      <td class="po-terms-sep">${r.showLabel ? ':' : ''}</td>
      <td class="po-terms-n">${esc(r.seq)}</td>
      <td class="po-terms-v">${esc(r.text)}</td>
    </tr>`).join('');
  return `<div class="po-terms">
    <div class="po-terms-title">Terms &amp; Condition${continued ? ' <span class="po-terms-cont">(Continued)</span>' : ''}</div>
    <table class="po-terms-table"><tbody>${body}</tbody></table>
  </div>`;
}

function footerBlockHtml(d: DocModel, page: PoPagePlan, cur: PoPrintCurrency): string {
  const c = d.company;
  const m = d.poMeta!;

  const statRows: [string, string][] = [];
  if (c.gstNo.trim()) statRows.push(['GSTIN', c.gstNo.trim()]);
  if (c.arnNo.trim()) statRows.push(['ARN', c.arnNo.trim()]);
  if (c.tanNo.trim()) statRows.push(['TAN NO', c.tanNo.trim()]);
  const statHtml = statRows.length > 0
    ? `<div class="po-stat-band"><table class="po-stat">${statRows.map(([k, v]) => `<tr><td class="po-kv-k-sm">${esc(k)}</td><td class="po-kv-sep">:</td><td class="po-kv-v">${esc(v)}</td></tr>`).join('')}</table></div>`
    : '';

  const totalQtyStr = d.lines.totals?.qty != null ? fmtPrintQty(d.lines.totals.qty, cur) : '0';
  const totalAmtStr = d.lines.totals?.amount != null ? formatPrintMoney(d.lines.totals.amount, cur) : '0.00';

  const totalsStripHtml = page.includeTotalsBar
    ? `<table class="po-totals-strip"><tbody><tr>
        <td class="po-col-1"></td>
        <td class="po-col-2 r">Total</td>
        <td class="po-col-3 r">${esc(totalQtyStr)}</td>
        <td class="po-col-4"></td>
        <td class="po-col-5"></td>
        <td class="po-col-6"></td>
        <td class="po-col-7"></td>
        <td class="po-col-8 r">${esc(totalAmtStr)}</td>
      </tr></tbody></table>`
    : '';

  const amtFields = summaryAmountFields(d);
  const bandHtml = page.includeBandAndWords && d.summary
    ? `<table class="po-band"><tbody><tr>
        <td class="po-band-l">${shouldShowGstBreakup(m, cur) ? poGstHtml(m, cur) : ''}</td>
        <td class="po-band-r">
          ${amtFields.length > 0 ? `<div class="po-amounts">${fieldsHtml(amtFields)}</div>` : ''}
          <div class="po-grand"><div class="kv"><span class="k">Grand Total</span><span class="v">${esc(d.summary.grand[1] ?? '')}</span></div></div>
        </td>
      </tr></tbody></table>
      ${statHtml}
      <div class="po-words"><strong>Amount in Words :</strong> &nbsp; ${esc(amountInWordsText(d, cur))}</div>`
    : '';

  const fx = page.includeBandAndWords ? currencyNote(m, cur) : null;
  const fxHtml = fx ? `<div class="po-fx"><strong>${esc(fx.label)}</strong> &nbsp; ${esc(fx.text)}</div>` : '';

  const termsHtml = poTermsHtml(page.termsSlice, page.isTermsContinuation, page.includeBandAndWords && m.terms.length === 0);

  const noteHtml = page.includeNote
    ? `<div class="po-note"><strong>Note :</strong> ${esc(effectivePoNote(m))}</div>`
    : '';

  const sigsHtml = page.includeSignatures
    ? `<table class="po-sigs"><tbody><tr>
        <td>
          <div class="po-sig-for">For , ${esc(c.name)}</div>
          <div class="po-sig-space">${m.preparedBy ? esc(m.preparedBy) : ''}</div>
          <div class="po-sig-role">Prepared By &amp; Checked By</div>
        </td>
        <td>
          <div class="po-sig-for">For , ${esc(c.name)}</div>
          <div class="po-sig-space">${m.approvedBy ? esc(m.approvedBy) : ''}</div>
          <div class="po-sig-role">Approved by - Manager Purchase</div>
        </td>
      </tr></tbody></table>`
    : '';

  if (!totalsStripHtml && !bandHtml && !fxHtml && !termsHtml && !noteHtml && !sigsHtml) return '';
  const cls = page.isLast
    ? 'po-footer-block po-footer-block--end'
    : page.items.length === 0 && !(page.isFirst && d.lines.rows.length === 0) ? 'po-footer-block po-footer-block--flow' : 'po-footer-block';
  return `<div class="${cls}">${totalsStripHtml}${bandHtml}${fxHtml}${termsHtml}${noteHtml}${sigsHtml}</div>`;
}

export function renderPurchaseOrderHtml(d: DocModel): string {
  const m = d.poMeta!;
  const cur = printCurrencyOf(m);
  const pages = paginatePurchaseOrder(d);
  const totalPages = pages.length;

  const pagesHtml = pages.map((page) => {
    let stageHtml = '';
    if (page.items.length > 0) {
      stageHtml = `<div class="po-items-stage">
          <table class="lines">
            ${colWidthsHead(cur)}
            <tbody>${page.items.map((r) => itemRowHtml(r, cur)).join('')}</tbody>
          </table>
          ${fillerGridHtml()}
        </div>`;
    } else if (page.isLast && d.lines.rows.length > 0) {
      stageHtml = `<div class="po-items-stage">
          <table class="lines">
            ${colWidthsHead(cur)}
            <tbody></tbody>
          </table>
          ${fillerGridHtml()}
        </div>`;
    } else if (page.isFirst && d.lines.rows.length === 0) {
      stageHtml = `<div class="po-items-stage"><div class="empty">${esc(d.lines.empty ?? 'This purchase order has no lines.')}</div></div>`;
    }
    const header = page.isFirst ? firstPageHeaderHtml(d) : contPageHeaderHtml(d);

    return `<section class="po-page" data-page="${page.pageNumber}" data-total-pages="${totalPages}">
      <div class="po-frame-box">
        ${header}
        ${stageHtml}
        ${footerBlockHtml(d, page, cur)}
      </div>
      <div class="po-screen-foot">
        <span>Purchase Order · ${esc(d.docNo)}</span>
        <span>Page ${page.pageNumber} of ${totalPages}</span>
      </div>
    </section>`;
  }).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
${PRINT_DOCUMENT_CSP_META}
<title>${esc(d.docNo)}</title>
<style>
  @page { size: A4 portrait; margin: 7mm 7mm 10mm 7mm;
    @bottom-left { content: ${cssString(`${d.company.brand || d.company.name} · P.O. ${d.docNo}`)}; font-size: 7.5px; color: #475569; font-family: 'Segoe UI', Arial, sans-serif; }
    @bottom-right { content: "Page " counter(page) " of " counter(pages); font-size: 7.8px; font-weight: 700; color: #163663; font-family: 'Segoe UI', Arial, sans-serif; }
  }
${PO_CSS}
</style>
</head>
<body data-doc-kind="${esc(d.kind)}">
${pagesHtml}
</body>
</html>`;
}
