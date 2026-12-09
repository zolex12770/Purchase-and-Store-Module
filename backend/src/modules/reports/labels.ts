/**
 * Words for the codes the registers' status columns carry, shared by the screen (sent once
 * with the catalog), the Excel copy and the PDF. A code not listed reads in sentence case.
 */
import { statusLabel } from '../../domain/status.js';

export const STATUS_WORDS: Record<string, string> = {
  // Documents
  DRAFT: 'Draft',
  PENDING_APPROVAL: 'Pending Approval',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  RETURNED: 'Returned',
  CANCELLED: 'Cancelled',
  CLOSED: 'Closed',
  OPEN: 'Open',
  PARTIALLY_RECEIVED: 'Partially Received',
  COMPLETED: 'Completed',
  SHORT_CLOSED: 'Short Closed',
  POSTED: 'Posted',
  REVERSED: 'Reversed',
  ISSUED: 'Issued',
  PARTIALLY_ISSUED: 'Partially Issued',
  FULLY_ISSUED: 'Fully Issued',
  // Indent / PO / requisition lines
  PARTIALLY_ORDERED: 'Partially Ordered',
  FULLY_ORDERED: 'Fully Ordered',
  AWAITING_RECEIPT: 'Awaiting Receipt',
  PENDING: 'Pending Issue',
  NOT_APPROVED: 'Not Approved',
  // QC
  NOT_APPLICABLE: 'No QC Needed',
  PENDING_QC: 'Awaiting Inspection',
  QC_IN_PROGRESS: 'Under Testing',
  ON_HOLD: 'On Hold',
  QC_PASSED: 'QC Passed',
  ACCEPTED_WITH_DEVIATION: 'Accepted with Deviation',
  QC_FAILED: 'QC Failed',
  // Stock
  CRITICAL: 'Critical',
  BELOW_REORDER: 'Below Reorder',
  EXCESS: 'Excess',
  NORMAL: 'Normal',
  NEGATIVE_STOCK: 'Negative Stock',
  ZERO_STOCK: 'Zero Stock',
  BELOW_MINIMUM: 'Below Minimum',
  AT_OR_BELOW_REORDER: 'At / Below Reorder',
  FAST_MOVING: 'Fast Moving',
  SLOW_MOVING: 'Slow Moving',
  NON_MOVING: 'Not Moving',
  // Ledger movements
  GRN_INWARD: 'GRN Inward',
  GRN_REVERSAL: 'GRN Reversal',
  REQUISITION_ISSUE: 'Requisition Issue',
  REQUISITION_REVERSAL: 'Requisition Issue Reversal',
  DIRECT_ISSUE: 'Direct Issue',
  DIRECT_ISSUE_REVERSAL: 'Direct Issue Reversal',
  STOCK_ADJUSTMENT: 'Stock Adjustment',
  STOCK_ADJUSTMENT_REVERSAL: 'Stock Adjustment Reversal',
  INVENTORY_IN: 'Inventory Inward',
  INVENTORY_OUT: 'Inventory Outward',
  INVENTORY_ADJUST: 'Inventory Adjustment',
  INVENTORY_REVERSAL: 'Inventory Reversal',
  SHEET_SYNC: 'Sheet Sync Correction',
  STOCK_ALIGNMENT: 'Stock Alignment',
  // Requisition queue, FIFO audit
  AWAITING_HOD: 'Awaiting HOD Approval',
  AWAITING_ISSUE: 'Awaiting Store Issue',
  FIFO_FOLLOWED: 'Oldest Lot Used',
  OLDER_LOT_AVAILABLE: 'Older Lot Had Stock',
  UNKNOWN_LOT: 'MLN Not Found',
  // Job work
  OVERDUE: 'Overdue',
  WITHIN_LIMIT: 'Within Limit',
  EXCEEDED: 'Past Limit',
  APPROACHING: 'Near Limit',
  FULLY_RETURNED: 'Fully Returned',
  CLOSED_WITH_SHORTFALL: 'Closed with Shortfall',
  CLOSE: 'Closed',
};

export function statusText(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  const s = String(value);
  const key = s.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (STATUS_WORDS[key]) return STATUS_WORDS[key];
  const known = statusLabel(key);
  if (known !== key) return known;
  if (/^[A-Z0-9_]+$/.test(s)) return s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, ' ');
  return s;
}
