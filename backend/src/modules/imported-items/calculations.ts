/**
 * Pure Monthly Trend, Outward Consumption, Stock Completeness & Transparent Planning Calculations.
 *
 * Rules enforced:
 *  - Consumption metrics use ONLY actual OUTWARD transactions, never Purchase/Inward quantities.
 *  - Missing historical records (e.g. FY 2025-26 months before Store Outward sheets began in Apr-26)
 *    are NEVER treated as 0 consumption and NEVER assigned a misleading closing stock balance.
 *  - Opening & Closing stock per month are populated ONLY when an item has a verified FY opening balance
 *    (`opening_stock != null`) AND inventory tracking starts at/after that opening month (`2026-04`);
 *    otherwise Opening/Closing remain null and status displays `'Incomplete Stock History'`.
 *  - Suggested Min / Max / Reorder levels never invent lead times or safety buffers; formulas are
 *    transparently labeled in `suggestionNote`.
 */
import type {
  ImportedMasterRow,
  TrackerExceptionInput,
  TrackerTransactionInput,
} from './matcher.js';

export interface MonthlyTrendOutput {
  itemCodeNorm: string;
  itemCode: string;
  itemName: string;
  uom: string;
  monthKey: string; // YYYY-MM
  openingStock: number | null;
  totalInward: number;
  totalOutward: number;
  totalAdjustment: number;
  netMovement: number;
  closingStock: number | null;
  inwardCount: number;
  outwardCount: number;
  purchaseValue: number;
  avgMonthlyConsumption: number | null;
  completenessStatus: string;
}

export interface ItemPlanningSummary {
  itemCodeNorm: string;
  latestAvailableStock: number | null;
  stockCompletenessStatus: string;
  avgMonthlyConsumption: number | null;
  last3mConsumption: number | null;
  last6mConsumption: number | null;
  last12mConsumption: number | null;
  maxMonthlyConsumption: number | null;
  minMonthlyConsumption: number | null;
  lastInwardDate: string | null;
  lastOutwardDate: string | null;
  lastPurchaseQty: number | null;
  suggestedMinLevel: number | null;
  suggestedMaxLevel: number | null;
  suggestedReorderLevel: number | null;
  suggestionNote: string;
}

export interface ItemInventoryContext {
  invCategory: string | null;
  openingStock: number | null;
  openingEffectiveDate: string | null; // e.g. '2026-04-01'
  invLiveStock: number | null;
  matchedInInventory: boolean;
  matchedInPurchase: boolean;
  usedInventoryFallback: boolean;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function nextMonth(ym: string): string {
  const [yStr, mStr] = ym.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  if (m === 12) return `${y + 1}-01`;
  return `${y}-${String(m + 1).padStart(2, '0')}`;
}

function monthRange(startYm: string, endYm: string): string[] {
  const out: string[] = [];
  let cur = startYm;
  let guard = 0;
  while (cur <= endYm && guard < 120) {
    out.push(cur);
    cur = nextMonth(cur);
    guard += 1;
  }
  return out;
}

function addMonths(ym: string, delta: number): string {
  const [yStr, mStr] = ym.split('-');
  const total = Number(yStr) * 12 + (Number(mStr) - 1) + delta;
  const y = Math.floor(total / 12);
  const m = ((total % 12) + 12) % 12 + 1;
  return `${y}-${String(m).padStart(2, '0')}`;
}

export function parseLeadTimeDays(raw: string): number | null {
  const m = /(\d+(?:\.\d+)?)\s*(day|days|d|month|months|wk|week|weeks)/i.exec(raw);
  if (!m) {
    const plain = /^\s*(\d+(?:\.\d+)?)\s*$/.exec(raw);
    return plain ? Number(plain[1]) : null;
  }
  const val = Number(m[1]);
  const unit = m[2]!.toLowerCase();
  if (unit.startsWith('month')) return Math.round(val * 30);
  if (unit.startsWith('w')) return Math.round(val * 7);
  return Math.round(val);
}

/** Current YYYY-MM in Asia/Kolkata. */
export function currentIstMonth(now: Date = new Date()): string {
  const ist = new Date(now.getTime() + 330 * 60_000);
  return ist.toISOString().slice(0, 7);
}

export function computeMonthlyTrendsAndPlanning(opts: {
  items: ReadonlyArray<ImportedMasterRow>;
  txns: ReadonlyArray<TrackerTransactionInput>;
  invContextByCode: Map<string, ItemInventoryContext>;
  outwardCoverageStartMonth?: string; // Default '2026-04' (FY 26-27 when Inventory Outward sheets begin)
  asOfMonth?: string;
}): {
  trends: MonthlyTrendOutput[];
  planningByCode: Map<string, ItemPlanningSummary>;
  exceptions: TrackerExceptionInput[];
  completeHistoryCount: number;
  incompleteHistoryCount: number;
} {
  const coverageStart = opts.outwardCoverageStartMonth ?? '2026-04';
  const endMonth = opts.asOfMonth ?? currentIstMonth();

  const txnsByItem = new Map<string, TrackerTransactionInput[]>();
  for (const t of opts.txns) {
    if (!txnsByItem.has(t.itemCodeNorm)) txnsByItem.set(t.itemCodeNorm, []);
    txnsByItem.get(t.itemCodeNorm)!.push(t);
  }

  const trends: MonthlyTrendOutput[] = [];
  const planningByCode = new Map<string, ItemPlanningSummary>();
  const exceptions: TrackerExceptionInput[] = [];
  let completeHistoryCount = 0;
  let incompleteHistoryCount = 0;

  for (const item of opts.items) {
    const ctx = opts.invContextByCode.get(item.itemCodeNorm) ?? {
      invCategory: null,
      openingStock: null,
      openingEffectiveDate: null,
      invLiveStock: null,
      matchedInInventory: false,
      matchedInPurchase: false,
      usedInventoryFallback: false,
    };

    const itemTxns = txnsByItem.get(item.itemCodeNorm) ?? [];
    const datedTxns = itemTxns.filter((t) => t.txnDate && t.txnMonth !== 'UNKNOWN');

    // Opening balance month (typically 2026-04 for FY26-27 sheet opening stock)
    const openingMonth =
      ctx.openingEffectiveDate && /^\d{4}-\d{2}/.test(ctx.openingEffectiveDate)
        ? ctx.openingEffectiveDate.slice(0, 7)
        : ctx.openingStock != null
          ? coverageStart
          : null;

    // Group transactions per YYYY-MM
    const byMonth = new Map<
      string,
      {
        inward: number;
        outward: number;
        adj: number;
        inCnt: number;
        outCnt: number;
        val: number;
      }
    >();
    let earliestMonth: string | null = null;
    for (const t of datedTxns) {
      const m = t.txnMonth;
      if (!earliestMonth || m < earliestMonth) earliestMonth = m;
      if (!byMonth.has(m)) {
        byMonth.set(m, { inward: 0, outward: 0, adj: 0, inCnt: 0, outCnt: 0, val: 0 });
      }
      const b = byMonth.get(m)!;
      if (t.txnType === 'INWARD') {
        b.inward += t.inwardQty;
        b.inCnt += 1;
        b.val += t.purchaseValue ?? 0;
      } else if (t.txnType === 'OUTWARD') {
        b.outward += t.outwardQty;
        b.outCnt += 1;
      } else {
        b.adj += t.adjustmentQty;
      }
    }

    // Build month list: start from min(earliestMonth, openingMonth) up to endMonth when item has any tracking/txns
    const effectiveStart =
      earliestMonth && openingMonth
        ? (earliestMonth < openingMonth ? earliestMonth : openingMonth)
        : earliestMonth ?? openingMonth;
    const months = effectiveStart && effectiveStart <= endMonth ? monthRange(effectiveStart, endMonth) : [];

    // Covered outward months = months >= coverageStart (or from earliest outward month if earlier) where inventory tracking applies
    let earliestOutwardMonth: string | null = null;
    for (const t of datedTxns) {
      if (t.txnType === 'OUTWARD') {
        if (!earliestOutwardMonth || t.txnMonth < earliestOutwardMonth) earliestOutwardMonth = t.txnMonth;
      }
    }
    const outwardWindowStart =
      earliestOutwardMonth && earliestOutwardMonth < coverageStart
        ? earliestOutwardMonth
        : ctx.matchedInInventory
          ? coverageStart
          : earliestOutwardMonth;

    const coveredOutwardMonths: Array<{ monthKey: string; outward: number }> = [];
    for (const m of months) {
      if (outwardWindowStart && m >= outwardWindowStart) {
        const b = byMonth.get(m);
        coveredOutwardMonths.push({ monthKey: m, outward: round4(b?.outward ?? 0) });
      }
    }

    const totalCoveredOutward = coveredOutwardMonths.reduce((s, m) => s + m.outward, 0);
    const hasOutwardHistory = coveredOutwardMonths.length > 0 && (ctx.matchedInInventory || totalCoveredOutward > 0);
    const avgMonthly = hasOutwardHistory
      ? round4(totalCoveredOutward / coveredOutwardMonths.length)
      : null;

    // Running stock calculation starts ONLY at openingMonth (if openingStock is verified & inventory-matched)
    let runningStock: number | null = ctx.openingStock != null && ctx.matchedInInventory ? ctx.openingStock : null;
    let finalClosingStock: number | null = null;
    const hasPreOpeningPurchaseOnly = Boolean(earliestMonth && openingMonth && earliestMonth < openingMonth && !earliestOutwardMonth);

    for (const m of months) {
      const b = byMonth.get(m) ?? { inward: 0, outward: 0, adj: 0, inCnt: 0, outCnt: 0, val: 0 };
      const net = round4(b.inward - b.outward + b.adj);
      let monthOpening: number | null = null;
      let monthClosing: number | null = null;
      let completeness = 'Complete';

      if (openingMonth && m < openingMonth) {
        completeness = 'Incomplete Stock History (Pre-FY Opening & Outward Missing)';
      } else if (runningStock == null || !ctx.matchedInInventory) {
        completeness = 'Incomplete Stock History (Missing Opening Stock or Inventory Link)';
      } else {
        monthOpening = round4(runningStock);
        monthClosing = round4(runningStock + net);
        runningStock = monthClosing;
        finalClosingStock = monthClosing;
        if (hasPreOpeningPurchaseOnly) {
          completeness = 'FY 26-27 Complete (Prior FY Outward Missing)';
        }
      }

      trends.push({
        itemCodeNorm: item.itemCodeNorm,
        itemCode: item.itemCode,
        itemName: item.itemName,
        uom: item.uom,
        monthKey: m,
        openingStock: monthOpening,
        totalInward: round4(b.inward),
        totalOutward: round4(b.outward),
        totalAdjustment: round4(b.adj),
        netMovement: net,
        closingStock: monthClosing,
        inwardCount: b.inCnt,
        outwardCount: b.outCnt,
        purchaseValue: round2(b.val),
        avgMonthlyConsumption: outwardWindowStart && m >= outwardWindowStart ? avgMonthly : null,
        completenessStatus: completeness,
      });
    }

    // Reconcile computed closing stock vs Inventory live_stock_qty when both exist
    const latestStock = finalClosingStock ?? (ctx.matchedInInventory ? ctx.invLiveStock : null);
    if (finalClosingStock != null && ctx.invLiveStock != null && Math.abs(finalClosingStock - ctx.invLiveStock) > 0.5) {
      exceptions.push({
        exceptionType: 'STOCK_RECON_ISSUE',
        severity: 'WARNING',
        itemCode: item.itemCode,
        itemName: item.itemName,
        sourceSheet: `Inventory Workbook (${ctx.invCategory ?? 'Unknown'})`,
        sourceTab: 'Live Stock vs Calculated Closing',
        sourceRef: item.itemCode,
        details: `Calculated FY Closing Stock (${finalClosingStock}) differs from Inventory Sheet Live Stock (${ctx.invLiveStock}) by ${round4(finalClosingStock - ctx.invLiveStock)}. Possible source mismatch between Purchase FMS & Inventory inward.`,
      });
    }

    // Determine item-level completeness
    let stockStatus = 'Incomplete Stock History';
    if (months.length === 0) {
      stockStatus = 'Incomplete Stock History (No Movements Found)';
      incompleteHistoryCount += 1;
      exceptions.push({
        exceptionType: 'INCOMPLETE_HISTORY',
        severity: 'INFO',
        itemCode: item.itemCode,
        itemName: item.itemName,
        sourceSheet: 'Imported Items Master',
        sourceTab: 'Imported items',
        sourceRef: item.itemCode,
        details: 'No verified inward or outward transactions found in Purchase or Inventory sources.',
      });
    } else if (finalClosingStock != null && !hasPreOpeningPurchaseOnly) {
      stockStatus = 'Complete History';
      completeHistoryCount += 1;
    } else if (finalClosingStock != null && hasPreOpeningPurchaseOnly) {
      stockStatus = 'Complete FY26-27 Stock (Pre-Apr26 Outward Unavailable)';
      incompleteHistoryCount += 1;
      exceptions.push({
        exceptionType: 'INCOMPLETE_HISTORY',
        severity: 'INFO',
        itemCode: item.itemCode,
        itemName: item.itemName,
        sourceSheet: 'Purchase Master Sheet- FMS (2025-2026)',
        sourceTab: 'GRN',
        sourceRef: item.itemCode,
        details: 'FY 25-26 Inward GRNs present without FY 25-26 Outward logs; FY 26-27 running stock starts reliably from Apr-26 Opening Stock.',
      });
    } else {
      stockStatus = ctx.matchedInPurchase && !ctx.matchedInInventory
        ? 'Incomplete Stock History (Purchase Only — Not Matched in Inventory)'
        : 'Incomplete Stock History (Missing Opening Balance)';
      incompleteHistoryCount += 1;
      exceptions.push({
        exceptionType: 'INCOMPLETE_HISTORY',
        severity: 'WARNING',
        itemCode: item.itemCode,
        itemName: item.itemName,
        sourceSheet: 'All Sources',
        sourceTab: 'Reconciliation',
        sourceRef: item.itemCode,
        details: stockStatus,
      });
    }

    // Consumption rolling windows (using covered outward months up to endMonth)
    const m3Start = addMonths(endMonth, -2);
    const m6Start = addMonths(endMonth, -5);
    const m12Start = addMonths(endMonth, -11);

    const sumWindow = (startYm: string): number | null => {
      const inWin = coveredOutwardMonths.filter((x) => x.monthKey >= startYm && x.monthKey <= endMonth);
      if (inWin.length === 0) return null;
      return round4(inWin.reduce((s, x) => s + x.outward, 0));
    };

    const nonZeroOutwards = coveredOutwardMonths.map((x) => x.outward);
    const maxMonthly = nonZeroOutwards.length > 0 ? round4(Math.max(...nonZeroOutwards)) : null;
    const minMonthly = nonZeroOutwards.length > 0 ? round4(Math.min(...nonZeroOutwards)) : null;

    // Last inward, last outward, last purchase qty
    const inwardsSorted = datedTxns
      .filter((t) => t.txnType === 'INWARD')
      .sort((a, b) => (b.txnDate ?? '').localeCompare(a.txnDate ?? ''));
    const outwardsSorted = datedTxns
      .filter((t) => t.txnType === 'OUTWARD')
      .sort((a, b) => (b.txnDate ?? '').localeCompare(a.txnDate ?? ''));
    const lastInwardDate = inwardsSorted[0]?.txnDate ?? null;
    const lastPurchaseQty = inwardsSorted[0] ? round4(inwardsSorted[0].inwardQty) : null;
    const lastOutwardDate = outwardsSorted[0]?.txnDate ?? null;

    // Transparent suggested Min / Max / Reorder Level (no invented lead times)
    const leadDays = parseLeadTimeDays(item.leadTime);
    let sugMin: number | null = null;
    let sugMax: number | null = null;
    let sugReorder: number | null = null;
    let sugNote = 'Insufficient Outward Consumption History';

    if (avgMonthly != null && avgMonthly > 0) {
      sugMin = round2(avgMonthly * 1.0); // 1 month baseline safety stock
      if (leadDays != null && leadDays > 0) {
        const leadMonths = leadDays / 30;
        sugReorder = round2(sugMin + avgMonthly * leadMonths);
        sugMax = round2(sugReorder + avgMonthly * 1.0);
        sugNote = `Estimate based on ${coveredOutwardMonths.length}M avg outward (${round2(avgMonthly)}/mo) & Master Lead Time (${leadDays}d): Min=1M, Reorder=Min+${leadDays}d demand, Max=Reorder+1M`;
      } else {
        sugMax = round2(avgMonthly * 2.0);
        sugReorder = null; // Never invent lead time when master lead_time is blank
        sugNote = `Lead Time missing in Master Sheet; Min=1M (${round2(avgMonthly)}), Max=2M avg outward over ${coveredOutwardMonths.length} covered months`;
      }
    } else if (hasOutwardHistory) {
      sugNote = `Zero outward consumption recorded across ${coveredOutwardMonths.length} covered months`;
    }

    planningByCode.set(item.itemCodeNorm, {
      itemCodeNorm: item.itemCodeNorm,
      latestAvailableStock: latestStock != null ? round4(latestStock) : null,
      stockCompletenessStatus: stockStatus,
      avgMonthlyConsumption: avgMonthly,
      last3mConsumption: sumWindow(m3Start),
      last6mConsumption: sumWindow(m6Start),
      last12mConsumption: sumWindow(m12Start),
      maxMonthlyConsumption: maxMonthly,
      minMonthlyConsumption: minMonthly,
      lastInwardDate,
      lastOutwardDate,
      lastPurchaseQty,
      suggestedMinLevel: sugMin,
      suggestedMaxLevel: sugMax,
      suggestedReorderLevel: sugReorder,
      suggestionNote: sugNote,
    });
  }

  return {
    trends,
    planningByCode,
    exceptions,
    completeHistoryCount,
    incompleteHistoryCount,
  };
}
