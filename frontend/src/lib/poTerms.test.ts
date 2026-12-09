import { describe, it, expect } from 'vitest';
import {
  toDrafts, inPrintOrder, groupTermsByType, termsPayload, sameTerms, paymentTermsSummary, moveTerm, editTermText,
  addMasterTerm, addTypedTerm, removeTerm, isEdited, masterChangedSince, sourceLabel, onSupplierChange, incompleteTerms,
  type PoTermRow, type TermsTypeOption,
} from './poTerms';

/**
 * A PO's Terms & Conditions on the form (migration 078; owner 2026-12-02: supplier-wise terms
 * filled in automatically). The server re-checks every row; these are the screen's own rules.
 */
const row = (typeSortOrder: number, typeName: string, termCode: string, text: string, extra: Partial<PoTermRow> = {}): PoTermRow => ({
  termsTypeId: typeSortOrder, typeCode: typeName === 'Payment Terms' ? 'PAYMENT' : typeName.toUpperCase().replace(/\W+/g, '_'),
  typeName, typeSortOrder, termId: termCode ? typeSortOrder * 100 + termCode.length : null, termCode, termVersion: 1, text,
  source: 'DEFAULT', isIncomplete: false, ...extra,
});

const delivery = row(10, 'Delivery Terms', 'DT1', 'Within One Week.', { source: 'SUPPLIER', termId: 1001 });
const payment = row(50, 'Payment Terms', 'PT', '30 Days After Receiving Material At Our Premises.', { source: 'SUPPLIER', termId: 5001 });
const payment2 = row(50, 'Payment Terms', 'PT2', '45 Days After Receiving Material At Our Premises.', { termId: 5002 });
const general = row(100, 'General Terms', 'GT1', 'Taxes As Per GST.', { termId: 10001 });
const ack = row(110, 'Order Acknowledgement', 'ODA', 'Kindly Acknowledge The Receipt Of PO.', { termId: 11001 });

const warrantyType: TermsTypeOption = {
  id: 70, code: 'WARRANTY', name: 'Warranty', sortOrder: 70, allowMultiple: true, isRequired: false,
  terms: [{ id: 7001, code: 'WR1', text: '12 Months From Date Of Commisioning.', isDefault: false, isIncomplete: false, needsReview: false, reviewNote: '', version: 1 }],
};
const paymentType: TermsTypeOption = {
  id: 50, code: 'PAYMENT', name: 'Payment Terms', sortOrder: 50, allowMultiple: false, isRequired: false,
  terms: [{ id: 5009, code: 'PT19', text: '50% of the total amount of certification as an advance', isDefault: false, isIncomplete: true, needsReview: false, reviewNote: 'cut off', version: 1 }],
};

describe('PO terms on the form', () => {
  it('gives every row its own key, even for a thousand rows made in one go', () => {
    const many = toDrafts(Array.from({ length: 1000 }, (_, i) => row(10, 'Delivery Terms', `D${i}`, `Text ${i}`)));
    expect(new Set(many.map((r) => r.uid)).size).toBe(1000);
    // A row filled in from the master carries the master text; a typed one has none.
    const [fromMaster, typed] = toDrafts([delivery, row(50, 'Payment Terms', '', 'Net 30 Days', { termId: null })]);
    expect(fromMaster!.masterText).toBe('Within One Week.');
    expect(typed!.masterText).toBeNull();
  });

  it('prints type by type in the master\'s order, keeping the order given within a type', () => {
    const rows = [ack, payment2, delivery, payment, general];
    expect(inPrintOrder(rows).map((r) => r.termCode)).toEqual(['DT1', 'PT2', 'PT', 'GT1', 'ODA']);
    expect(groupTermsByType(rows).map((g) => [g.typeName, g.rows.map((r) => r.termCode)])).toEqual([
      ['Delivery Terms', ['DT1']], ['Payment Terms', ['PT2', 'PT']], ['General Terms', ['GT1']], ['Order Acknowledgement', ['ODA']],
    ]);
  });

  it('sends the rows in print order with their text trimmed', () => {
    expect(termsPayload([general, { ...delivery, text: '  Within One Week.  ' }])).toEqual([
      { termId: 1001, termsTypeId: 10, text: 'Within One Week.' },
      { termId: 10001, termsTypeId: 100, text: 'Taxes As Per GST.' },
    ]);
  });

  it('tells an edited text or a new order within a type from the same terms', () => {
    const base = [delivery, payment, payment2, general];
    expect(sameTerms(base, [general, payment, payment2, delivery])).toBe(true); // only the type order differs
    expect(sameTerms(base, [delivery, payment2, payment, general])).toBe(false); // reordered within Payment Terms
    expect(sameTerms(base, [{ ...delivery, text: 'Within Two Weeks.' }, payment, payment2, general])).toBe(false);
    expect(sameTerms(base, [delivery, payment, general])).toBe(false);
  });

  it('makes the payment terms of its Payment Terms rows', () => {
    expect(paymentTermsSummary([general, payment2, delivery, payment])).toBe(`${payment2.text}; ${payment.text}`);
    expect(paymentTermsSummary([delivery, general])).toBe('');
  });

  it('moves a row only among the rows of its own type', () => {
    const rows = toDrafts([delivery, payment, payment2, general]);
    const pt2 = rows[2]!.uid;
    expect(moveTerm(rows, pt2, -1).map((r) => r.termCode)).toEqual(['DT1', 'PT2', 'PT', 'GT1']);
    expect(moveTerm(rows, pt2, 1).map((r) => r.termCode)).toEqual(['DT1', 'PT', 'PT2', 'GT1']); // GT1 is another type
    expect(moveTerm(rows, rows[0]!.uid, -1).map((r) => r.termCode)).toEqual(['DT1', 'PT', 'PT2', 'GT1']);
  });

  it('marks an edited text, and counts it as the master term again when it is typed back', () => {
    const rows = toDrafts([delivery, general]);
    const edited = editTermText(rows, rows[0]!.uid, 'Within Two Weeks.');
    expect(isEdited(edited[0]!)).toBe(true);
    expect(sourceLabel(edited[0]!)).toBe('Edited');
    const back = editTermText(edited, rows[0]!.uid, 'Within One Week.');
    expect(isEdited(back[0]!)).toBe(false);
    expect(sourceLabel(back[0]!)).toBe('Supplier');
    expect(removeTerm(back, rows[1]!.uid).map((r) => r.termCode)).toEqual(['DT1']);
  });

  it('on a saved PO, tells a text edited on the PO from a master text changed since', () => {
    const [kept, edited] = toDrafts([
      { ...delivery, masterText: 'Within Two Weeks.' }, // the master changed after the PO kept its copy
      { ...general, source: 'MANUAL_TEXT', text: 'Taxes extra.', masterText: general.text },
    ]);
    expect([isEdited(kept!), masterChangedSince(kept!), sourceLabel(kept!)]).toEqual([false, true, 'Supplier']);
    expect([isEdited(edited!), masterChangedSince(edited!), sourceLabel(edited!)]).toEqual([true, false, 'Edited']);
    // "Restore master text" brings the master's text now.
    const restored = editTermText([edited!], edited!.uid, edited!.masterText!);
    expect(isEdited(restored[0]!)).toBe(false);
  });

  it('clears the incomplete flag of a text completed on the PO, and brings it back with the text', () => {
    const [cut] = toDrafts([{ ...payment2, isIncomplete: true }]);
    const completed = editTermText([cut!], cut!.uid, `${cut!.text} Balance on delivery.`);
    expect(completed[0]!.isIncomplete).toBe(false);
    expect(editTermText(completed, cut!.uid, cut!.text)[0]!.isIncomplete).toBe(true);
  });

  it('adds a master term once, in its place, and replaces the row of a one-term type', () => {
    const rows = toDrafts([delivery, payment, general]);
    const added = addMasterTerm(rows, warrantyType, warrantyType.terms[0]!);
    expect(added.outcome).toBe('added');
    expect(added.rows.map((r) => r.termCode)).toEqual(['DT1', 'PT', 'WR1', 'GT1']);
    expect(addMasterTerm(added.rows, warrantyType, warrantyType.terms[0]!).outcome).toBe('duplicate');

    const replaced = addMasterTerm(rows, paymentType, paymentType.terms[0]!);
    expect(replaced.outcome).toBe('replaced');
    expect(replaced.rows.map((r) => r.termCode)).toEqual(['DT1', 'PT19', 'GT1']);
    // Its text was cut off in the source list: the row says so.
    expect(incompleteTerms(replaced.rows).map((r) => r.termCode)).toEqual(['PT19']);

    const typed = addTypedTerm(rows, warrantyType, '  Two years from supply.  ');
    expect(typed.map((r) => [r.termCode, r.text, r.source])).toContainEqual(['', 'Two years from supply.', 'MANUAL_TEXT']);
  });

  it('replaces the terms on a change of supplier unless they were changed by hand, then asks first', () => {
    const filledIn = [delivery, general];
    expect(onSupplierChange(false, [general], filledIn)).toBe('replace');
    expect(onSupplierChange(true, [general, delivery], filledIn)).toBe('replace'); // changed back to what was filled in
    expect(onSupplierChange(true, [general], filledIn)).toBe('confirm');
    expect(onSupplierChange(true, [general], null)).toBe('confirm');
  });
});
