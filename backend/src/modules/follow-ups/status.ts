/**
 * Pure domain calculation for Purchase Follow-up dates, reminders, and statuses.
 *
 * Reminder rule:
 *   Expected Delivery Date = PO Date + Supplier/Item Lead Time (or explicit delivery date)
 *   Reminder triggers ~4 days before Current Target Delivery Date expires.
 */

export const FOLLOWUP_REMINDER_WINDOW_DAYS = 4;

export type FollowUpStatus =
  | 'DUE_FOR_FOLLOWUP'
  | 'FOLLOWUP_TODAY'
  | 'DELIVERY_DUE'
  | 'OVERDUE'
  | 'PARTIALLY_RECEIVED'
  | 'FULLY_RECEIVED'
  | 'SCHEDULED'
  | 'NO_TARGET_DATE';

export const FOLLOWUP_STATUS_LABELS: Record<FollowUpStatus, string> = {
  DUE_FOR_FOLLOWUP: 'Due for Follow-up (4 days remaining)',
  FOLLOWUP_TODAY: 'Follow-up Today',
  DELIVERY_DUE: 'Delivery Due',
  OVERDUE: 'Overdue',
  PARTIALLY_RECEIVED: 'Partially Received',
  FULLY_RECEIVED: 'Fully Received / Closed',
  SCHEDULED: 'Scheduled',
  NO_TARGET_DATE: 'No Target Date',
};

/** ISO date YYYY-MM-DD + integer days (UTC calendar math, timezone-safe for date-only values). */
export function addCalendarDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + days));
  return dt.toISOString().slice(0, 10);
}

/** Calendar day difference `a - b` in integer days for YYYY-MM-DD strings. */
export function diffCalendarDays(aIso: string, bIso: string): number {
  const toUtcMs = (iso: string) => {
    const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
    return Date.UTC(y!, m! - 1, d!);
  };
  return Math.round((toUtcMs(aIso) - toUtcMs(bIso)) / 86_400_000);
}

export interface ComputeFollowUpInput {
  today: string;
  poDate: string;
  poStatus: string;
  isClosed: boolean;
  poQty: number;
  receivedQty: number;
  pendingQty: number;
  leadTimeDays: number | null;
  explicitLineDueDate: string | null;
  explicitPoDueDate: string | null;
  storedOriginalExpectedDate: string | null;
  storedCurrentTargetDate: string | null;
  nextFollowupDate: string | null;
}

export interface ComputedFollowUpState {
  originalExpectedDate: string | null;
  currentTargetDate: string | null;
  reminderDate: string | null;
  daysRemaining: number | null;
  followupStatus: FollowUpStatus;
  followupStatusLabel: string;
  isPartiallyReceived: boolean;
  isAlertEligible: boolean;
}

export function computeFollowUpState(input: ComputeFollowUpInput): ComputedFollowUpState {
  const isCancelled = input.poStatus === 'CANCELLED' || input.poStatus === 'SHORT_CLOSED';
  const isCompleted = input.poStatus === 'COMPLETED' || input.isClosed || input.pendingQty <= 0;
  const isOpen = !isCancelled && !isCompleted;
  const isPartiallyReceived = isOpen && input.receivedQty > 0 && input.pendingQty > 0;

  const computedFromLeadTime = input.leadTimeDays != null && input.leadTimeDays >= 0
    ? addCalendarDays(input.poDate, input.leadTimeDays)
    : null;

  // Original expected date preserves supplier lead-time expectation, else PO/line expected date.
  const originalExpectedDate =
    input.storedOriginalExpectedDate
    ?? input.explicitLineDueDate
    ?? input.explicitPoDueDate
    ?? computedFromLeadTime;

  const currentTargetDate = input.storedCurrentTargetDate ?? originalExpectedDate;
  const reminderDate = currentTargetDate ? addCalendarDays(currentTargetDate, -FOLLOWUP_REMINDER_WINDOW_DAYS) : null;
  const daysRemaining = currentTargetDate ? diffCalendarDays(currentTargetDate, input.today) : null;

  let followupStatus: FollowUpStatus;
  if (!isOpen) {
    followupStatus = 'FULLY_RECEIVED';
  } else if (currentTargetDate && daysRemaining !== null) {
    if (daysRemaining < 0) {
      followupStatus = 'OVERDUE';
    } else if (daysRemaining === 0) {
      followupStatus = 'DELIVERY_DUE';
    } else if (
      daysRemaining === FOLLOWUP_REMINDER_WINDOW_DAYS
      || (input.nextFollowupDate != null && input.nextFollowupDate <= input.today)
    ) {
      followupStatus = 'FOLLOWUP_TODAY';
    } else if (daysRemaining > 0 && daysRemaining < FOLLOWUP_REMINDER_WINDOW_DAYS) {
      followupStatus = 'DUE_FOR_FOLLOWUP';
    } else if (isPartiallyReceived) {
      followupStatus = 'PARTIALLY_RECEIVED';
    } else {
      followupStatus = 'SCHEDULED';
    }
  } else if (input.nextFollowupDate && input.nextFollowupDate <= input.today) {
    followupStatus = 'FOLLOWUP_TODAY';
  } else if (isPartiallyReceived) {
    followupStatus = 'PARTIALLY_RECEIVED';
  } else {
    followupStatus = 'NO_TARGET_DATE';
  }

  const followupStatusLabel =
    followupStatus === 'DUE_FOR_FOLLOWUP' && daysRemaining !== null
      ? `Due for Follow-up (${daysRemaining} day${daysRemaining === 1 ? '' : 's'} remaining)`
      : followupStatus === 'FOLLOWUP_TODAY' && daysRemaining === FOLLOWUP_REMINDER_WINDOW_DAYS
        ? 'Follow-up Today (4 days remaining)'
        : FOLLOWUP_STATUS_LABELS[followupStatus];

  const isAlertEligible =
    isOpen && (
      followupStatus === 'DUE_FOR_FOLLOWUP'
      || followupStatus === 'FOLLOWUP_TODAY'
      || followupStatus === 'DELIVERY_DUE'
      || followupStatus === 'OVERDUE'
    );

  return {
    originalExpectedDate,
    currentTargetDate,
    reminderDate,
    daysRemaining,
    followupStatus,
    followupStatusLabel,
    isPartiallyReceived,
    isAlertEligible,
  };
}
