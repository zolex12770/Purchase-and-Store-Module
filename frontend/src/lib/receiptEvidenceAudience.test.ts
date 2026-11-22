import { describe, it, expect } from 'vitest';
import {
  RECEIPT_EVIDENCE_OPTIONS, awaitingBadgeTip, awaitingBannerCopy, evidenceAsOf, nextActionPostedInErp, nextActionSheetOnly,
  receiptEvidenceOptions, type ReceiptEvidenceSummary,
} from './receiptEvidence';

/** Words a PO user who is not an administrator should not meet: the sheet, the sync and the repair tool. */
const TECHNICAL = /sheet|sync|Link store GRNs|Admin >|GRN tab|#\d/i;

const summary: ReceiptEvidenceSummary = {
  asOf: '2026-10-17T06:00:00.000Z', runId: 'r1', pending: { pos: 3, value: '100' },
  awaitingLink: { pos: 1, value: '10', receiptLines: 1, byReason: {} },
  sheetOnly: { pos: 1, value: '20', receiptLines: 2, jobId: 2780, asOf: '2026-10-17T06:13:00.116Z', laterRuns: 3 },
  noneRecorded: { pos: 1, value: '70' }, notInErp: { receiptLines: 0, poNos: 0 },
};

describe('receipt evidence for a user who is not an administrator', () => {
  it('offers the same filter values, in business words', () => {
    const business = receiptEvidenceOptions('business');
    expect(business.map((o) => o.value)).toEqual(RECEIPT_EVIDENCE_OPTIONS.map((o) => o.value));
    for (const o of business) {
      expect(`${o.label} ${o.hint}`, o.value).not.toMatch(TECHNICAL);
    }
    expect(business.find((o) => o.value === 'sheet_only')?.hint).toBe('Received in the store register; not yet entered in the ERP.');
    expect(receiptEvidenceOptions('admin')).toBe(RECEIPT_EVIDENCE_OPTIONS);
  });

  it('sends the sync clean-up to the administrator through System Health', () => {
    for (const next of [nextActionSheetOnly('business'), nextActionPostedInErp('business')]) {
      expect(next).not.toMatch(TECHNICAL);
      expect(next).toMatch(/Your administrator has been notified through System Health\.$/i);
    }
    expect(nextActionSheetOnly('admin')).toMatch(/resolve its sync issue in Admin > Google Sheets sync/);
  });

  it('names no repair tool on a closed order\'s held receipts', () => {
    const copy = awaitingBannerCopy('COMPLETED', 2, 'business');
    expect(`${copy.title} ${copy.text} ${copy.next}`).not.toMatch(TECHNICAL);
    expect(copy.text).toMatch(/nothing on it is counted as still to come/);
    expect(awaitingBadgeTip('COMPLETED', 1, 'business')).not.toMatch(TECHNICAL);
    expect(awaitingBannerCopy('OPEN', 1, 'business').next).not.toMatch(TECHNICAL);
  });

  it('says what the counts are as of without a run number', () => {
    const asOf = evidenceAsOf(summary, 'business');
    expect(asOf).toHaveLength(2);
    for (const part of asOf) expect(part).not.toMatch(TECHNICAL);
    expect(asOf[1]).toMatch(/^the store register as last read \(.*\); it has not been read in full since, so receipts posted since may still be listed$/);
    expect(evidenceAsOf(summary)[1]).toMatch(/sheet sync #2780/);
  });
});
