import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import {
  STAGE_LABEL, grnStages, indentReceiptPoIds, indentStages, poReceiptPoIds, poStages, requisitionStages,
  type GrnFlowInput, type IndentFlowInput, type PoFlowInput, type ReceiptQc, type RequisitionFlowInput,
  type WorkflowStage,
} from './workflowStages';
import { WorkflowTracker } from '../components/WorkflowTracker';

/* ── Helpers ─────────────────────────────────────────────────────────────── */

const PURCHASE = ['indent', 'hod', 'pending-po', 'po', 'grn', 'qc', 'stock'];
const ISSUE = ['requisition', 'hod', 'store-issue', 'stock-updated', 'completed'];

/** What holds for every list a builder returns. */
function checked(stages: WorkflowStage[], keys: string[]): WorkflowStage[] {
  expect(stages.map((s) => s.key)).toEqual(keys);
  for (const s of stages) {
    expect(s.label).toBe(STAGE_LABEL[s.key as keyof typeof STAGE_LABEL]);
    for (const field of ['owner', 'detail', 'stateLabel', 'to', 'toLabel'] as const) {
      if (field in s) expect(String(s[field]).trim()).not.toBe('');
    }
    if (s.to) expect(s.to).toMatch(/^\/(indents|purchase-orders|grn)\/\d+$/);
  }
  const stop = stages.findIndex((s) => s.state === 'stopped');
  if (stop >= 0) {
    expect(stages.filter((s) => s.state === 'stopped')).toHaveLength(1);
    for (const s of stages.slice(stop + 1)) expect(['skipped', 'done']).toContain(s.state);
  }
  return stages;
}
const by = (stages: WorkflowStage[]) => Object.fromEntries(stages.map((s) => [s.key, s])) as Record<string, WorkflowStage>;
const states = (stages: WorkflowStage[]) => stages.map((s) => s.state);

/* ── Purchase Indent ─────────────────────────────────────────────────────── */

const indent = (over: Partial<IndentFlowInput> = {}): IndentFlowInput => ({
  id: 41,
  status: 'APPROVED',
  indent_date: '2026-12-01',
  department_name: 'Production',
  requested_by_name: 'Ravi Kumar',
  approved_by_name: 'Anita Rao',
  approved_at: '2026-12-02',
  submitted_at: '2026-12-01',
  line_count: 3,
  total_ordered_qty: '0',
  eligible_line_count: 0,
  pending_hod_line_count: 0,
  approved_line_count: 3,
  rejected_line_count: 0,
  lines: [],
  approvals: [],
  linkedPurchaseOrders: [],
  ...over,
});
const po = (id: number, status: string, supplier = 'Acme Metals') => ({ po_id: id, po_no: `P/${id}`, status, supplier_name: supplier });
const receipt = (id: number, qc: string, date = '2026-12-03'): ReceiptQc => ({ id, grn_no: `G/${id}`, grn_date: date, status: 'POSTED', qc_status: qc });

describe('indentStages', () => {
  it('a draft waits for its requester to submit it', () => {
    const s = checked(indentStages(indent({ status: 'DRAFT', approved_by_name: null, approved_at: null, submitted_at: null, approved_line_count: 0 })), PURCHASE);
    expect(states(s)).toEqual(['current', 'pending', 'pending', 'pending', 'pending', 'pending', 'pending']);
    expect(s[0]).toMatchObject({ owner: 'Ravi Kumar', detail: 'Draft: not yet submitted for approval' });
    expect(by(s).hod.owner).toBe('HOD of Production');
  });

  it('a submitted indent waits for the HOD of its department', () => {
    const s = checked(indentStages(indent({ status: 'PENDING_APPROVAL', approved_at: null, pending_hod_line_count: 3, approved_line_count: 0 })), PURCHASE);
    expect(states(s)).toEqual(['done', 'current', 'pending', 'pending', 'pending', 'pending', 'pending']);
    expect(s[0]!.detail).toBe('Raised 1 Dec 2026');
    expect(by(s).hod).toMatchObject({ owner: 'HOD of Production', detail: 'Waiting for HOD approval' });
  });

  it('counts the lines still with the HOD once some are decided', () => {
    const s = indentStages(indent({ status: 'PENDING_APPROVAL', pending_hod_line_count: 2, approved_line_count: 1 }));
    expect(by(s).hod.detail).toBe('2 of 3 lines waiting for HOD approval');
  });

  it('a rejected indent stops at the HOD; nothing after it applies', () => {
    const s = checked(indentStages(indent({ status: 'REJECTED', rejected_by_name: 'Anita Rao', rejected_at: '2026-12-02', approved_line_count: 0 })), PURCHASE);
    expect(states(s)).toEqual(['done', 'stopped', 'skipped', 'skipped', 'skipped', 'skipped', 'skipped']);
    expect(by(s).hod).toMatchObject({ stateLabel: 'Rejected', owner: 'Anita Rao', detail: 'Rejected 2 Dec 2026' });
    expect(by(s)['pending-po']).toEqual({ key: 'pending-po', label: 'Pending for PO', state: 'skipped' });
  });

  it('a cancelled indent stops where it was cancelled, by its history', () => {
    const fromDraft = indentStages(indent({ status: 'CANCELLED', approved_at: null, submitted_at: null, approvals: [{ from_status: 'DRAFT', to_status: 'CANCELLED' }] }));
    expect(states(checked(fromDraft, PURCHASE))).toEqual(['stopped', 'skipped', 'skipped', 'skipped', 'skipped', 'skipped', 'skipped']);
    expect(fromDraft[0]!.stateLabel).toBe('Cancelled');

    const fromApproved = indentStages(indent({
      status: 'CANCELLED',
      approvals: [
        { from_status: 'DRAFT', to_status: 'PENDING_APPROVAL' },
        { from_status: 'PENDING_APPROVAL', to_status: 'APPROVED' },
        { from_status: 'APPROVED', to_status: 'CANCELLED' },
      ],
    }));
    expect(states(checked(fromApproved, PURCHASE))).toEqual(['done', 'done', 'stopped', 'skipped', 'skipped', 'skipped', 'skipped']);
    expect(by(fromApproved)['pending-po'].detail).toBe('Cancelled before it was ordered');
  });

  it('an approved indent with lines to order waits for the purchase team', () => {
    const s = checked(indentStages(indent({ eligible_line_count: 2 })), PURCHASE);
    expect(states(s)).toEqual(['done', 'done', 'current', 'pending', 'pending', 'pending', 'pending']);
    expect(by(s).hod).toMatchObject({ owner: 'Anita Rao', detail: 'Approved 2 Dec 2026' });
    expect(by(s)['pending-po']).toMatchObject({ owner: 'Purchase team', detail: '2 lines ready for a purchase order' });
  });

  it('lines still with the HOD and lines ready to order are both current', () => {
    const s = indentStages(indent({ pending_hod_line_count: 1, approved_line_count: 1, rejected_line_count: 1, eligible_line_count: 1 }));
    expect(by(s).hod).toMatchObject({ state: 'current', detail: '1 line still waiting for HOD approval' });
    expect(by(s)['pending-po'].state).toBe('current');
  });

  it('a draft purchase order is the next step, and links to it', () => {
    const s = checked(indentStages(indent({ total_ordered_qty: '10', linkedPurchaseOrders: [po(7, 'DRAFT')] })), PURCHASE);
    expect(by(s)['pending-po']).toMatchObject({ state: 'done', detail: 'All approved quantity ordered' });
    expect(by(s).po).toMatchObject({ state: 'current', detail: 'P/7 is a draft: waiting to be issued', to: '/purchase-orders/7', toLabel: 'PO P/7' });
    expect(by(s).grn.state).toBe('pending');
  });

  it('an issued order waits for its supplier', () => {
    const s = checked(indentStages(indent({ total_ordered_qty: '10', closed_line_count: 1, linkedPurchaseOrders: [po(7, 'OPEN'), po(6, 'CANCELLED')] })), PURCHASE);
    expect(states(s)).toEqual(['done', 'done', 'done', 'done', 'current', 'pending', 'pending']);
    expect(by(s)['pending-po'].detail).toBe('Ordered; 1 line short-closed');
    expect(by(s).po).toMatchObject({ detail: 'P/7 · Acme Metals', to: '/purchase-orders/7' });
    expect(by(s).grn).toMatchObject({ owner: 'Store', detail: 'Waiting for material from Acme Metals' });
    expect(indentReceiptPoIds(indent({ linkedPurchaseOrders: [po(7, 'OPEN')] }))).toEqual([]);
  });

  it('says it is checking QC while the receipts load, and when they cannot be shown', () => {
    const ordered = indent({ total_ordered_qty: '10', linkedPurchaseOrders: [po(7, 'PARTIALLY_RECEIVED')] });
    const loading = by(indentStages(ordered, null));
    expect(loading.grn).toMatchObject({ state: 'current', detail: 'Partly received' });
    expect(loading.qc).toMatchObject({ state: 'pending', stateLabel: 'Checking…' });
    const hidden = by(indentStages(ordered, undefined));
    expect(hidden.qc).toMatchObject({ state: 'pending', stateLabel: 'Not shown here', detail: 'Shown on each GRN' });
    expect(hidden.stock.stateLabel).toBe('Not shown here');
  });

  it('a received indent waits for QC, then shows it in stock', () => {
    const base = indent({ total_ordered_qty: '10', linkedPurchaseOrders: [po(7, 'COMPLETED')] });
    expect(indentReceiptPoIds(base)).toEqual([7]);

    const waiting = checked(indentStages(base, [receipt(31, 'PENDING_QC')]), PURCHASE);
    expect(states(waiting)).toEqual(['done', 'done', 'done', 'done', 'done', 'current', 'pending']);
    expect(by(waiting).grn).toMatchObject({ detail: 'All ordered material received', to: '/grn/31', toLabel: 'GRN G/31' });
    expect(by(waiting).qc).toMatchObject({ owner: 'Quality Control', detail: 'G/31 waiting for QC', to: '/grn/31' });
    expect(by(waiting).stock.detail).toBe('After QC passes the material');

    const noQc = by(indentStages(base, [receipt(31, 'NOT_APPLICABLE')]));
    expect(noQc.qc).toMatchObject({ state: 'skipped', stateLabel: 'Not needed' });
    expect(noQc.stock).toMatchObject({ state: 'done', detail: 'Received into stock' });

    const passed = by(indentStages(base, [receipt(31, 'QC_PASSED', '2026-12-03'), receipt(32, 'NOT_APPLICABLE', '2026-12-04')]));
    expect(passed.qc).toMatchObject({ state: 'done', detail: 'Passed', to: '/grn/31' });
    expect(passed.stock).toMatchObject({ state: 'done', detail: '2 GRNs in stock' });
    expect(passed.grn.to).toBe('/grn/32');
  });

  it('a failed QC does not claim that nothing went into stock', () => {
    const s = by(indentStages(indent({ total_ordered_qty: '10', linkedPurchaseOrders: [po(7, 'COMPLETED')] }), [receipt(31, 'QC_FAILED'), receipt(32, 'QC_PASSED')]));
    expect(s.qc).toMatchObject({ state: 'done', detail: '1 GRN with rejected material, 1 passed', to: '/grn/31' });
    expect(s.stock).toMatchObject({ state: 'done', detail: 'What QC accepted is in stock' });
  });

  it('with one order received and one still open, QC and stock are "so far"', () => {
    const s = checked(indentStages(
      indent({ total_ordered_qty: '20', linkedPurchaseOrders: [po(8, 'OPEN', 'Bharat Steel'), po(7, 'COMPLETED')] }),
      [receipt(31, 'QC_PASSED')],
    ), PURCHASE);
    expect(by(s).grn).toMatchObject({ state: 'current', detail: '1 of 2 purchase orders received' });
    expect(by(s).qc.detail).toBe('Passed so far');
    expect(by(s).stock.detail).toBe('1 GRN in stock so far');
  });

  it('orders short-closed before anything arrived stop at the receipt', () => {
    const s = checked(indentStages(indent({ total_ordered_qty: '10', status: 'CLOSED', linkedPurchaseOrders: [po(7, 'SHORT_CLOSED')] }), []), PURCHASE);
    expect(states(s)).toEqual(['done', 'done', 'done', 'done', 'stopped', 'skipped', 'skipped']);
    expect(by(s).grn).toMatchObject({ stateLabel: 'Short-closed', detail: 'Closed before any material was received' });
  });

  it('an indent closed without an order stops at Pending for PO', () => {
    const s = checked(indentStages(indent({ status: 'CLOSED' })), PURCHASE);
    expect(states(s)).toEqual(['done', 'done', 'stopped', 'skipped', 'skipped', 'skipped', 'skipped']);
    expect(by(s)['pending-po']).toMatchObject({ stateLabel: 'Closed', detail: 'Closed without a purchase order' });
  });
});

/* ── Purchase Order ──────────────────────────────────────────────────────── */

const order = (over: Partial<PoFlowInput> = {}): PoFlowInput => ({
  id: 7,
  status: 'OPEN',
  supplier_name: 'Acme Metals',
  requester_name: 'Ravi Kumar',
  created_by_name: 'Sunil (Purchase)',
  issued_by_name: 'Meera (Purchase)',
  issued_at: '2026-12-02',
  line_count: 2,
  total_received_qty: '0',
  lines: [{ po_qty: '10', received_qty: '0' }, { po_qty: '5', received_qty: '0' }],
  grns: [],
  sourceIndents: [{ indentId: 41, indentNo: 'Z/IND/41' }],
  ...over,
});
const grnRow = (id: number, status: string, date = '2026-12-03') => ({ id, grn_no: `G/${id}`, grn_date: date, status });

describe('poStages', () => {
  it('a direct PO has no indent or HOD step', () => {
    const s = checked(poStages(order({ status: 'DRAFT', issued_at: null, issued_by_name: null, sourceIndents: [] })), PURCHASE);
    expect(states(s)).toEqual(['skipped', 'skipped', 'skipped', 'current', 'pending', 'pending', 'pending']);
    expect(s[0]).toMatchObject({ stateLabel: 'Not used', detail: 'Direct PO: made without an indent' });
    expect(by(s).po).toMatchObject({ owner: 'Sunil (Purchase)', detail: 'Draft: waiting to be issued to the supplier' });
  });

  it('an issued PO from an indent links back to it and waits for the supplier', () => {
    const s = checked(poStages(order()), PURCHASE);
    expect(states(s)).toEqual(['done', 'done', 'done', 'done', 'current', 'pending', 'pending']);
    expect(s[0]).toMatchObject({ detail: 'Z/IND/41', to: '/indents/41', toLabel: 'indent Z/IND/41', owner: 'Ravi Kumar' });
    expect(by(s)['pending-po'].detail).toBe('Ordered on this PO');
    expect(by(s).po).toMatchObject({ owner: 'Meera (Purchase)', detail: 'Issued 2 Dec 2026' });
    expect(by(s).grn.detail).toBe('Waiting for material from Acme Metals');
    expect(poReceiptPoIds(order())).toEqual([]);
  });

  it('an order from an indent whose link is missing still passed the indent and HOD', () => {
    const s = checked(poStages(order({ sourceIndents: [], source_mode: 'INDENT' })), PURCHASE);
    expect(states(s)).toEqual(['done', 'done', 'done', 'done', 'current', 'pending', 'pending']);
    expect(s[0]).toMatchObject({ detail: 'From an indent (no link on record)' });
    expect(s[0]!.to).toBeUndefined();
    expect(by(poStages(order({ sourceIndents: [], source_mode: 'DIRECT' }))).indent.state).toBe('skipped');
  });

  it('names several source indents', () => {
    const s = poStages(order({ sourceIndents: [{ indentId: 41, indentNo: 'A' }, { indentId: 42, indentNo: 'B' }, { indentId: 43, indentNo: 'C' }] }));
    expect(s[0]!.detail).toBe('3 indents: A, B and 1 more');
  });

  it('a GRN saved as a draft is what the receipt waits for', () => {
    const s = by(poStages(order({ grns: [grnRow(30, 'DRAFT')] })));
    expect(s.grn).toMatchObject({ state: 'current', detail: 'G/30 saved as a draft: waiting to be posted', to: '/grn/30' });
  });

  it('a part-received PO counts its lines and shows QC holds', () => {
    const part = order({
      status: 'PARTIALLY_RECEIVED',
      total_received_qty: '12',
      lines: [{ po_qty: '10', received_qty: '10' }, { po_qty: '5', received_qty: '2' }],
      grns: [grnRow(31, 'POSTED'), grnRow(29, 'CANCELLED', '2026-12-02')],
    });
    expect(poReceiptPoIds(part)).toEqual([7]);
    const s = checked(poStages(part, [receipt(31, 'ON_HOLD')]), PURCHASE);
    expect(by(s).grn).toMatchObject({ state: 'current', detail: '1 of 2 lines received', to: '/grn/31' });
    expect(by(s).qc).toMatchObject({ state: 'current', detail: 'G/31 on QC hold' });
    expect(by(s).stock.state).toBe('pending');
  });

  it('a completed PO with QC passed is all done', () => {
    const s = checked(poStages(order({
      status: 'COMPLETED', line_count: 1, lines: [{ po_qty: '10', received_qty: '10' }], grns: [grnRow(31, 'POSTED')],
    }), [receipt(31, 'QC_PASSED')]), PURCHASE);
    expect(states(s)).toEqual(['done', 'done', 'done', 'done', 'done', 'done', 'done']);
    expect(by(s).grn.detail).toBe('Received in full');
    expect(by(s).qc.detail).toBe('Passed');
    expect(by(s).stock.detail).toBe('Received into stock');
  });

  it('short-closed: stopped if nothing came, done (short-closed) if some did', () => {
    const none = checked(poStages(order({ status: 'SHORT_CLOSED' })), PURCHASE);
    expect(states(none)).toEqual(['done', 'done', 'done', 'done', 'stopped', 'skipped', 'skipped']);

    const some = checked(poStages(order({
      status: 'SHORT_CLOSED', total_received_qty: '10',
      lines: [{ po_qty: '10', received_qty: '10' }, { po_qty: '5', received_qty: '0', is_closed: true }],
      grns: [grnRow(31, 'POSTED')],
    }), [receipt(31, 'NOT_APPLICABLE')]), PURCHASE);
    expect(by(some).grn).toMatchObject({ state: 'done', stateLabel: 'Short-closed', detail: '1 of 2 lines received; the rest was closed' });
    expect(by(some).qc.state).toBe('skipped');
    expect(by(some).stock.state).toBe('done');
  });

  it('a cancelled PO stops at the order', () => {
    const s = checked(poStages(order({ status: 'CANCELLED' })), PURCHASE);
    expect(states(s)).toEqual(['done', 'done', 'done', 'stopped', 'skipped', 'skipped', 'skipped']);
    expect(by(s).po).toMatchObject({ stateLabel: 'Cancelled', detail: 'Cancelled after it was issued' });
  });
});

/* ── GRN ─────────────────────────────────────────────────────────────────── */

const grn = (over: Partial<GrnFlowInput> = {}): GrnFlowInput => ({
  id: 31,
  status: 'POSTED',
  qc_status: 'NOT_APPLICABLE',
  mode: 'PO',
  poNumbers: ['P/7'],
  purchaseOrders: [{ id: 7, poNo: 'P/7' }],
  po_id: 7,
  po_no: 'P/7',
  po_status: 'PARTIALLY_RECEIVED',
  grn_date: '2026-12-03',
  posted_at: '2026-12-03',
  received_by_name: 'Store Keeper',
  posted_by_name: 'Store Head',
  lines: [
    { indent_no: 'Z/IND/41', requested_by_name: 'Ravi Kumar', qc_inspection_status: null, qc_required: false, accepted_qty: '10' },
    { indent_no: 'Z/IND/41', requested_by_name: 'Ravi Kumar', qc_inspection_status: null, qc_required: false, accepted_qty: '5' },
  ],
  ...over,
});
const line = (qc: string | null, accepted = '5', required = qc !== null) =>
  ({ indent_no: 'Z/IND/41', qc_inspection_status: qc, qc_required: required, accepted_qty: accepted });

describe('grnStages', () => {
  it('a posted GRN with no QC items is in stock, and links to its PO', () => {
    const s = checked(grnStages(grn()), PURCHASE);
    expect(states(s)).toEqual(['done', 'done', 'done', 'done', 'done', 'skipped', 'done']);
    expect(s[0]).toMatchObject({ detail: 'Z/IND/41', owner: 'Ravi Kumar' });
    expect(s[0]!.to).toBeUndefined();
    expect(by(s).po).toMatchObject({ detail: 'P/7 · Partly Received', to: '/purchase-orders/7', toLabel: 'PO P/7' });
    expect(by(s).grn).toMatchObject({ owner: 'Store Head', detail: 'Posted 3 Dec 2026' });
    expect(by(s).qc).toMatchObject({ stateLabel: 'Not needed' });
    expect(by(s).stock.detail).toBe('Received into stock');
  });

  it('a direct GRN has no indent, HOD or PO step', () => {
    const s = checked(grnStages(grn({
      status: 'DRAFT', mode: 'DIRECT', poNumbers: [], purchaseOrders: [], po_id: null, po_no: null, posted_at: null, posted_by_name: null,
      lines: [line('PENDING_QC', '0', true), line(null, '0', false)],
    })), PURCHASE);
    expect(states(s)).toEqual(['skipped', 'skipped', 'skipped', 'skipped', 'current', 'pending', 'pending']);
    expect(s[0]!.detail).toBe('Direct GRN: no indent or purchase order');
    expect(by(s).grn).toMatchObject({ owner: 'Store Keeper', detail: 'Draft: waiting to be posted' });
    expect(by(s).qc.detail).toBe('1 of 2 lines need QC after posting');
    expect(by(s).stock.detail).toBe('When the GRN is posted');
  });

  it('a PO receipt whose lines name no indent does not guess why', () => {
    const s = checked(grnStages(grn({ lines: [line(null), line(null)].map((l) => ({ ...l, indent_no: null })) })), PURCHASE);
    expect(states(s)).toEqual(['skipped', 'skipped', 'skipped', 'done', 'done', 'skipped', 'done']);
    expect(s[0]).toMatchObject({ stateLabel: 'Not linked', detail: 'No indent is linked to its PO lines' });
  });

  it('a line held for QC keeps QC current and stock part-done', () => {
    const s = checked(grnStages(grn({ qc_status: 'PENDING_QC', lines: [line('PENDING_QC'), line(null, '5', false)] })), PURCHASE);
    expect(by(s).qc).toMatchObject({ state: 'current', owner: 'Quality Control', detail: '1 of 2 lines waiting for QC' });
    expect(by(s).stock).toMatchObject({ state: 'pending', detail: '1 of 2 lines in stock, the rest after QC' });

    const allHeld = by(grnStages(grn({ qc_status: 'ON_HOLD', lines: [line('ON_HOLD'), line('ON_HOLD')] })));
    expect(allHeld.qc.detail).toBe('On QC hold');
    expect(allHeld.stock.detail).toBe('After QC passes the material');
  });

  it('QC failed on every line: stopped, nothing goes into stock', () => {
    const s = checked(grnStages(grn({ qc_status: 'QC_FAILED', lines: [line('QC_FAILED', '0'), line('QC_FAILED', '0')] })), PURCHASE);
    expect(by(s).qc).toMatchObject({ state: 'stopped', stateLabel: 'Failed', detail: 'QC failed: material rejected' });
    expect(by(s).stock).toMatchObject({ state: 'skipped', stateLabel: 'Nothing accepted' });
  });

  it('QC passed on some lines and failed on others', () => {
    const s = by(grnStages(grn({ qc_status: 'QC_FAILED', lines: [line('QC_PASSED', '5'), line('QC_FAILED', '0')] })));
    expect(s.qc).toMatchObject({ state: 'done', detail: '1 passed, 1 failed' });
    expect(s.stock).toMatchObject({ state: 'done', detail: '1 of 2 lines in stock' });
    const deviation = by(grnStages(grn({ qc_status: 'ACCEPTED_WITH_DEVIATION', lines: [line('ACCEPTED_WITH_DEVIATION', '5')] })));
    expect(deviation.qc.detail).toBe('Passed with deviation');
  });

  it('a cancelled GRN stops at the receipt', () => {
    const s = checked(grnStages(grn({ status: 'CANCELLED', cancelled_by_name: 'Store Head' })), PURCHASE);
    expect(states(s)).toEqual(['done', 'done', 'done', 'done', 'stopped', 'skipped', 'skipped']);
    expect(by(s).grn).toMatchObject({ owner: 'Store Head', stateLabel: 'Cancelled' });
  });

  it('names several purchase orders and indents', () => {
    const s = by(grnStages(grn({
      poNumbers: ['P/7', 'P/8'], purchaseOrders: [{ id: 7, poNo: 'P/7' }, { id: 8, poNo: 'P/8' }],
      lines: [{ ...line(null), indent_no: 'Z/IND/41, Z/IND/42' }, { ...line(null), indent_no: 'Z/IND/41' }],
    })));
    expect(s.po).toMatchObject({ detail: '2 purchase orders: P/7, P/8', to: '/purchase-orders/7' });
    expect(s.indent.detail).toBe('2 indents: Z/IND/41, Z/IND/42');
  });
});

/* ── Requisition ─────────────────────────────────────────────────────────── */

const req = (over: Partial<RequisitionFlowInput> = {}): RequisitionFlowInput => ({
  status: 'APPROVED',
  hod_status: 'APPROVED',
  requisition_date: '2026-12-01',
  employee_name: 'Ravi Kumar',
  department_name: 'Production',
  hod_name: 'Anita Rao',
  hod_decided_by_name: 'Anita Rao',
  hod_decided_at: '2026-12-02',
  submitted_at: '2026-12-01',
  lines: [{ requested_qty: '10', issued_qty: '0' }, { requested_qty: '4', issued_qty: '0' }],
  issues: [],
  approvals: [],
  ...over,
});

describe('requisitionStages', () => {
  it('a draft waits for its requester', () => {
    const s = checked(requisitionStages(req({ status: 'DRAFT', hod_status: 'PENDING', hod_decided_at: null, submitted_at: null })), ISSUE);
    expect(states(s)).toEqual(['current', 'pending', 'pending', 'pending', 'pending']);
    expect(s[0]).toMatchObject({ owner: 'Ravi Kumar', detail: 'Draft: not yet submitted to the HOD' });
  });

  it('waits for the HOD, or says the department has none', () => {
    const s = checked(requisitionStages(req({ status: 'PENDING_APPROVAL', hod_status: 'PENDING', hod_decided_at: null })), ISSUE);
    expect(states(s)).toEqual(['done', 'current', 'pending', 'pending', 'pending']);
    expect(by(s).hod).toMatchObject({ owner: 'Anita Rao', detail: 'Waiting for HOD approval' });
    const none = by(requisitionStages(req({ status: 'PENDING_APPROVAL', hod_status: 'NO_HOD', hod_name: null })));
    expect(none.hod).toMatchObject({ owner: 'HOD of Production', detail: 'Waiting for approval: the department has no HOD set' });
  });

  it('a returned requisition needs its requester again', () => {
    const s = checked(requisitionStages(req({ status: 'RETURNED', hod_status: 'RETURNED' })), ISSUE);
    expect(states(s)).toEqual(['current', 'pending', 'pending', 'pending', 'pending']);
    expect(s[0]!.stateLabel).toBe('Needs attention');
    expect(by(s).hod.detail).toBe('Returned by Anita Rao: waiting for resubmission');
  });

  it('a rejected requisition stops at the HOD', () => {
    const s = checked(requisitionStages(req({ status: 'REJECTED', hod_status: 'REJECTED' })), ISSUE);
    expect(states(s)).toEqual(['done', 'stopped', 'skipped', 'skipped', 'skipped']);
    expect(by(s).hod).toMatchObject({ stateLabel: 'Rejected', detail: 'Rejected 2 Dec 2026' });
  });

  it('an approved requisition waits for the store', () => {
    const s = checked(requisitionStages(req()), ISSUE);
    expect(states(s)).toEqual(['done', 'done', 'current', 'pending', 'pending']);
    expect(by(s).hod.detail).toBe('Approved 2 Dec 2026');
    expect(by(s)['store-issue']).toMatchObject({ owner: 'Store', detail: 'Waiting for the store to issue material' });
  });

  it('part issued: counts issued lines and posted slips (a reversed slip does not count)', () => {
    const s = checked(requisitionStages(req({
      status: 'PARTIALLY_ISSUED',
      lines: [{ requested_qty: '10', issued_qty: '10', line_status: 'FULLY_ISSUED' }, { requested_qty: '4', issued_qty: '1', line_status: 'PARTIALLY_ISSUED' }],
      issues: [{ status: 'POSTED' }, { status: 'REVERSED' }],
    })), ISSUE);
    expect(states(s)).toEqual(['done', 'done', 'current', 'done', 'pending']);
    expect(by(s)['store-issue'].detail).toBe('1 of 2 lines issued');
    expect(by(s)['stock-updated'].detail).toBe('1 issue slip posted to stock so far');
  });

  it('fully issued, or closed short, is complete', () => {
    const full = checked(requisitionStages(req({
      status: 'FULLY_ISSUED',
      lines: [{ requested_qty: '10', issued_qty: '10' }, { requested_qty: '4', issued_qty: '4' }],
      issues: [{ status: 'POSTED' }, { status: 'POSTED' }],
    })), ISSUE);
    expect(states(full)).toEqual(['done', 'done', 'done', 'done', 'done']);
    expect(by(full)['store-issue'].detail).toBe('All 2 lines issued');
    expect(by(full)['stock-updated'].detail).toBe('2 issue slips posted to stock');

    const closed = checked(requisitionStages(req({
      status: 'CLOSED',
      lines: [{ requested_qty: '10', issued_qty: '10' }, { requested_qty: '4', issued_qty: '0', short_closed_at: '2026-12-03' }],
      issues: [{ status: 'POSTED' }],
    })), ISSUE);
    expect(by(closed)['store-issue']).toMatchObject({ state: 'done', stateLabel: 'Short-closed', detail: '1 of 2 lines issued; 1 line short-closed' });
    expect(by(closed).completed).toMatchObject({ state: 'done', stateLabel: 'Closed' });
  });

  it('a cancelled requisition stops where it was cancelled', () => {
    const afterApproval = checked(requisitionStages(req({ status: 'CANCELLED', approvals: [{ from_status: 'APPROVED', to_status: 'CANCELLED' }] })), ISSUE);
    expect(states(afterApproval)).toEqual(['done', 'done', 'stopped', 'skipped', 'skipped']);

    const beforeDecision = checked(requisitionStages(req({ status: 'CANCELLED', hod_status: 'PENDING', hod_decided_at: null })), ISSUE);
    expect(states(beforeDecision)).toEqual(['done', 'stopped', 'skipped', 'skipped', 'skipped']);
    expect(by(beforeDecision).hod.detail).toBe('Cancelled before the HOD decided');

    const draft = checked(requisitionStages(req({ status: 'CANCELLED', hod_status: 'PENDING', submitted_at: null })), ISSUE);
    expect(states(draft)).toEqual(['stopped', 'skipped', 'skipped', 'skipped', 'skipped']);
  });
});

/* ── The tracker ─────────────────────────────────────────────────────────── */

const render = (stages: WorkflowStage[], extra: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(MemoryRouter, null, createElement(WorkflowTracker, { stages, title: 'Purchase process', ...extra })));

describe('WorkflowTracker', () => {
  it('marks one step current, says each state in words and links to other documents', () => {
    const stages = indentStages(indent({ pending_hod_line_count: 1, eligible_line_count: 1, total_ordered_qty: '5', linkedPurchaseOrders: [po(7, 'DRAFT')] }));
    expect(stages.filter((s) => s.state === 'current').length).toBeGreaterThan(1);
    const html = render(stages);
    expect(html.match(/aria-current="step"/g)).toHaveLength(1);
    expect(html).toMatch(/<li class="wf-step is-current"[^>]*aria-current="step"[^>]*>(?:(?!<li).)*HOD Approval/);
    expect(html).toContain('href="/purchase-orders/7"');
    expect(html).toContain(', open PO P/7');
    for (const word of ['Done', 'Current', 'Pending']) expect(html).toContain(`</svg>${word}</span>`);
    expect(html).toContain('Next: HOD Approval');
    expect(html).toContain('<h2 class="wf-title"');
    expect(html).toContain('no-print');
  });

  it('shows a stop, the status slot and nothing for no stages', () => {
    const html = render(poStages(order({ status: 'CANCELLED' })), { status: createElement('span', null, 'Cancelled badge') });
    expect(html).toContain('Stopped at Purchase Order');
    expect(html).toContain('Cancelled badge');
    expect(html).toContain('</svg>Not applicable</span>');
    expect(html).not.toContain('aria-current');
    expect(render([])).toBe('');
  });

  it('says when every step that applies is done', () => {
    const html = render(poStages(order({ status: 'COMPLETED', sourceIndents: [], lines: [{ po_qty: '1', received_qty: '1' }], grns: [grnRow(31, 'POSTED')] }), [receipt(31, 'NOT_APPLICABLE')]));
    expect(html).toContain('Complete');
  });
});
