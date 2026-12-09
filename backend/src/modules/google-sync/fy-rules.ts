/**
 * p8 (owner directive 3-Dec-2026, P0): the company's Indent / PO / GRN registers restart their
 * numbers every 1 April, so a sheet document is identified by (financial year, number), never
 * by its number alone (migration 120; domain/financial-year.ts). Pure rules shared by the sheet
 * sync (engine.ts), the PO/indent reconcile, the parity check (verify.ts) and the admin repairs:
 *
 *  - planFinancialYears: the FY of every row of a transactional tab (its document date), the
 *    blank-date and straddle rules, and each (FY, number) bucket's header date;
 *  - chooseIndentFy (rule R1): which FY's indent a PO row's "Indent No" means;
 *  - choosePoForGrn (rule R2): which FY's PO a GRN row's "Po No" means, by its "P.o Date".
 *
 * Design: lead's fy-design.md sections 3.1, 3.3, 3.4.
 */
import { tryFinancialYearOf } from '../../domain/financial-year.js';

/**
 * Issue business keys of rows of this FY stay as they were before p8 (every open conflict of
 * the 3-Dec data describes a FY 2026-27 row); rows of any other FY get ' [FY yyyy-yy]'.
 */
export const LEGACY_KEY_FY = '2026-27';

export function fyBusinessKey(key: string, fy: string | null | undefined): string {
  return fy && fy !== LEGACY_KEY_FY ? `${key} [FY ${fy}]` : key;
}

/** Bucket key of a document: '<FY>|<number>' ('?' when the FY is unknown). */
export const fyKey = (fy: string | null | undefined, no: string): string => `${fy ?? '?'}|${no}`;

const DAY_MS = 86_400_000;
const dayNo = (iso: string): number => Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) / DAY_MS;
/** 'YYYY-MM-DD' plus n days. */
export function addDays(iso: string, n: number): string {
  const d = new Date((dayNo(iso) + n) * DAY_MS);
  return d.toISOString().slice(0, 10);
}
const nextFy = (fy: string): string => {
  const s = Number(fy.slice(0, 4)) + 1;
  return `${s}-${String((s + 1) % 100).padStart(2, '0')}`;
};

export interface FyRow {
  /** The document number in the tab's matching form ('' when the row names none). */
  no: string;
  /** The row's document date parsed WITHOUT a fallback (engine.ts parseSheetDateOrNull), or null. */
  date: string | null;
}

export type FyRowIssue = 'FY_UNKNOWN' | 'STRADDLE' | null;

export interface FyPlan {
  /** Per row: its document's FY, or null (no number, or FY_UNKNOWN). */
  fy: Array<string | null>;
  /** Per row: FY_UNKNOWN (blank/unparseable date nothing resolves) or STRADDLE (taken into FY A). */
  issue: FyRowIssue[];
  /** fyKey(fy, no) -> the EARLIEST row date of the bucket: the header date of a new document. */
  bucketDate: Map<string, string>;
  /** Number -> the FYs its rows fall in (after the straddle rule). */
  fysOfNo: Map<string, Set<string>>;
}

/**
 * The FY of each row (design 3.1):
 *  - a dated row: the FY of its date;
 *  - straddle: a number whose rows fall in FY A and A+1, the A+1 rows all dated 1-15 April and
 *    within 15 days of A's last row, is ONE document of FY A (issue STRADDLE on the moved rows);
 *  - a blank/unparseable date: the FY of the number's other rows when they agree; else the FY of
 *    the only ERP header with that number (erpFys); else `fallbackFy` (only given when the tab has
 *    no date column at all: every such document was always dated today); else FY_UNKNOWN.
 */
export function planFinancialYears(
  rows: readonly FyRow[], erpFys: ReadonlyMap<string, ReadonlySet<string>>, fallbackFy: string | null = null,
): FyPlan {
  const fy: Array<string | null> = rows.map((r) => (r.no ? tryFinancialYearOf(r.date) : null));
  const issue: FyRowIssue[] = rows.map(() => null);
  const byNo = new Map<string, number[]>();
  rows.forEach((r, i) => {
    if (!r.no) return;
    const list = byNo.get(r.no);
    if (list) list.push(i);
    else byNo.set(r.no, [i]);
  });
  const fysOfNo = new Map<string, Set<string>>();
  for (const [no, idx] of byNo) {
    const dated = idx.filter((i) => fy[i] !== null);
    let fys = new Set(dated.map((i) => fy[i]!));
    if (fys.size === 2) {
      const [a, b] = [...fys].sort();
      if (nextFy(a!) === b) {
        const lastA = dated.filter((i) => fy[i] === a).map((i) => rows[i]!.date!).sort().at(-1)!;
        const later = dated.filter((i) => fy[i] === b);
        const straddles = later.every((i) => {
          const d = rows[i]!.date!;
          return d.slice(5, 7) === '04' && Number(d.slice(8, 10)) <= 15 && dayNo(d) - dayNo(lastA) <= 15;
        });
        if (straddles) {
          for (const i of later) { fy[i] = a!; issue[i] = 'STRADDLE'; }
          fys = new Set([a!]);
        }
      }
    }
    const blank = idx.filter((i) => fy[i] === null);
    if (blank.length > 0) {
      const erp = erpFys.get(no);
      const inferred = fys.size === 1 ? [...fys][0]!
        : erp && erp.size === 1 ? [...erp][0]!
          : fallbackFy;
      for (const i of blank) {
        fy[i] = inferred;
        if (!inferred) issue[i] = 'FY_UNKNOWN';
      }
      if (inferred) fys.add(inferred);
    }
    fysOfNo.set(no, fys);
  }
  const bucketDate = new Map<string, string>();
  rows.forEach((r, i) => {
    if (!r.no || !fy[i] || !r.date) return;
    const k = fyKey(fy[i], r.no);
    const cur = bucketDate.get(k);
    if (!cur || r.date < cur) bucketDate.set(k, r.date);
  });
  return { fy, issue, bucketDate, fysOfNo };
}

/* ── R1: PO row -> indent ──────────────────────────────────────────────────────────────── */

export interface IndentFyCandidate { fy: string; indentDate: string | null; status: string }

export type IndentFyChoice = { fy: string } | { ambiguous: string[] } | { none: true };

/** Days an indent may be dated after the PO that draws on it (sheet entry lag). */
export const INDENT_AFTER_PO_DAYS = 7;

/**
 * Rule R1 (design 3.3): the FY of the indent a PO row names, among the indent lines with that
 * number holding the row's item. A later FY than the PO's is never used. When the lines are all
 * of ONE FY no other rule applies (the pre-p8 behaviour, so a same-FY PO is linked exactly as
 * before). Lines of several FYs: those of headers not CANCELLED/REJECTED and dated no more than
 * 7 days after the PO count; one FY -> it; several -> the PO's own FY when present, else the
 * latest FY before it; still undecided (the PO's FY unknown) -> ambiguous.
 */
export function chooseIndentFy(
  cands: readonly IndentFyCandidate[], poFy: string | null, poDate: string | null,
): IndentFyChoice {
  const notLater = cands.filter((c) => !poFy || c.fy <= poFy);
  const all = [...new Set(notLater.map((c) => c.fy))];
  if (all.length === 0) return { none: true };
  if (all.length === 1) return { fy: all[0]! };
  const limit = poDate ? addDays(poDate, INDENT_AFTER_PO_DAYS) : null;
  const eligible = notLater.filter((c) => c.status !== 'CANCELLED' && c.status !== 'REJECTED'
    && (!limit || !c.indentDate || c.indentDate.slice(0, 10) <= limit));
  const fys = [...new Set(eligible.map((c) => c.fy))].sort();
  if (fys.length === 1) return { fy: fys[0]! };
  if (fys.length === 0) return { ambiguous: all.sort() };
  if (poFy && fys.includes(poFy)) return { fy: poFy };
  if (poFy) return { fy: fys.filter((f) => f < poFy).at(-1)! };
  return { ambiguous: fys };
}

/* ── R2: GRN row -> PO ─────────────────────────────────────────────────────────────────── */

export interface PoCandidate { id: number; poNo: string; fy: string; poDate: string; holdsItem: boolean }

export type PoChoice =
  | { po: PoCandidate }
  | { hold: 'GRN_PO_IN_OTHER_FY' | 'SEVERAL_POS'; message: string; candidates: PoCandidate[] }
  | { none: true };

/** A GRN dated this many days before its PO is taken as naming another FY's PO (design 3.4). */
export const GRN_BEFORE_PO_DAYS = 30;

const fmtDay = (iso: string) => {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${iso.slice(8, 10)}-${months[Number(iso.slice(5, 7)) - 1]}-${iso.slice(0, 4)}`;
};

/**
 * Rule R2 (design 3.4): the PO a GRN row means, among the ERP POs (not cancelled) with the
 * number it names. `poDateFy` is the FY of the row's "P.o Date" (null when blank/unparseable).
 *  - one candidate: it, unless the P.o Date names another FY AND the GRN is dated more than 30
 *    days before the PO -> GRN_PO_IN_OTHER_FY (the FY 2025-26 PO is not in the ERP);
 *  - several: the one of FY(P.o Date) when exactly one; else those dated no later than the GRN
 *    + 30 days holding the item, the latest; a tie (or none) -> SEVERAL_POS.
 */
export function choosePoForGrn(
  cands: readonly PoCandidate[], poDateRaw: string | null, poDateFy: string | null, grnDate: string | null,
): PoChoice {
  if (cands.length === 0) return { none: true };
  if (cands.length === 1) {
    const c = cands[0]!;
    if (poDateFy && poDateFy !== c.fy && grnDate && dayNo(grnDate) < dayNo(c.poDate) - GRN_BEFORE_PO_DAYS) {
      return {
        hold: 'GRN_PO_IN_OTHER_FY', candidates: [...cands],
        message: `names ${c.poNo} dated ${poDateRaw ?? ''} (FY ${poDateFy}); the ERP holds only ${c.poNo} of FY ${c.fy} dated `
          + `${fmtDay(c.poDate)}, ${Math.round(dayNo(c.poDate) - dayNo(grnDate))} days after this receipt. The receipt was not linked to it.`,
      };
    }
    return { po: c };
  }
  const ofFy = poDateFy ? cands.filter((c) => c.fy === poDateFy) : [];
  if (ofFy.length === 1) return { po: ofFy[0]! };
  const pool = cands.filter((c) => c.holdsItem && (!grnDate || dayNo(c.poDate) <= dayNo(grnDate) + GRN_BEFORE_PO_DAYS));
  const latest = pool.map((c) => c.poDate).sort().at(-1);
  const best = pool.filter((c) => c.poDate === latest);
  if (best.length === 1) return { po: best[0]! };
  return {
    hold: 'SEVERAL_POS', candidates: [...cands],
    message: `names ${cands[0]!.poNo}, which the ERP holds in ${cands.length} financial years `
      + `(${cands.map((c) => `FY ${c.fy} dated ${fmtDay(c.poDate)}`).join(', ')}); its P.o Date `
      + `${poDateRaw ? `(${poDateRaw})` : '(blank)'} does not tell which. The receipt was not linked.`,
  };
}
