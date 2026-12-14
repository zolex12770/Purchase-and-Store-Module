/**
 * Reports & statutory registers (p3/reports): the shape of one register.
 *
 * A register is a SQL relation over the ERP's own tables (`base`), the columns the screen and
 * the Excel / PDF copies show, the rights that may see and export it, and the filters it takes.
 * The engine (engine.ts) wraps the relation once for the page, once for the count and totals
 * and once for an export, so the three can never disagree about which rows match.
 */

export type ReportGroup = 'purchase' | 'store' | 'job-work';

export const GROUP_LABELS: Record<ReportGroup, string> = {
  purchase: 'Purchase & Procurement',
  store: 'Store & Inventory',
  'job-work': 'Job Work & Subcontracting',
};

export const GROUP_ORDER: ReportGroup[] = ['purchase', 'store', 'job-work'];

/**
 * How a value is shown and exported. `date` columns are DATE values in the relation and leave
 * the database as YYYY-MM-DD text (never a JS Date, which a driver can shift by the time zone);
 * `datetime` columns are timestamps, shown in Indian time.
 */
export type ColumnType =
  | 'text' | 'code' | 'date' | 'datetime' | 'qty' | 'money' | 'rate' | 'int' | 'days' | 'pct' | 'status' | 'uom' | 'flag';

export interface ReportColumn {
  key: string;
  label: string;
  type: ColumnType;
  /** Summed over every row that matches the filters (not just the page). */
  total?: boolean;
  /** A quantity total is shown only when every matching row is in one unit (this column). */
  unitKey?: string;
}

export interface FilterOption {
  value: string;
  label: string;
  /** Condition over the relation `r`. Fixed text from this module: never built from input. */
  where: string;
}

/** Query parameters an option filter may use (an allow-list: nothing else is read). */
export type OptionParam = 'status' | 'type' | 'verified';

export interface OptionFilter {
  param: OptionParam;
  label: string;
  options: FilterOption[];
}

export interface BuildContext {
  /** Adds a bind parameter and returns its placeholder ($n). */
  p(value: unknown): string;
  /** Inclusive From/To condition on a DATE expression; 'TRUE' when no date is set. */
  range(dateExpr: string): string;
  /** Effective period (YYYY-MM-DD) after defaults. */
  from?: string;
  to?: string;
  /** Number of days in the effective period (inclusive), when both ends are set. */
  periodDays?: number;
  /** The signed-in user's effective rights (row scoping of mixed registers). */
  perms: ReadonlySet<string>;
  /** Job Work setting jobwork.overdue_days. */
  overdueDays: number;
  /** Selected option filter values keyed by param (status, type, verified). */
  options?: Record<string, string>;
}

export interface ReportFacts {
  [alias: string]: number | null;
}

export interface ReportDef {
  key: string;
  group: ReportGroup;
  title: string;
  description: string;
  /** The ERP tables the rows come from, in words. */
  source: string;
  /** Any one of these rights opens the register. */
  view: string[];
  /** Any one of these rights (besides a view right) exports it. */
  exportRights: string[];
  /**
   * The date the From/To filter applies to. Absent: the register is a current snapshot (balances
   * as of now) and takes no date. `column` is a DATE column of the relation; `inBase` means the
   * register applies the range itself before it groups (summaries), through ctx.range.
   * `defaultMonthToDate`: with no dates given, the period is the current month to date (IST).
   */
  date?: { label: string; column?: string; inBase?: boolean; defaultMonthToDate?: boolean };
  /** Relation columns the search box looks in (case-insensitive, contains). */
  search: string[];
  /** Extra search condition (e.g. over the document's lines); `ph` is the pattern placeholder. */
  searchExists?: (ph: string) => string;
  searchHint: string;
  filters?: OptionFilter[];
  columns: ReportColumn[];
  /** ORDER BY over the relation `r` (deterministic: ends with a unique key). */
  orderBy: string;
  /** A statutory register: its notes say when the company GSTIN is not set (Settings > Company). */
  statutory?: boolean;
  /** Fixed explanations of what the register can and cannot show. */
  notes?: string[];
  /** Shown when the register has no rows at all (no filters). */
  emptyNote?: string;
  /** Aggregates over the matching rows (alias -> SQL over r), read by `factNotes`. */
  facts?: Record<string, string>;
  factNotes?: (facts: ReportFacts, total: number, ctx: { overdueDays: number }) => string[];
  /** One-row SQL over the whole data (not the filters), for notes about the master data. */
  globalFacts?: string;
  base(ctx: BuildContext): string;
}
