/**
 * The URS helpers the forms and pages rest on (lib/urs.ts): what the URS form checks before saving, what it
 * sends, how a saved URS and a saved line come back into a form, and how a line's machine and its URS's
 * machine move together. The forms have no render harness, so their logic lives here and is tested here.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';
import {
  URS_LIMITS, URS_PRIORITIES, checkNewItems, createUrs, emptyUrs, emptyUrsLabels, firstLineNeedingUrs, hasUrs,
  isNewItemIn, isUrsDepartment, isUrsOrMachineIssue, keepLineUrs, lineIssue, lineNeedsUrs, lineUrsFromServer, lineUrsPayload,
  linesMissingUrs, machineLabel, missingUrsMessage, noLineUrs, purchaseTypeLabel, updateUrs, ursButtonState,
  ursDialogStart, ursDocRights, ursFromView, ursIssuesOf, ursLabelsFromView, ursMachineOf, ursPayload, ursRateText,
  validateUrs, withFilledUrs, withLineMachine,
  type LineUrsState, type NewItemsCheck, type UrsInput, type UrsView,
} from './urs';
import { alignRail } from './useAlignedRail';

/** A URS form as a user fills it. */
const filled = (over: Partial<UrsInput> = {}): UrsInput => ({
  ...emptyUrs(),
  supplier1Id: 11, supplier1Rate: '125.50', supplier1UomId: 3, supplier1Quotation: 'Q-778 dated 2-Dec',
  supplier2Id: 12, supplier2Rate: '131', supplier2UomId: 3, supplier2Quotation: '',
  finalSupplierId: 11, finalRate: '120',
  technicalSpecification: 'Hydraulic seal kit for PPA-11, NBR, 50 x 70 x 10',
  priorities: { breakdown: true, pm: false, stock: false, improvement: false, redTag: false, project: false },
  machineId: 7,
  ...over,
});

/** A saved URS as GET /urs/:id returns it (NUMERIC rates as text with 4 decimals, BIGINT ids possibly as text). */
const savedView = (over: Partial<UrsView> = {}): UrsView => ({
  id: 41, ursNo: 'URS/00041', pdfUrl: 'http://erp/urs/41', linkType: 'INDENT',
  indentId: 9, indentNo: 'Z/RM/00410', indentDate: '2026-12-05', indentLineId: 90,
  poId: null, poNo: null, poDate: null, poLineId: null, lineNo: 2, documentStatus: 'DRAFT', sheetOwned: false,
  itemId: 500, itemCode: 'ITM-00500', itemDescription: 'Seal kit', requiredQty: '4.0000', uomCode: 'NOS',
  departmentName: 'Maintenance',
  supplier1Id: 11, supplier1Name: 'Acme Seals', supplier1Rate: '125.5000', supplier1UomId: 3, supplier1UomCode: 'NOS',
  supplier1Quotation: 'Q-778',
  supplier2Id: null, supplier2Name: null, supplier2Rate: null, supplier2UomId: null, supplier2UomCode: null,
  supplier2Quotation: '',
  finalSupplierId: 11, finalSupplierName: 'Acme Seals', finalRate: '120.0000',
  technicalSpecification: 'NBR, 50 x 70 x 10', requiredSpecification: '', technicalRemarks: '', additionalDetails: '',
  priorities: { breakdown: false, pm: true, stock: false, improvement: false, redTag: true, project: false },
  purchaseType: 'JOB_WORK',
  machineId: 7, machineNo: 'PPA-11', machineDepartmentId: 4, machineDepartmentName: 'Press Shop',
  remarks: 'Urgent',
  createdBy: 1, createdByName: 'A. User', createdAt: '2026-12-05T08:00:00.000Z',
  updatedBy: 1, updatedByName: 'A. User', updatedAt: '2026-12-05T08:30:00.123Z',
  mayEdit: true,
  sheet: { applicable: true, written: false, reason: 'Queued.' },
  ...over,
});

/** A form line's machine and URS. */
const line = (over: Partial<LineUrsState> = {}): LineUrsState => ({ ...noLineUrs(), ...over });

afterEach(() => { vi.restoreAllMocks(); });

describe('URS form: empty values and constants', () => {
  it('an empty URS has every field, nothing ticked, New Purchase, no machine', () => {
    const e = emptyUrs();
    expect(e.technicalSpecification).toBe('');
    expect(e.supplier1Rate).toBeNull();
    expect(e.finalSupplierId).toBeNull();
    expect(e.purchaseType).toBe('NEW_PURCHASE');
    expect(e.machineId).toBeNull();
    expect(Object.values(e.priorities)).toEqual([false, false, false, false, false, false]);
    expect(emptyUrsLabels()).toEqual({ supplier1Name: null, supplier2Name: null, finalSupplierName: null, machineNo: null });
  });

  it('two empty URS share nothing (ticking one does not tick the other)', () => {
    const a = emptyUrs();
    const b = emptyUrs();
    a.priorities.breakdown = true;
    expect(b.priorities.breakdown).toBe(false);
  });

  it('the six purposes of the owner\'s form, in its order', () => {
    expect(URS_PRIORITIES.map((p) => p.label)).toEqual([
      'Breakdown', 'Preventive Maintenance (PM)', 'Stock', 'Improvement', 'Red Tag', 'Project',
    ]);
    expect(purchaseTypeLabel('JOB_WORK')).toBe('Job Work');
    expect(purchaseTypeLabel('NEW_PURCHASE')).toBe('New Purchase');
    expect(purchaseTypeLabel(null)).toBe('New Purchase');
  });
});

describe('validateUrs: told before saving', () => {
  it('a filled form passes', () => {
    expect(validateUrs(filled())).toEqual({});
  });

  it('the technical specification is required (spaces are not a specification)', () => {
    expect(validateUrs(emptyUrs())).toEqual({
      technicalSpecification: 'Enter the technical specification / description: a URS needs it.',
    });
    expect(Object.keys(validateUrs(filled({ technicalSpecification: '   \n ' })))).toEqual(['technicalSpecification']);
  });

  it('a rate is a number of 0 or more with at most 4 decimals', () => {
    for (const bad of ['-1', '1.23456', 'abc', '12..5', '1e3']) {
      expect(validateUrs(filled({ supplier1Rate: bad })).supplier1Rate).toBe(
        'Supplier 1 rate must be a number of 0 or more, with at most 4 decimals (for example 125.50).',
      );
    }
    for (const good of ['0', '125.5', '1.2345', ' 99 ', '1,250.50', '12,50,000']) {
      expect(validateUrs(filled({ supplier1Rate: good }))).toEqual({});
    }
    expect(validateUrs(filled({ supplier2Rate: '1.23456' })).supplier2Rate).toMatch(/^Supplier 2 rate must be a number/);
  });

  it('a blank rate needs nothing', () => {
    expect(validateUrs(filled({ supplier1Rate: '', supplier2Rate: '   ', finalRate: null, supplier1Id: null, supplier2Id: null, finalSupplierId: null }))).toEqual({});
  });

  it('a rate needs its supplier (Final supplier is removed from URS)', () => {
    const e = validateUrs(filled({ supplier1Id: null, supplier2Id: null, finalSupplierId: null }));
    expect(e).toEqual({
      supplier1Rate: 'Choose Supplier 1 for this rate, or clear the rate.',
      supplier2Rate: 'Choose Supplier 2 for this rate, or clear the rate.',
    });
  });

  it('Supplier 2 is another supplier than Supplier 1', () => {
    expect(validateUrs(filled({ supplier2Id: 11 })).supplier2Id).toBe('Supplier 2 must be a different supplier from Supplier 1.');
    // The final supplier may be either of them.
    expect(validateUrs(filled({ finalSupplierId: 12 }))).toEqual({});
  });

  it('texts stay within the server\'s limits', () => {
    const long = (n: number) => 'x'.repeat(n);
    expect(validateUrs(filled({ technicalSpecification: long(URS_LIMITS.text) }))).toEqual({});
    expect(validateUrs(filled({ technicalSpecification: long(URS_LIMITS.text + 1) })).technicalSpecification).toBe(
      'The technical specification is too long: at most 4,000 characters.',
    );
    expect(validateUrs(filled({ additionalDetails: long(URS_LIMITS.text + 1) })).additionalDetails).toMatch(/^The additional details are too long/);
    expect(validateUrs(filled({ supplier2Quotation: long(URS_LIMITS.quotation + 1) })).supplier2Quotation).toMatch(/at most 500 characters/);
    expect(validateUrs(filled({ remarks: long(URS_LIMITS.remarks + 1) })).remarks).toMatch(/at most 1,000 characters/);
  });
});

describe('ursPayload: what is sent', () => {
  it('texts trimmed, a blank rate as null, thousands commas taken out, everything else as filled', () => {
    const sent = ursPayload(filled({
      supplier1Rate: ' 1,250.50 ', supplier2Rate: '  ', finalRate: '',
      technicalSpecification: '  NBR seal  ', supplier1Quotation: ' Q-1 ', remarks: ' note ',
    }));
    expect(sent.supplier1Rate).toBe('1250.50');
    expect(sent.supplier2Rate).toBeNull();
    expect(sent.finalRate).toBeNull();
    expect(sent.technicalSpecification).toBe('NBR seal');
    expect(sent.supplier1Quotation).toBe('Q-1');
    expect(sent.remarks).toBe('note');
    expect(sent.supplier1Id).toBe(11);
    expect(sent.supplier1UomId).toBe(3);
    expect(sent.machineId).toBe(7);
    expect(sent.priorities).toEqual({ breakdown: true, pm: false, stock: false, improvement: false, redTag: false, project: false });
    expect(Object.keys(sent).sort()).toEqual(Object.keys(emptyUrs()).sort());
  });

  it('an unknown purchase type goes as New Purchase; a missing tick as false; the form itself is not changed', () => {
    const form = filled({ purchaseType: 'OTHER' as never, priorities: { breakdown: true } as never, technicalSpecification: ' x ' });
    const sent = ursPayload(form);
    expect(sent.purchaseType).toBe('NEW_PURCHASE');
    expect(sent.priorities).toEqual({ breakdown: true, pm: false, stock: false, improvement: false, redTag: false, project: false });
    expect(form.technicalSpecification).toBe(' x ');
  });
});

describe('a saved URS back into the form', () => {
  it('ursFromView: rates without trailing zeros, ids as numbers, every tick, the purchase type and machine', () => {
    const form = ursFromView(savedView({ supplier1Id: '11' as never, machineId: '7' as never }));
    expect(form.supplier1Rate).toBe('125.5');
    expect(form.finalRate).toBe('120');
    expect(form.supplier2Rate).toBeNull();
    expect(form.supplier1Id).toBe(11);
    expect(form.machineId).toBe(7);
    expect(form.priorities).toEqual({ breakdown: false, pm: true, stock: false, improvement: false, redTag: true, project: false });
    expect(form.purchaseType).toBe('JOB_WORK');
    expect(form.remarks).toBe('Urgent');
    expect(validateUrs(form)).toEqual({});
  });

  it('ursFromView: missing texts and ticks read as blank and unticked', () => {
    const form = ursFromView(savedView({ technicalRemarks: null as never, priorities: undefined as never, purchaseType: undefined as never }));
    expect(form.technicalRemarks).toBe('');
    expect(Object.values(form.priorities).every((t) => t === false)).toBe(true);
    expect(form.purchaseType).toBe('NEW_PURCHASE');
  });

  it('ursLabelsFromView: the names shown for the ids', () => {
    expect(ursLabelsFromView(savedView())).toEqual({
      supplier1Name: 'Acme Seals', supplier2Name: null, finalSupplierName: 'Acme Seals', machineNo: 'PPA-11',
    });
  });

  it('saved and sent again unchanged, a URS sends Supplier 1 & 2 and clears Final supplier', () => {
    const sent = ursPayload(ursFromView(savedView()));
    expect(sent.supplier1Rate).toBe('125.5');
    expect(sent.finalSupplierId).toBeNull();
    expect(sent.finalRate).toBeNull();
    expect(sent.purchaseType).toBe('JOB_WORK');
    expect(sent.machineId).toBe(7);
  });
});

describe('a form line\'s machine and URS', () => {
  it('lineUrsFromServer: a saved line with a URS (GET /indents/:id, /purchase-orders/:id)', () => {
    const l = lineUrsFromServer({ machine_id: '7', machine_no: 'PPA-11', is_new_item: true, urs: savedView() });
    expect(l).toMatchObject({ machineId: 7, machineNo: 'PPA-11', ursId: 41, ursNo: 'URS/00041', ursDirty: false, isNewItem: true });
    expect(l.urs?.supplier1Rate).toBe('125.5');
    expect(l.ursLabels?.supplier1Name).toBe('Acme Seals');
  });

  it('lineUrsFromServer: a line without machine or URS', () => {
    expect(lineUrsFromServer({ machine_id: null, machine_no: '', urs: null })).toEqual(noLineUrs());
    expect(lineUrsFromServer({})).toEqual(noLineUrs());
  });

  it('lineUrsPayload: the machine always (null clears it), the URS only when filled or changed here', () => {
    expect(lineUrsPayload(line({ machineId: 7 }))).toEqual({ machineId: 7 });
    expect(lineUrsPayload(line())).toEqual({ machineId: null });
    // A saved URS not touched in this form is not sent again: the server keeps it.
    expect(lineUrsPayload(line({ machineId: 7, urs: filled(), ursId: 41, ursDirty: false }))).toEqual({ machineId: 7 });
    const sent = lineUrsPayload(line({ machineId: 7, urs: filled({ technicalSpecification: ' spec ' }), ursDirty: true }));
    expect(sent.machineId).toBe(7);
    expect(sent.urs?.technicalSpecification).toBe('spec');
  });

  it('keepLineUrs: an item changed keeps the line\'s machine and URS; whether it is new is asked again', () => {
    const before = line({ machineId: 7, machineNo: 'PPA-11', urs: filled(), ursId: 41, ursNo: 'URS/00041', ursDirty: true, isNewItem: true });
    expect(keepLineUrs(before)).toEqual({ ...before, isNewItem: false });
  });

  it('hasUrs: filled here or saved before', () => {
    expect(hasUrs(line())).toBe(false);
    expect(hasUrs(line({ urs: filled() }))).toBe(true);
    expect(hasUrs(line({ ursId: 41 }))).toBe(true);
  });

  it('ursMachineOf / ursDialogStart: the line\'s machine wins, else the URS keeps its own', () => {
    const withBoth = line({ machineId: 8, machineNo: 'PPA-12', urs: filled({ machineId: 7 }), ursLabels: { ...emptyUrsLabels(), machineNo: 'PPA-11' } });
    expect(ursMachineOf(withBoth)).toEqual({ id: 8, no: 'PPA-12' });
    expect(ursDialogStart(withBoth).value.machineId).toBe(8);
    expect(ursDialogStart(withBoth).labels.machineNo).toBe('PPA-12');

    const ursOnly = line({ urs: filled({ machineId: 7 }), ursLabels: { ...emptyUrsLabels(), machineNo: 'PPA-11' } });
    expect(ursMachineOf(ursOnly)).toEqual({ id: 7, no: 'PPA-11' });

    const none = line();
    expect(ursMachineOf(none)).toEqual({ id: null, no: null });
    const start = ursDialogStart(none);
    expect(start.value).toEqual(emptyUrs());
    expect(start.labels).toEqual(emptyUrsLabels());
  });

  it('withFilledUrs: the URS goes with the save; a machine changed in it becomes the line\'s', () => {
    const labels = { ...emptyUrsLabels(), machineNo: 'PPA-12' };
    expect(withFilledUrs(filled({ machineId: 7 }), labels, 7)).toEqual({ urs: filled({ machineId: 7 }), ursLabels: labels, ursDirty: true });
    expect(withFilledUrs(filled({ machineId: 8 }), labels, 7)).toMatchObject({ machineId: 8, machineNo: 'PPA-12', ursDirty: true });
    expect(withFilledUrs(filled({ machineId: null }), labels, 7)).toMatchObject({ machineId: null, machineNo: null });
  });

  it('withLineMachine: a URS held in the form follows a machine chosen; cleared, the URS keeps its own', () => {
    const l = line({ urs: filled({ machineId: 7 }), ursLabels: { ...emptyUrsLabels(), machineNo: 'PPA-11', supplier1Name: 'Acme' } });
    const chosen = withLineMachine(l, 8, 'PPA-12');
    expect(chosen.machineId).toBe(8);
    expect(chosen.urs?.machineId).toBe(8);
    expect(chosen.ursLabels).toEqual({ ...emptyUrsLabels(), machineNo: 'PPA-12', supplier1Name: 'Acme' });

    expect(withLineMachine(l, null, 'ignored')).toEqual({ machineId: null, machineNo: null });
    expect(withLineMachine(line(), 8, 'PPA-12')).toEqual({ machineId: 8, machineNo: 'PPA-12' });
  });

  it('linesMissingUrs and the URS button', () => {
    const lines = [
      { ...line({ isNewItem: true }), itemId: 1 },
      { ...line({ isNewItem: true, ursId: 41 }), itemId: 2 },
      { ...line({ isNewItem: false }), itemId: 3 },
      { ...line({ isNewItem: true, urs: filled() }), itemId: 4 },
    ];
    expect(linesMissingUrs(lines).map((l) => l.itemId)).toEqual([1]);
    expect(lines.map(ursButtonState)).toEqual(['required', 'filled', 'optional', 'filled']);
    expect(ursButtonState({ ...line({ isNewItem: true }), itemId: null })).toBe('none');
  });
});

describe('which items are new', () => {
  const check = (required: boolean, items: Record<string, boolean>): NewItemsCheck => ({
    required, items: Object.fromEntries(Object.entries(items).map(([k, isNew]) => [k, { isNew }])),
  });

  it('isNewItemIn: only while the URS is switched on, and only for an item the server called new', () => {
    expect(isNewItemIn(check(true, { 5: true, 6: false }), 5)).toBe(true);
    expect(isNewItemIn(check(true, { 5: true, 6: false }), 6)).toBe(false);
    expect(isNewItemIn(check(true, { 5: true }), 7)).toBe(false);
    expect(isNewItemIn(check(false, { 5: true }), 5)).toBe(false);
    expect(isNewItemIn(null, 5)).toBe(false);
  });

  it('lineNeedsUrs: a saved line with a URS never; else the check\'s word, else the page\'s is_new_item', () => {
    expect(lineNeedsUrs({ item_id: 5, is_new_item: true, urs: { id: 1 } }, check(true, { 5: true }))).toBe(false);
    expect(lineNeedsUrs({ item_id: '5', is_new_item: false, urs: null }, check(true, { 5: true }))).toBe(true);
    // The URS switched off: the page's raw is_new_item does not count.
    expect(lineNeedsUrs({ item_id: 5, is_new_item: true, urs: null }, check(false, { 5: true }))).toBe(false);
    expect(lineNeedsUrs({ item_id: 5, is_new_item: true }, undefined)).toBe(true);
    expect(lineNeedsUrs({ item_id: 5 }, undefined)).toBe(false);
  });
});

describe('the server\'s 422 issues on a save', () => {
  const errors = {
    'lines.0.indentQty': 'Enter a quantity.',
    'lines.2.urs': 'ITM-9 is a new item: fill its URS (suppliers, technical specification, priority, purchase type).',
    'lines.1.urs.supplier1Id': 'Choose Supplier 1 for the rate entered.',
    'lines.1.urs.technicalSpecification': 'Required.',
    'lines.3.machineId': 'That machine is not one of your department\'s.',
    'lines.10.urs': 'Also new.',
  };

  it('lineIssue: a line\'s URS or machine issue, exact or of one of its fields', () => {
    expect(lineIssue(errors, 2, 'urs')).toMatch(/^ITM-9 is a new item/);
    expect(lineIssue(errors, 1, 'urs')).toBe('Choose Supplier 1 for the rate entered.');
    expect(lineIssue(errors, 3, 'machineId')).toMatch(/not one of your department/);
    expect(lineIssue(errors, 0, 'urs')).toBeUndefined();
    expect(lineIssue(errors, -1, 'urs')).toBeUndefined();
    // Line 1 is not line 10.
    expect(lineIssue({ 'lines.10.urs': 'x' }, 1, 'urs')).toBeUndefined();
  });

  it('isUrsOrMachineIssue: those go to their own columns, the rest under the quantity', () => {
    expect(Object.keys(errors).filter(isUrsOrMachineIssue)).toEqual([
      'lines.2.urs', 'lines.1.urs.supplier1Id', 'lines.1.urs.technicalSpecification', 'lines.3.machineId', 'lines.10.urs',
    ]);
    expect(isUrsOrMachineIssue('lines.0.ursa')).toBe(false);
    expect(isUrsOrMachineIssue('urs')).toBe(false);
  });

  it('ursIssuesOf: one URS\'s issues by its own field names', () => {
    expect(ursIssuesOf(errors, 'lines.1.urs.')).toEqual({
      supplier1Id: 'Choose Supplier 1 for the rate entered.',
      technicalSpecification: 'Required.',
    });
    expect(ursIssuesOf(errors, 'lines.2.urs.')).toEqual({});
    // POST /urs and PUT /urs/:id: the fields at the top.
    expect(ursIssuesOf({ technicalSpecification: 'Required.', supplier2Id: 'Different.' }, '')).toEqual({
      technicalSpecification: 'Required.', supplier2Id: 'Different.',
    });
  });

  it('firstLineNeedingUrs: the lowest line number whose URS is refused or asked for', () => {
    expect(firstLineNeedingUrs(errors)).toBe(1);
    expect(firstLineNeedingUrs({ 'lines.10.urs': 'x', 'lines.9.urs.machineId': 'y' })).toBe(9);
    expect(firstLineNeedingUrs({ 'lines.0.indentQty': 'x', 'lines.3.machineId': 'y', urs: 'z' })).toBeNull();
  });

  it('missingUrsMessage: names the items and says what to press', () => {
    expect(missingUrsMessage([{ itemCode: 'ITM-9' }], 'indent', 'submitted')).toBe(
      'ITM-9 has URS Require enabled in Item Master: fill its URS before the indent is submitted. Use the red Fill URS button on its line.',
    );
    expect(missingUrsMessage([{ itemCode: 'ITM-9' }, { itemCode: '' }], 'purchase order', 'issued')).toBe(
      'ITM-9, An item have URS Require enabled in Item Master: fill their URS before the purchase order is issued. Use the red Fill URS buttons on their lines.',
    );
  });
});

describe('display and rights', () => {
  it('ursDocRights: an indent URS is the indent\'s to view and print, a Direct-PO URS the order\'s', () => {
    expect(ursDocRights('INDENT')).toEqual({ view: 'indent.view', print: 'indent.print' });
    expect(ursDocRights('PO')).toEqual({ view: 'po.view', print: 'po.print' });
  });

  it('machineLabel: the Machine No and its department', () => {
    expect(machineLabel({ name: 'PPA-11', departmentName: 'Press Shop' })).toBe('PPA-11 · Press Shop');
    expect(machineLabel({ name: 'PPA-11', departmentName: null })).toBe('PPA-11');
  });

  it('ursRateText: 2 decimals, or the 4 it was typed with', () => {
    expect(ursRateText('1250.5000')).toBe('₹1,250.50');
    expect(ursRateText('12.3456')).toBe('₹12.3456');
    expect(ursRateText('12.340')).toBe('₹12.34');
    expect(ursRateText('125000')).toBe('₹1,25,000.00');
    expect(ursRateText(null)).toBe('—');
    expect(ursRateText('  ')).toBe('—');
  });
});

describe('the URS requests', () => {
  it('checkNewItems: each item once, the document being edited named', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue({ required: true, items: {} });
    await checkNewItems([5, 3, 5, 0, -1, 2.5], { indentId: 9 });
    expect(get).toHaveBeenCalledWith('/urs/new-items?itemIds=5%2C3&indentId=9');
    await checkNewItems([4], { poId: 12 });
    expect(get).toHaveBeenLastCalledWith('/urs/new-items?itemIds=4&poId=12');
  });

  it('createUrs: the line and the whole form, as sent', async () => {
    const post = vi.spyOn(api, 'post').mockResolvedValue(savedView());
    await createUrs({ poLineId: 77 }, filled({ supplier1Rate: '1,250', technicalSpecification: ' spec ' }));
    const [path, body] = post.mock.calls[0]!;
    expect(path).toBe('/urs');
    expect(body).toMatchObject({ poLineId: 77, supplier1Rate: '1250', technicalSpecification: 'spec', machineId: 7 });
  });

  it('updateUrs: with the version the form was opened on (a later save by another is refused)', async () => {
    const put = vi.spyOn(api, 'put').mockResolvedValue(savedView());
    await updateUrs(41, filled(), '2026-12-05T08:30:00.123Z');
    expect(put.mock.calls[0]![0]).toBe('/urs/41');
    expect(put.mock.calls[0]![1]).toMatchObject({ expectedUpdatedAt: '2026-12-05T08:30:00.123Z', supplier1Rate: '125.50' });
    await updateUrs(41, filled(), null);
    expect(put.mock.calls[1]![1]).not.toHaveProperty('expectedUpdatedAt');
  });
});

describe('alignRail: the remove buttons stay beside their lines', () => {
  /** A table section of rows with these heights (only what alignRail reads and writes). */
  const section = (heights: number[]) => ({
    rows: heights.map((h) => ({ getBoundingClientRect: () => ({ height: h }), style: { height: '' } })),
  });
  const table = (head: number[], body: number[], foot: number[] | null) =>
    ({ tHead: section(head), tBodies: [section(body)], tFoot: foot ? section(foot) : null }) as unknown as HTMLTableElement;
  const heightsOf = (t: HTMLTableElement, part: 'tHead' | 'tFoot' | 'body') => {
    const s = (part === 'body' ? t.tBodies[0] : t[part]) as unknown as { rows: { style: { height: string } }[] };
    return s.rows.map((r) => r.style.height);
  };

  it('each rail row as tall as the line beside it; rows the rail lacks are left alone', () => {
    const main = table([40], [52, 90.5, 52], [44]);
    const rail = table([0], [0, 0], [0]);
    alignRail(main, rail);
    expect(heightsOf(rail, 'tHead')).toEqual(['40px']);
    expect(heightsOf(rail, 'body')).toEqual(['52px', '90.5px']);
    expect(heightsOf(rail, 'tFoot')).toEqual(['44px']);
    // The lines table itself is never written.
    expect(heightsOf(main, 'body')).toEqual(['', '', '']);
  });

  it('nothing to align: no table, no rail, or a section missing on one side', () => {
    expect(() => alignRail(null, null)).not.toThrow();
    const rail = table([0], [0], [0]);
    expect(() => alignRail(table([40], [52], null), rail)).not.toThrow();
    expect(heightsOf(rail, 'tFoot')).toEqual(['']);
  });
});

describe('Maintenance-only URS gating (owner 8-Dec-2026)', () => {
  it('isUrsDepartment checks server departmentIds first and falls back to Maintenance/Maint name', () => {
    expect(isUrsDepartment(29, [29, 39378], 'STORE')).toBe(true);
    expect(isUrsDepartment(12, [29, 39378], 'MAINTENANCE')).toBe(false);
    expect(isUrsDepartment(null, [29, 39378], 'MAINT')).toBe(false);
    expect(isUrsDepartment(12, null, 'Maintenance Department')).toBe(true);
    expect(isUrsDepartment(12, undefined, 'MAINT')).toBe(true);
    expect(isUrsDepartment(12, undefined, 'Production')).toBe(false);
  });

  it('linesMissingUrs respects takesUrs predicate so non-Maintenance lines are never blocked', () => {
    const maint = line({ isNewItem: true, machineDepartmentId: 29 });
    const other = line({ isNewItem: true, machineDepartmentId: 10 });
    expect(linesMissingUrs([maint, other], (l) => isUrsDepartment(l.machineDepartmentId, [29]))).toEqual([maint]);
    expect(linesMissingUrs([other], (l) => isUrsDepartment(l.machineDepartmentId, [29]))).toEqual([]);
  });
});
