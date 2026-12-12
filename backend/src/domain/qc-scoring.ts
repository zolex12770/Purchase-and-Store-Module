/**
 * Verified business scoring formulas for New Inward Material Logbook (QC)
 * matching reference Google Sheet `New Inward Material Logbook(QC)` (gid=1560620628).
 *
 * Formulas preserved from verified sheet cells:
 * - Expected Delivery Date: explicit expected date else PO Date + 20 days.
 * - Delivery Delay Days: expectedDate - receivedDate (days; >= 0 on-time/early, < 0 late).
 * - OTD Achieved Score %:
 *     >= 0 days -> 100
 *     -5 .. -1  -> 80  (-6 < delay)
 *     -10 .. -6 -> 60  (-11 < delay)
 *     -20 .. -11 -> 40 (-21 < delay)
 *     <= -21    -> 20
 * - Pending Qty: MAX(0, PO Qty - Acceptable Qty) [0 when Acceptable >= PO Qty]
 * - Pending Qty %: (Pending Qty * 100) / PO Qty
 * - Quantity Achieved Score %:
 *     0%       -> 100
 *     < 10%    -> 80
 *     < 20%    -> 60
 *     < 30%    -> 40
 *     >= 30%   -> 20
 * - Rejection %: (Rejected Qty * 100) / Received Qty; PPM = (Rejected Qty * 1,000,000) / Received Qty
 * - Quality Achieved Score %:
 *     0%       -> 100
 *     < 6%     -> 80
 *     < 11%    -> 60
 *     < 20%    -> 40
 *     >= 20%   -> 20
 * - Overall Achieved Score %: ROUND((OTD + Qty + Quality) / 3)
 */

export interface TripScoreInput {
  tripNo: number;
  receivedDate: string | null; // YYYY-MM-DD
  receivedQty: number;
  acceptedQty: number;
  rejectedQty: number;
  holdQty?: number;
  expectedDeliveryDate: string | null;
  poDate: string | null;
  poQty: number;
}

export interface ComputedTripScore {
  tripNo: number;
  expectedDeliveryDate: string | null;
  deliveryDelayDays: number | null;
  otdScorePct: number | null;
  cumReceivedQty: number;
  cumAcceptedQty: number;
  pendingAfterTripQty: number;
  pendingAfterTripPct: number | null;
  qtyScorePct: number | null;
  rejectedPpm: number | null;
  rejectionPct: number | null;
  qualityScorePct: number | null;
  overallScorePct: number | null;
  monthCode: string;
}

export interface ComputedCumulativeScore {
  expectedDeliveryDate: string | null;
  totalQtyReceivedDate: string | null;
  deliveryDelayDays: number | null;
  otdScorePct: number | null;
  totalReceivedQty: number;
  rejectedReworkQty: number;
  holdQty: number;
  acceptableQty: number;
  pendingQty: number;
  pendingQtyPct: number | null;
  qtyScorePct: number | null;
  rejectedPpm: number | null;
  rejectionPct: number | null;
  qualityScorePct: number | null;
  overallScorePct: number | null;
  monthCode: string;
}

const MS_PER_DAY = 86_400_000;

export function parseIsoDate(raw: string | null | undefined): Date | null {
  if (!raw) return null;
  const s = String(raw).trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

export function formatIsoDate(d: Date | null): string | null {
  if (!d || Number.isNaN(d.getTime())) return null;
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function addDaysIso(iso: string | null, days: number): string | null {
  const d = parseIsoDate(iso);
  if (!d) return null;
  return formatIsoDate(new Date(d.getTime() + days * MS_PER_DAY));
}

export function diffDaysIso(aIso: string | null, bIso: string | null): number | null {
  const a = parseIsoDate(aIso);
  const b = parseIsoDate(bIso);
  if (!a || !b) return null;
  return Math.round((a.getTime() - b.getTime()) / MS_PER_DAY);
}

export function monthCodeOf(iso: string | null): string {
  const d = parseIsoDate(iso);
  if (!d) return '';
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function computeOtdScorePct(delayDays: number | null): number | null {
  if (delayDays === null || !Number.isFinite(delayDays)) return null;
  if (delayDays >= 0) return 100;
  if (delayDays > -6) return 80;
  if (delayDays > -11) return 60;
  if (delayDays > -21) return 40;
  return 20;
}

export function computeQtyScorePct(poQty: number, pendingQtyPct: number | null): number | null {
  if (poQty <= 0 || pendingQtyPct === null || !Number.isFinite(pendingQtyPct)) return null;
  if (pendingQtyPct <= 0) return 100;
  if (pendingQtyPct < 10) return 80;
  if (pendingQtyPct < 20) return 60;
  if (pendingQtyPct < 30) return 40;
  return 20;
}

export function computeQualityScorePct(rejectionPct: number | null): number | null {
  if (rejectionPct === null || !Number.isFinite(rejectionPct)) return null;
  if (rejectionPct <= 0) return 100;
  if (rejectionPct < 6) return 80;
  if (rejectionPct < 11) return 60;
  if (rejectionPct < 20) return 40;
  return 20;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Scores a chronological list of receipt trips individually WITHOUT letting later
 * trips overwrite earlier trips' OTD, Qty, Quality, or Overall scores.
 */
export function scoreLogbookTrips(
  poQty: number,
  poDate: string | null,
  explicitExpectedDate: string | null,
  trips: readonly TripScoreInput[],
): { tripScores: ComputedTripScore[]; cumulative: ComputedCumulativeScore } {
  const expectedDate = explicitExpectedDate || addDaysIso(poDate, 20);
  const sorted = [...trips].sort((a, b) => a.tripNo - b.tripNo);

  let cumReceived = 0;
  let cumAccepted = 0;
  let totalRejected = 0;
  let totalHold = 0;
  let maxReceivedDate: string | null = null;

  const tripScores: ComputedTripScore[] = sorted.map((t) => {
    const tExpected = t.expectedDeliveryDate || expectedDate;
    const delayDays = diffDaysIso(tExpected, t.receivedDate);
    const otdScore = computeOtdScorePct(delayDays);

    cumReceived += Number(t.receivedQty || 0);
    const tripAccepted = Number(t.acceptedQty ?? Math.max(0, t.receivedQty - (t.rejectedQty || 0) - (t.holdQty || 0)));
    cumAccepted += tripAccepted;
    totalRejected += Number(t.rejectedQty || 0);
    totalHold += Number(t.holdQty || 0);

    if (t.receivedDate && (!maxReceivedDate || t.receivedDate > maxReceivedDate)) {
      maxReceivedDate = t.receivedDate;
    }

    const pendingAfter = poQty > 0 ? Math.max(0, round2(poQty - cumAccepted)) : 0;
    const pendingAfterPct = poQty > 0 ? round2((pendingAfter * 100) / poQty) : 0;
    const qtyScore = t.receivedQty > 0 && poQty > 0 ? computeQtyScorePct(poQty, pendingAfterPct) : null;

    const tripRejPct = t.receivedQty > 0 ? round2(((t.rejectedQty || 0) * 100) / t.receivedQty) : null;
    const tripPpm = t.receivedQty > 0 ? Math.round(((t.rejectedQty || 0) * 1_000_000) / t.receivedQty) : null;
    const qualScore = computeQualityScorePct(tripRejPct);

    const parts = [otdScore, qtyScore, qualScore].filter((v): v is number => v !== null);
    const overall = parts.length > 0 ? Math.round(parts.reduce((a, b) => a + b, 0) / parts.length) : null;

    return {
      tripNo: t.tripNo,
      expectedDeliveryDate: tExpected,
      deliveryDelayDays: delayDays,
      otdScorePct: otdScore,
      cumReceivedQty: round2(cumReceived),
      cumAcceptedQty: round2(cumAccepted),
      pendingAfterTripQty: pendingAfter,
      pendingAfterTripPct: poQty > 0 ? pendingAfterPct : null,
      qtyScorePct: qtyScore,
      rejectedPpm: tripPpm,
      rejectionPct: tripRejPct,
      qualityScorePct: qualScore,
      overallScorePct: overall,
      monthCode: monthCodeOf(t.receivedDate),
    };
  });

  const cumDelay = diffDaysIso(expectedDate, maxReceivedDate);
  const cumOtd = computeOtdScorePct(cumDelay);
  const cumAcceptable = Math.max(0, round2(cumAccepted));
  const cumPending = poQty > 0 ? Math.max(0, round2(poQty - cumAcceptable)) : 0;
  const cumPendingPct = poQty > 0 && cumReceived > 0 ? round2((cumPending * 100) / poQty) : null;
  const cumQtyScore = cumReceived > 0 && poQty > 0 ? computeQtyScorePct(poQty, cumPendingPct) : null;
  const cumRejPct = cumReceived > 0 ? round2((totalRejected * 100) / cumReceived) : null;
  const cumPpm = cumReceived > 0 ? Math.round((totalRejected * 1_000_000) / cumReceived) : null;
  const cumQualScore = cumReceived > 0 ? computeQualityScorePct(cumRejPct) : null;
  const cumParts = [cumOtd, cumQtyScore, cumQualScore].filter((v): v is number => v !== null);
  const cumOverall = cumParts.length > 0 ? Math.round(cumParts.reduce((a, b) => a + b, 0) / cumParts.length) : null;

  return {
    tripScores,
    cumulative: {
      expectedDeliveryDate: expectedDate,
      totalQtyReceivedDate: maxReceivedDate,
      deliveryDelayDays: cumDelay,
      otdScorePct: cumOtd,
      totalReceivedQty: round2(cumReceived),
      rejectedReworkQty: round2(totalRejected),
      holdQty: round2(totalHold),
      acceptableQty: cumAcceptable,
      pendingQty: cumPending,
      pendingQtyPct: cumPendingPct,
      qtyScorePct: cumQtyScore,
      rejectedPpm: cumPpm,
      rejectionPct: cumRejPct,
      qualityScorePct: cumQualScore,
      overallScorePct: cumOverall,
      monthCode: monthCodeOf(maxReceivedDate),
    },
  };
}
