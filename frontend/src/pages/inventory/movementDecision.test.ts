import { describe, it, expect } from 'vitest';
import { ApiError } from '../../lib/api';
import {
  ageSource, historyAction, awaitsScrapApproval, approvalNote, initialDecisionForm, decisionRequest,
  scrapVerdictBody, exportPath, importCommitBody, importOutcome, importProblems, type DecisionRowFields,
} from './movementDecision';

const row = (over: Partial<DecisionRowFields> = {}): DecisionRowFields => ({
  item_code: 'BE6001ZZ', category: 'GENERAL', live_stock_qty: '40.0000', decision_status: 'PENDING',
  review_week: '', plan_date: null, actual_decision_date: null, linked_so_no: '', booked_qty: '0.0000', remarks: '',
  approval_status: 'NOT_REQUIRED', approved_by_name: null, approved_at: null, decision_updated_at: null,
  ...over,
});

describe('the decision form (2026-10-28: a pending item opened as Keep in Stock)', () => {
  it('starts a pending item with no decision chosen and no reason, the actual date today', () => {
    const form = initialDecisionForm(row(), '2026-11-23');
    expect(form.decision).toBe('');
    expect(form.reason).toBe('');
    expect(form.actualDate).toBe('2026-11-23');
    expect(form.bookedQty).toBe('');
  });

  it('starts a decided item from its saved values', () => {
    const form = initialDecisionForm(row({
      decision_status: 'BOOKED_IN_ORDER', linked_so_no: 'SO/0683/26-27', booked_qty: '10.0000',
      plan_date: '2026-12-01', actual_decision_date: '2026-11-20', review_week: 'W47', remarks: 'Export order',
    }), '2026-11-23');
    expect(form).toMatchObject({
      decision: 'BOOKED_IN_ORDER', linkedSo: 'SO/0683/26-27', bookedQty: '10', planDate: '2026-12-01',
      actualDate: '2026-11-20', reviewWeek: 'W47', remarks: 'Export order', reason: '',
    });
  });

  it('is not sent without a decision or the user’s own reason', () => {
    const blank = initialDecisionForm(row(), '2026-11-23');
    expect(decisionRequest(blank, row())).toEqual({ error: 'Choose a decision.' });
    expect('error' in decisionRequest({ ...blank, decision: 'KEEP_IN_STOCK', reason: '   ' }, row())).toBe(true);
  });

  it('sends no owner name and no approval: the server sets both', () => {
    const r = decisionRequest({ ...initialDecisionForm(row(), '2026-11-23'), decision: 'SCRAP_PROPOSAL', reason: ' Rusted ' }, row());
    expect('body' in r && r.body).toEqual({
      category: 'GENERAL', decisionStatus: 'SCRAP_PROPOSAL', reviewWeek: '', planDate: null, actualDecisionDate: '2026-11-23',
      linkedSoNo: '', bookedQty: 0, remarks: '', reason: 'Rusted',
    });
    if ('body' in r) {
      expect(r.body).not.toHaveProperty('decisionOwnerName');
      expect(r.body).not.toHaveProperty('approvalStatus');
    }
  });

  it('applies the booking rules the server applies', () => {
    const form = { ...initialDecisionForm(row(), '2026-11-23'), decision: 'BOOKED_IN_ORDER' as const, reason: 'Order' };
    expect(decisionRequest(form, row())).toEqual({ error: 'Booked in Open Order needs the Sales Order No. the stock is booked against.' });
    expect(decisionRequest({ ...form, linkedSo: 'SO/1' }, row())).toEqual({ error: 'Booked in Open Order needs a booked quantity above zero.' });
    expect(decisionRequest({ ...form, linkedSo: 'SO/1', bookedQty: '41' }, row())).toEqual({ error: 'The booked quantity (41) is more than the live stock (40).' });
    const ok = decisionRequest({ ...form, linkedSo: ' SO/1 ', bookedQty: '40' }, row());
    expect('body' in ok && ok.body).toMatchObject({ linkedSoNo: 'SO/1', bookedQty: 40 });
  });

  // 2026-11-23: the Sales Order No. and quantity are hidden once the decision moves away from Booked,
  // but what they still held was sent, so the item went on counting as booked.
  it('sends no booking for a decision changed away from Booked in Open Order', () => {
    const booked = row({ decision_status: 'BOOKED_IN_ORDER', linked_so_no: 'SO/0683/26-27', booked_qty: '10.0000' });
    const form = initialDecisionForm(booked, '2026-11-23');
    expect(form).toMatchObject({ linkedSo: 'SO/0683/26-27', bookedQty: '10' });
    for (const decision of ['KEEP_IN_STOCK', 'CONSUME_TRANSFER', 'SCRAP_PROPOSAL', 'REVIEW_REQUIRED'] as const) {
      const r = decisionRequest({ ...form, decision, reason: 'Order cancelled' }, booked);
      expect('body' in r && r.body, decision).toMatchObject({ decisionStatus: decision, linkedSoNo: '', bookedQty: 0 });
    }
    // Back to Booked, the booking the form still holds is sent again.
    const again = decisionRequest({ ...form, decision: 'BOOKED_IN_ORDER', reason: 'Order confirmed' }, booked);
    expect('body' in again && again.body).toMatchObject({ linkedSoNo: 'SO/0683/26-27', bookedQty: 10 });
  });
});

describe('words for what the server keeps as codes', () => {
  it('says where an item’s age comes from (the badge read "Unverified (Sheet)")', () => {
    expect(ageSource('SOURCE_UNVERIFIED').label).toBe('Age from the stock sheet');
    expect(ageSource('LEDGER_VERIFIED').label).toBe('Age from stock entries');
    expect(ageSource('NO_HISTORY').label).toBe('No movement recorded');
    expect(ageSource(undefined).label).toBe('No movement recorded');
  });

  it('names each history entry’s action', () => {
    expect(historyAction('IMPORT')).toBe('Imported from a file');
    expect(historyAction('REJECT')).toBe('Scrap proposal rejected');
    expect(historyAction('SOMETHING_NEW')).toBe('Something new');
  });

  it('shows the approval of a scrap proposal only, and offers Approve and Reject only while it waits', () => {
    expect(approvalNote(row({ decision_status: 'KEEP_IN_STOCK', approval_status: 'APPROVED' }))).toBeNull();
    expect(approvalNote(row({ decision_status: 'SCRAP_PROPOSAL', approval_status: 'PENDING' }))!.label).toBe('Waiting for System Admin approval');
    expect(approvalNote(row({
      decision_status: 'SCRAP_PROPOSAL', approval_status: 'REJECTED', approved_by_name: 'A. Admin', approved_at: '2026-11-20',
    }))).toEqual({ label: 'Rejected by A. Admin on 20 Nov 2026', tone: 'danger' });
    expect(awaitsScrapApproval(row({ decision_status: 'SCRAP_PROPOSAL', approval_status: 'PENDING' }))).toBe(true);
    expect(awaitsScrapApproval(row({ decision_status: 'SCRAP_PROPOSAL', approval_status: 'APPROVED' }))).toBe(false);
    expect(awaitsScrapApproval(row({ decision_status: 'REVIEW_REQUIRED', approval_status: 'PENDING' }))).toBe(false);
  });
});

describe('the verdict, the export and the import requests', () => {
  it('decides a scrap proposal against the version the list showed', () => {
    expect(scrapVerdictBody(row({ decision_updated_at: '2026-11-23T04:00:00.000Z' }), ' Committee minute 14 ')).toEqual({
      category: 'GENERAL', reason: 'Committee minute 14', decisionUpdatedAt: '2026-11-23T04:00:00.000Z',
    });
    expect(scrapVerdictBody(row(), '')).toEqual({ category: 'GENERAL', reason: '' });
  });

  it('exports through an API path with the filters, the format and the preset (not window.open)', () => {
    expect(exportPath('?category=RM&search=BE%2F1&page=1', 'csv', 'FILTERED'))
      .toBe('/inventory/movement-decisions/export?category=RM&search=BE%2F1&page=1&format=csv&preset=FILTERED');
    expect(exportPath('', 'xlsx', 'SCRAP_PROPOSALS')).toBe('/inventory/movement-decisions/export?format=xlsx&preset=SCRAP_PROPOSALS');
  });

  it('commits every row the preview checked (the screen sent the first 50), with its fingerprint and the typed reason', () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({ rowNumber: i + 2, itemCode: `C${i}` }));
    const body = importCommitBody({ rows, fingerprint: 'f'.repeat(64) }, '  Monthly review ');
    expect(body.rows).toHaveLength(120);
    expect(body).toMatchObject({ fingerprint: 'f'.repeat(64), reason: 'Monthly review' });
  });

  it('reports what the import did from the server’s counts, and the rows a refusal names', () => {
    expect(importOutcome({ committedCount: 1, unchangedCount: 0, skippedCount: 0, skipped: [] }))
      .toBe('1 decision saved. Live stock was not changed.');
    expect(importOutcome({ committedCount: 3, unchangedCount: 2, skippedCount: 2, skipped: [] }))
      .toBe('3 decisions saved; 2 rows left out (item not linked to a purchase item). Live stock was not changed.');
    const refused = new ApiError(422, 'VALIDATION_ERROR', '2 rows no longer pass the checks', [
      { field: 'row 7', message: 'Row 7 (BE6001ZZ): Booked in Open Order needs the Sales Order No.' },
      { field: 'row 9', message: 'Row 9 (BE6002ZZ): Item BE6002ZZ is in more than one category (FG, RM).' },
    ]);
    expect(importProblems(refused)).toHaveLength(2);
    expect(importProblems(new ApiError(409, 'CONFLICT', 'The decision on row 3 was changed after the preview'))).toEqual([
      'The decision on row 3 was changed after the preview',
    ]);
    expect(importProblems(new Error('offline'))).toEqual([]);
  });
});
