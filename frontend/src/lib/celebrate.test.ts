import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addWriteSuccessObserver, api, type WriteSuccessEvent } from './api';
import {
  CELEBRATION_REPEAT_MS, celebrate, celebrationFor, isPartial, subscribeCelebrations, type Celebration,
} from './celebrate';

const write = (method: string, path: string, body: unknown, data: unknown): WriteSuccessEvent => ({ method, path, body, data });
const post = (path: string, body: unknown, data: unknown) => write('POST', path, body, data);
const put = (path: string, body: unknown, data: unknown) => write('PUT', path, body, data);

/* Answers as the backend sends them (backend/src/modules/*): documents in snake_case, transitions in camelCase. */
const indentDoc = (status: string) => ({ id: 12, indent_no: 'ZI/SS/1130', status, lines: [], type_warnings: [] });
const indentMoved = (to: string) => ({ indentNo: 'ZI/SS/1130', from: 'PENDING_APPROVAL', to, message: `Indent ZI/SS/1130 is now ${to}.` });
const poHeader = (status: string) => ({ id: 7, po_no: 'Z/RM/00275', status });
const grnHeader = (status: string) => ({ id: 4, grn_no: 'ZG/RM/0042', status, qc_status: 'NOT_REQUIRED' });
const requisitionDoc = (status: string) => ({ id: 5, requisition_no: 'REQ/0031', status });
const requisitionMoved = (to: string) => ({ requisitionNo: 'REQ/0031', from: 'PENDING_APPROVAL', to, message: `Requisition REQ/0031 is now ${to}.` });
const qcDecided = (status: string) => ({
  inspectionId: 9, itemCode: 'RM-0101', status, overallQcStatus: 'PASSED', stockMoved: true, acceptedQty: '10.0000', rejectedQty: '0.0000',
  message: `Quality inspection for RM-0101 recorded as ${status}.`,
});

describe('celebrationFor: the writes that earn a celebration', () => {
  it.each<[string, WriteSuccessEvent, Celebration]>([
    ['indent created and submitted', post('/indents', { submit: true }, indentDoc('PENDING_APPROVAL')),
      { title: 'Indent submitted for approval', message: 'ZI/SS/1130' }],
    ['draft indent saved and submitted', put('/indents/12', { submit: true }, indentDoc('PENDING_APPROVAL')),
      { title: 'Indent submitted for approval', message: 'ZI/SS/1130' }],
    ['indent submitted from its page', post('/indents/12/submit', { }, { ...indentMoved('PENDING_APPROVAL'), from: 'DRAFT' }),
      { title: 'Indent submitted for approval', message: 'ZI/SS/1130' }],
    ['indent approved', post('/indents/12/approve', {}, indentMoved('APPROVED')),
      { title: 'Indent approved', message: 'ZI/SS/1130' }],
    ['indent lines approved', post('/indents/lines/approve', { lines: [{ indentLineId: 1 }, { indentLineId: 2 }, { indentLineId: 3 }] }, { approved: 3, message: '3 indent line(s) approved.' }),
      { title: 'Indent lines approved', message: '3 lines ready to order' }],
    ['one indent line approved', post('/indents/lines/approve', { lines: [{ indentLineId: 1 }] }, { approved: 1, message: '1 indent line(s) approved.' }),
      { title: 'Indent lines approved', message: '1 line ready to order' }],
    ['purchase order created and issued', post('/purchase-orders', { issue: true }, poHeader('OPEN')),
      { title: 'Purchase order issued', message: 'Z/RM/00275' }],
    ['draft purchase order saved and issued', put('/purchase-orders/7', { issue: true }, poHeader('OPEN')),
      { title: 'Purchase order issued', message: 'Z/RM/00275' }],
    ['purchase order issued from its page (the answer names no number)', post('/purchase-orders/7/issue', { reason: '' },
      { message: 'Purchase order Z/RM/00275 has been issued and is now open for receipt.' }),
    { title: 'Purchase order issued' }],
    // The owner's "Create PO" / "Create GRN": a new document saved, answered DRAFT.
    ['purchase order created as a draft', post('/purchase-orders', { issue: false }, poHeader('DRAFT')),
      { title: 'Purchase order created', message: 'Z/RM/00275' }],
    ['purchase order created without an issue flag', post('/purchase-orders', {}, poHeader('DRAFT')),
      { title: 'Purchase order created', message: 'Z/RM/00275' }],
    ['GRN created as a draft', post('/grn', { post: false }, grnHeader('DRAFT')),
      { title: 'Goods receipt created', message: 'ZG/RM/0042' }],
    ['GRN created and posted', post('/grn', { post: true }, grnHeader('POSTED')),
      { title: 'Goods receipt posted', message: 'ZG/RM/0042' }],
    ['GRN posted from its page', post('/grn/4/post', {}, { grnNo: 'ZG/RM/0042', poStatuses: ['COMPLETED'], qcStatus: 'NOT_REQUIRED', heldForQc: 0, message: 'GRN ZG/RM/0042 has been posted.' }),
      { title: 'Goods receipt posted', message: 'ZG/RM/0042' }],
    ['QC passed', post('/qc/inspections/9/decide', { status: 'QC_PASSED' }, qcDecided('QC_PASSED')),
      { title: 'Quality check completed', message: 'RM-0101' }],
    ['QC accepted with deviation', post('/qc/inspections/9/decide', { status: 'ACCEPTED_WITH_DEVIATION' }, qcDecided('ACCEPTED_WITH_DEVIATION')),
      { title: 'Quality check completed', message: 'RM-0101' }],
    ['requisition created and submitted', post('/requisitions', { submit: true }, requisitionDoc('PENDING_APPROVAL')),
      { title: 'Requisition submitted for approval', message: 'REQ/0031' }],
    ['returned requisition resubmitted', put('/requisitions/5', { submit: true }, requisitionDoc('PENDING_APPROVAL')),
      { title: 'Requisition submitted for approval', message: 'REQ/0031' }],
    ['requisition submitted from its page', post('/requisitions/5/submit', {}, { ...requisitionMoved('PENDING_APPROVAL'), from: 'DRAFT' }),
      { title: 'Requisition submitted for approval', message: 'REQ/0031' }],
    ['requisition approved', post('/requisitions/5/approve', {}, requisitionMoved('APPROVED')),
      { title: 'Requisition approved', message: 'REQ/0031' }],
    ['material issued against a requisition', post('/requisitions/5/issue', { lines: [] }, { requisitionNo: 'REQ/0031', issueSlipNo: 'ISS/0101', status: 'PARTIALLY_ISSUED', issueId: 3, message: 'Issue slip ISS/0101 created against REQ/0031.' }),
      { title: 'Material issued', message: 'ISS/0101' }],
    ['direct store issue', post('/inventory/direct-issues', { lines: [] }, { id: 3, issueNo: 'DIR/0007', totalQty: '4', itemCount: 1, lines: [{ itemCode: 'SS-0450' }], message: 'Direct Store Issue DIR/0007 successfully posted.' }),
      { title: 'Material issued', message: 'DIR/0007' }],
    ['auto-indent approved', post('/inventory/auto-indents/8/approve', {}, { id: 8, itemCode: 'SS-0450', status: 'STORE_APPROVED', message: 'Auto indent suggestion for SS-0450 approved.' }),
      { title: 'Auto-indent approved', message: 'SS-0450' }],
    ['auto-indent converted to an indent', post('/inventory/auto-indents/8/convert', undefined, { indentId: 40, indentNo: 'ZI/SS/1131', itemCode: 'SS-0450', message: 'Successfully created Purchase Indent ZI/SS/1131.' }),
      { title: 'Indent created from auto-indent', message: 'ZI/SS/1131' }],
  ])('%s', (_case, accepted, expected) => {
    expect(celebrationFor(accepted)).toEqual(expected);
  });

  it('shows the title alone when the answer names no document', () => {
    expect(celebrationFor(post('/indents/12/approve', {}, { message: 'done' }))).toEqual({ title: 'Indent approved' });
    expect(celebrationFor(post('/grn/4/post', {}, undefined))).toEqual({ title: 'Goods receipt posted' });
  });
});

describe('celebrationFor: drafts and saves that only look like one', () => {
  it.each<[string, WriteSuccessEvent]>([
    ['indent saved as a draft', post('/indents', { submit: false }, indentDoc('DRAFT'))],
    ['draft indent saved', put('/indents/12', { submit: false }, indentDoc('DRAFT'))],
    ['pending indent edited ("Save changes" sends submit: false)', put('/indents/12', { submit: false }, indentDoc('PENDING_APPROVAL'))],
    ['indent sent without a submit flag', post('/indents', {}, indentDoc('DRAFT'))],
    ['submit sent, but the server answered a draft', post('/indents', { submit: true }, indentDoc('DRAFT'))],
    ['submit as a string, not true', post('/indents', { submit: 'true' }, indentDoc('PENDING_APPROVAL'))],
    ['requisition saved as a draft', post('/requisitions', { submit: false }, requisitionDoc('DRAFT'))],
    ['pending requisition edited', put('/requisitions/5', { submit: false }, requisitionDoc('PENDING_APPROVAL'))],
    ['issue sent, but the server answered a draft', post('/purchase-orders', { issue: true }, poHeader('DRAFT'))],
    ['draft purchase order saved again (an edit)', put('/purchase-orders/7', { issue: false }, poHeader('DRAFT'))],
    ['issued purchase order edited', put('/purchase-orders/7', { issue: false }, poHeader('OPEN'))],
    ['issue sent on a received order (the server does not re-issue it)', put('/purchase-orders/7', { issue: true }, poHeader('PARTIALLY_RECEIVED'))],
    ['post sent, but the server answered a draft', post('/grn', { post: true }, grnHeader('DRAFT'))],
    ['draft GRN saved', put('/grn/4', { post: false }, grnHeader('DRAFT'))],
    // "Save changes" on a posted GRN sends post: true and is answered POSTED, as a first posting is.
    ['any GRN edit, a posting one included', put('/grn/4', { post: true }, grnHeader('POSTED'))],
    ['no line approved', post('/indents/lines/approve', { lines: [] }, { approved: 0, message: '0 indent line(s) approved.' })],
    ['line approval answered without a count', post('/indents/lines/approve', { lines: [] }, { message: 'done' })],
    ['QC put on hold', post('/qc/inspections/9/decide', { status: 'ON_HOLD' }, qcDecided('ON_HOLD'))],
    ['QC in progress', post('/qc/inspections/9/decide', { status: 'QC_IN_PROGRESS' }, qcDecided('QC_IN_PROGRESS'))],
    ['QC failed (the material is rejected)', post('/qc/inspections/9/decide', { status: 'QC_FAILED' }, qcDecided('QC_FAILED'))],
    ['QC decision answered without its status', post('/qc/inspections/9/decide', { status: 'QC_PASSED' }, { itemCode: 'RM-0101' })],
  ])('%s', (_case, accepted) => {
    expect(celebrationFor(accepted)).toBeNull();
  });
});

describe('celebrationFor: everything else never celebrates', () => {
  it.each([
    // rejections, cancels, reopen, unapprove, short-close
    '/indents/12/reject', '/indents/12/cancel', '/indents/12/reopen', '/indents/12/unapprove',
    '/indents/12/short-close', '/indents/12/reopen-closed', '/indents/lines/reject', '/indents/lines/short-close',
    '/purchase-orders/7/cancel', '/purchase-orders/7/short-close', '/purchase-orders/7/reopen',
    '/grn/4/cancel', '/requisitions/5/reject', '/requisitions/5/return', '/requisitions/5/cancel', '/requisitions/5/reopen',
    '/requisitions/5/issues/3/reverse', '/inventory/direct-issues/3/cancel', '/inventory/auto-indents/8/reject',
    '/inventory/adjustments/2/reverse', '/inventory/transactions/2/reverse',
    // line-level changes
    '/indents/12/lines/3/short-close', '/indents/12/lines/3/reopen', '/purchase-orders/7/lines/2/short-close',
    '/requisitions/5/lines/3/short-close', '/grn/po-lines/9/close-receipt', '/grn/po-lines/9/reopen-receipt',
    // labels, prints, terms, stock work, sync, sign-in
    '/grn/labels/print', '/documents/po/7/prints', '/purchase-orders/7/terms/amend', '/inventory/adjustments',
    '/inventory/auto-indent/generate', '/inventory/sync-all', '/google-sync/writeback/Requisition/resend-all', '/auth/login',
    // a celebrated path with something after it, and a non-numeric id
    '/indents/12/approve/extra', '/indents/abc/approve', '/purchase-orders/7/issue/again', '/inventory/direct-issues/3',
  ])('POST %s', (path) => {
    expect(celebrationFor(post(path, { submit: true, issue: true, post: true }, { indentNo: 'ZI/SS/1130', status: 'APPROVED', approved: 2, message: 'ok' })))
      .toBeNull();
  });

  it('a setting, a delete or a patch', () => {
    expect(celebrationFor(put('/settings/inventory-controls/requisition-zero-stock', { enabled: true }, { enabled: true }))).toBeNull();
    expect(celebrationFor(put('/inventory/writeback/financial-year', { financialYear: '2026-27' }, { financialYear: '2026-27', setAside: 0 }))).toBeNull();
    expect(celebrationFor(write('DELETE', '/indents/12', undefined, { deleted: true, message: 'Draft indent deleted.' }))).toBeNull();
    expect(celebrationFor(write('DELETE', '/purchase-orders/7', undefined, { deleted: true }))).toBeNull();
    expect(celebrationFor(write('PATCH', '/indents/12/approve', {}, indentMoved('APPROVED')))).toBeNull();
  });

  it('a read, even of a celebrated path', () => {
    expect(celebrationFor(write('GET', '/indents/12/approve', undefined, indentMoved('APPROVED')))).toBeNull();
    expect(celebrationFor(write('GET', '/indents', undefined, indentDoc('PENDING_APPROVAL')))).toBeNull();
    expect(celebrationFor(write('GET', '/grn/4/post', undefined, { grnNo: 'ZG/RM/0042' }))).toBeNull();
    expect(celebrationFor(write('GET', '/inventory/direct-issues', undefined, { issueNo: 'DIR/0007' }))).toBeNull();
  });

  it('the right method only: an approve sent as PUT, a create sent as PUT', () => {
    expect(celebrationFor(put('/indents/12/approve', {}, indentMoved('APPROVED')))).toBeNull();
    expect(celebrationFor(put('/inventory/direct-issues', {}, { issueNo: 'DIR/0007' }))).toBeNull();
    expect(celebrationFor(post('/indents/12', { submit: true }, indentDoc('PENDING_APPROVAL')))).toBeNull();
  });
});

describe('celebrationFor: the path as the client sends it', () => {
  it('ignores a query string or a fragment', () => {
    expect(celebrationFor(post('/indents/12/approve?from=list', {}, indentMoved('APPROVED'))))
      .toEqual({ title: 'Indent approved', message: 'ZI/SS/1130' });
    expect(celebrationFor(post('/purchase-orders?draft=0&x=1', { issue: true }, poHeader('OPEN'))))
      .toEqual({ title: 'Purchase order issued', message: 'Z/RM/00275' });
    expect(celebrationFor(post('/inventory/direct-issues#new', {}, { issueNo: 'DIR/0007' })))
      .toEqual({ title: 'Material issued', message: 'DIR/0007' });
    // The query string cannot smuggle a celebrated path in.
    expect(celebrationFor(post('/indents/12/reject?next=/indents/12/approve', {}, indentMoved('REJECTED')))).toBeNull();
  });

  it('ignores a trailing slash and the method\'s case', () => {
    expect(celebrationFor(write('post', '/grn/4/post/', {}, { grnNo: 'ZG/RM/0042' })))
      .toEqual({ title: 'Goods receipt posted', message: 'ZG/RM/0042' });
  });
});

describe('celebrationFor: never for a write the answer says is partly done', () => {
  const approved = (extra: Record<string, unknown>) => celebrationFor(post('/indents/12/approve', {}, { ...indentMoved('APPROVED'), ...extra }));

  it.each<[string, Record<string, unknown>]>([
    ['a failed list', { failed: [{ id: 3 }] }],
    ['a failures list', { failures: ['line 2'] }],
    ['an errors list', { errors: [{ message: 'x' }] }],
    ['a skipped list', { skipped: [4] }],
    ['a refused list', { refused: [{ id: 5 }] }],
    ['a failed count', { failed: 2 }],
    ['a failed count as text', { failed: '1' }],
    ['a failedCount', { failedCount: 1 }],
    ['failed: true', { failed: true }],
    ['partial: true', { partial: true }],
  ])('%s', (_case, extra) => {
    expect(approved(extra)).toBeNull();
  });

  it('celebrates when those report nothing undone', () => {
    expect(approved({ failed: [], failures: [], errors: [], skipped: [], refused: [], failedCount: 0, partial: false }))
      .toEqual({ title: 'Indent approved', message: 'ZI/SS/1130' });
    expect(approved({ failed: 0 })).toEqual({ title: 'Indent approved', message: 'ZI/SS/1130' });
  });

  it('applies to every rule, a create included', () => {
    expect(celebrationFor(post('/indents', { submit: true }, { ...indentDoc('PENDING_APPROVAL'), skipped: [{ line: 2 }] }))).toBeNull();
    expect(celebrationFor(post('/inventory/direct-issues', {}, { issueNo: 'DIR/0007', failedCount: 1 }))).toBeNull();
  });

  it('reads nothing into an answer that is not an object', () => {
    for (const data of [undefined, null, 0, 'failed', [{ failed: 1 }], true]) expect(isPartial(data)).toBe(false);
  });
});

describe('celebrate: the bus the popup listens to', () => {
  // Each test starts a minute after the last, so a repeat window never carries over.
  let clock = Date.UTC(2026, 11, 4, 10, 0, 0);
  beforeEach(() => { clock += 60_000; vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(clock); });
  afterEach(() => { vi.useRealTimers(); });

  it('hands each celebration to every listener until it unsubscribes', () => {
    const a: Celebration[] = [];
    const b: Celebration[] = [];
    const stopA = subscribeCelebrations((c) => a.push(c));
    const stopB = subscribeCelebrations((c) => b.push(c));
    celebrate({ title: 'Indent approved', message: 'ZI/SS/0001' });
    stopA();
    celebrate({ title: 'Indent approved', message: 'ZI/SS/0002' });
    stopB();
    celebrate({ title: 'Indent approved', message: 'ZI/SS/0003' });
    expect(a.map((c) => c.message)).toEqual(['ZI/SS/0001']);
    expect(b.map((c) => c.message)).toEqual(['ZI/SS/0001', 'ZI/SS/0002']);
  });

  it(`ignores the same celebration again within ${CELEBRATION_REPEAT_MS} ms, not a different one`, () => {
    const seen: Celebration[] = [];
    const stop = subscribeCelebrations((c) => seen.push(c));
    try {
      celebrate({ title: 'Material issued', message: 'ISS/0101' });
      vi.advanceTimersByTime(CELEBRATION_REPEAT_MS - 1);
      celebrate({ title: 'Material issued', message: 'ISS/0101' });        // the same, too soon: ignored
      celebrate({ title: 'Material issued', message: 'ISS/0102' });        // another one: shown (it replaces the first)
      celebrate({ title: 'Material issued', message: 'ISS/0101' });        // the first again, after another: shown
      vi.advanceTimersByTime(CELEBRATION_REPEAT_MS);
      celebrate({ title: 'Material issued', message: 'ISS/0101' });        // the same, but later: shown
      expect(seen.map((c) => c.message)).toEqual(['ISS/0101', 'ISS/0102', 'ISS/0101', 'ISS/0101']);
    } finally { stop(); }
  });

  it('a listener that throws never stops the others', () => {
    const seen: string[] = [];
    const stops = [
      subscribeCelebrations(() => { throw new Error('listener broke'); }),
      subscribeCelebrations((c) => { seen.push(c.title); }),
    ];
    try {
      expect(() => celebrate({ title: 'Requisition approved' })).not.toThrow();
      expect(seen).toEqual(['Requisition approved']);
    } finally { stops.forEach((stop) => stop()); }
  });
});

describe('from the server answer to the popup (the wiring CelebrationHost makes)', () => {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  let clock = Date.UTC(2026, 11, 4, 12, 0, 0);
  beforeEach(() => { clock += 60_000; vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(clock); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('celebrates the approval the server accepted, never the one it refused, a draft or a read', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/indents/13/approve')) return json(422, { success: false, error: { code: 'BUSINESS_RULE', message: 'You cannot approve your own indent.' } });
      if (u.includes('/indents/14/approve')) return json(500, { success: false, error: { code: 'SERVER_ERROR', message: 'boom' } });
      if (u.endsWith('/indents') && init?.method === 'POST') return json(201, { success: true, data: indentDoc('DRAFT') });
      return json(200, { success: true, data: indentMoved('APPROVED') });
    }));
    const seen: Celebration[] = [];
    const stopListening = subscribeCelebrations((c) => seen.push(c));
    const stopObserving = addWriteSuccessObserver((w) => { const c = celebrationFor(w); if (c) celebrate(c); });
    try {
      await api.get('/indents/12/approve');
      await expect(api.post('/indents/13/approve', {})).rejects.toMatchObject({ status: 422 });
      await expect(api.post('/indents/14/approve', {})).rejects.toMatchObject({ status: 500 });
      await api.post('/indents', { submit: false });
      expect(seen).toEqual([]);
      await api.post('/indents/12/approve', {});
      expect(seen).toEqual([{ title: 'Indent approved', message: 'ZI/SS/1130' }]);
    } finally { stopListening(); stopObserving(); }
  });
});
