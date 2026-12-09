import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TermsMultiSelect, TermsOptionList } from './TermsMultiSelect';
import { PoTermsEditor } from './PoTermsEditor';
import {
  toDrafts, filterTermOptions, toggleMasterTerm, termsBlocks, pickedSummary, notInMasterNow, termsPayload,
  type PoTermRow, type TermOption, type TermsTypeOption,
} from '../../lib/poTerms';

/**
 * Owner 2026-12-03: on the PO form every Terms Type has a searchable multi-select of its terms;
 * any number can be chosen, they are saved in the order chosen, and come back on edit.
 */
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

const opt = (id: number, code: string, t: string, extra: Partial<TermOption> = {}): TermOption => ({
  id, code, text: t, isDefault: false, isIncomplete: false, needsReview: false, reviewNote: '', version: 1, ...extra,
});
const typeOf = (id: number, name: string, sortOrder: number, terms: TermOption[], allowMultiple = true): TermsTypeOption => ({
  id, code: name.toUpperCase().replace(/\W+/g, '_'), name, sortOrder, allowMultiple, isRequired: false, terms,
});

const LONG = '25% Advance along with PO, 25% After 1 Month Of PO, 40% After successfull trial at your premises at 4000 A, 10% After successfull installation and trial at our premises.';
const delivery = typeOf(1, 'Delivery Terms', 10, [opt(11, 'DT1', 'Within One Week.'), opt(12, 'DT2', 'Within 3 To 4 Weeks.'), opt(13, 'DT3', 'Immediate.')]);
const payment = typeOf(5, 'Payment Terms', 50, [
  opt(51, 'PT', '30 Days After Receiving Material At Our Premises.'),
  opt(52, 'PT2', '45 Days After Receiving Material At Our Premises.'),
  opt(53, 'PT3', '60 Days After Receiving Material At Our Premises.'),
  opt(54, 'PT25', LONG, { isIncomplete: true }),
]);
const warranty = typeOf(7, 'Warranty', 70, [opt(71, 'WT1', '12 Months From Date Of Commisioning.')]);
const insurance = typeOf(4, 'Insurance Scope', 40, [opt(41, 'INSU', 'In Your Scope.'), opt(42, 'INSU2', 'In Our Scope.')], false);
const OPTIONS = [delivery, insurance, payment, warranty];

describe('the search of a type\'s list', () => {
  it('finds every word typed in the code or the text, in any order and case; blank lists all in the master\'s order', () => {
    expect(filterTermOptions(payment.terms, '').map((t) => t.code)).toEqual(['PT', 'PT2', 'PT3', 'PT25']);
    expect(filterTermOptions(payment.terms, '  60 days ').map((t) => t.code)).toEqual(['PT3']);
    expect(filterTermOptions(payment.terms, 'premises 45').map((t) => t.code)).toEqual(['PT2']);
    expect(filterTermOptions(payment.terms, 'pt2').map((t) => t.code)).toEqual(['PT2', 'PT25']);
    expect(filterTermOptions(payment.terms, 'INSTALLATION trial').map((t) => t.code)).toEqual(['PT25']);
    expect(filterTermOptions(payment.terms, 'nothing like this')).toEqual([]);
  });
});

describe('ticking terms of a type', () => {
  it('adds any number of them in the order ticked, and unticking takes one off', () => {
    let rows = toDrafts([]);
    for (const code of ['PT3', 'PT', 'PT25']) rows = toggleMasterTerm(rows, payment, payment.terms.find((t) => t.code === code)!).rows;
    rows = toggleMasterTerm(rows, delivery, delivery.terms[1]!).rows;
    rows = toggleMasterTerm(rows, warranty, warranty.terms[0]!).rows;
    rows = toggleMasterTerm(rows, delivery, delivery.terms[0]!).rows;
    // Saved type by type in print order, each type's terms in the order ticked.
    expect(termsPayload(rows).map((r) => `${r.termsTypeId}:${r.termId}`)).toEqual(['1:12', '1:11', '5:53', '5:51', '5:54', '7:71']);
    expect(rows.every((r) => r.source === 'MANUAL_PICK')).toBe(true);
    expect(rows.find((r) => r.termCode === 'PT25')).toMatchObject({ text: LONG, isIncomplete: true });

    const off = toggleMasterTerm(rows, payment, payment.terms[0]!);
    expect(off.outcome).toBe('removed');
    expect(termsPayload(off.rows).map((r) => r.termId)).toEqual([12, 11, 53, 54, 71]);
    // Ticked again it goes last among its type.
    const back = toggleMasterTerm(off.rows, payment, payment.terms[0]!);
    expect(back.outcome).toBe('added');
    expect(termsPayload(back.rows).map((r) => r.termId)).toEqual([12, 11, 53, 54, 51, 71]);
  });

  it('replaces the row of a type that takes one term', () => {
    const one = toggleMasterTerm(toDrafts([]), insurance, insurance.terms[0]!);
    const two = toggleMasterTerm(one.rows, insurance, insurance.terms[1]!);
    expect(two.outcome).toBe('replaced');
    expect(two.rows.map((r) => r.termCode)).toEqual(['INSU2']);
  });
});

const saved = (typeSortOrder: number, typeName: string, termsTypeId: number, termId: number | null, termCode: string, t: string,
  extra: Partial<PoTermRow> = {}): PoTermRow => ({
  termsTypeId, typeCode: typeName.toUpperCase(), typeName, typeSortOrder, termId, termCode, termVersion: 1, text: t,
  source: 'SUPPLIER', isIncomplete: false, ...extra,
});

describe('the blocks of the form', () => {
  it('gives every active type its block in print order, and keeps a saved row of a type switched off since', () => {
    const rows = toDrafts([
      saved(50, 'Payment Terms', 5, 53, 'PT3', '60 Days After Receiving Material At Our Premises.'),
      saved(50, 'Payment Terms', 5, 59, 'PT9', 'A term switched off in the master since.'),
      saved(95, 'Bank Details', 9, 91, 'BNK1', 'RTGS only.'),
      saved(10, 'Delivery Terms', 1, null, '', 'Two weeks from the drawing approval.', { source: 'MANUAL_TEXT' }),
    ]);
    const blocks = termsBlocks(rows, OPTIONS);
    expect(blocks.map((b) => [b.typeName, b.type ? 'list' : 'no list', b.rows.map((r) => r.termCode || 'own text')])).toEqual([
      ['Delivery Terms', 'list', ['own text']],
      ['Insurance Scope', 'list', []],
      ['Payment Terms', 'list', ['PT3', 'PT9']],
      ['Warranty', 'list', []],
      ['Bank Details', 'no list', ['BNK1']],
    ]);
    expect(pickedSummary(blocks[2]!.rows)).toBe('2 selected: PT3, PT9');
    expect(pickedSummary(blocks[0]!.rows)).toBe('1 selected: own text');
    expect(pickedSummary([])).toBe('');
    expect(notInMasterNow(blocks[2]!.rows[1]!, payment)).toBe(true);
    expect(notInMasterNow(blocks[2]!.rows[0]!, payment)).toBe(false);
    expect(notInMasterNow(blocks[0]!.rows[0]!, delivery)).toBe(false); // a typed text has no master term
  });
});

describe('the multi-select', () => {
  it('lists every term of the type in full, the ones on the PO ticked', () => {
    const html = renderToStaticMarkup(createElement(TermsOptionList, {
      listId: 'pt', terms: payment.terms, picked: new Set([51, 54]), highlight: 0, onToggle: () => undefined, emptyText: 'none',
    }));
    expect(html).toContain('role="listbox"');
    expect(html).toContain('aria-multiselectable="true"');
    const options = [...html.matchAll(/<button[^>]*aria-selected="(true|false)"[^>]*>([\s\S]*?)<\/button>/g)].map((m) => [m[1], decode(text(m[2]!))]);
    expect(options).toEqual([
      ['true', 'PT 30 Days After Receiving Material At Our Premises.'],
      ['false', 'PT2 45 Days After Receiving Material At Our Premises.'],
      ['false', 'PT3 60 Days After Receiving Material At Our Premises.'],
      ['true', `PT25 incomplete text ${LONG}`],
    ]);
    const none = renderToStaticMarkup(createElement(TermsOptionList, {
      listId: 'x', terms: [], picked: new Set<number>(), highlight: 0, onToggle: () => undefined, emptyText: 'No Payment Terms term matches "zz".',
    }));
    expect(decode(text(none))).toBe('No Payment Terms term matches "zz".');
  });

  it('says what is chosen when closed, or invites a choice', () => {
    const closed = (summary: string, type = payment) => renderToStaticMarkup(createElement(TermsMultiSelect, {
      type, picked: [], summary, onToggle: () => undefined,
    }));
    expect(closed('2 selected: PT, PT25')).toContain('aria-haspopup="listbox"');
    expect(text(closed('2 selected: PT, PT25'))).toBe('2 selected: PT, PT25');
    expect(text(closed(''))).toBe('Choose Payment Terms…');
    expect(text(closed('', typeOf(9, 'Bank Details', 95, [])))).toBe('No terms of this type in the master');
  });
});

describe('PoTermsEditor (editable, on the PO form and in an amendment)', () => {
  it('shows a multi-select for every type and the PO\'s rows under it, numbered as they print', () => {
    const rows = toDrafts([
      saved(50, 'Payment Terms', 5, 53, 'PT3', '60 Days After Receiving Material At Our Premises.'),
      saved(50, 'Payment Terms', 5, 51, 'PT', '30 Days After Receiving Material At Our Premises.', { source: 'MANUAL_PICK' }),
      saved(50, 'Payment Terms', 5, 59, 'PT9', 'A term switched off in the master since.'),
      saved(70, 'Warranty', 7, 71, 'WT1', '12 Months From Date Of Commisioning.', { source: 'DEFAULT' }),
    ]);
    const html = renderToStaticMarkup(createElement(PoTermsEditor, { rows, editable: true, options: OPTIONS, onChange: () => undefined }));
    const sections = [...html.matchAll(/<section aria-label="([^"]+)"/g)].map((m) => decode(m[1]!));
    expect(sections).toEqual(['Delivery Terms', 'Insurance Scope', 'Payment Terms', 'Warranty']);
    expect([...html.matchAll(/aria-haspopup="listbox"/g)]).toHaveLength(4);
    expect(decode(html)).toContain('aria-label="Payment Terms: choose terms (3 selected: PT3, PT, PT9)"');
    expect(text(html)).toContain('Choose Delivery Terms…');
    expect(text(html)).toContain('0 on this PO · 2 in the master · one term per PO');
    const payRows = /<table[^>]*aria-label="Payment Terms on this purchase order"[^>]*>([\s\S]*?)<\/table>/.exec(html)![1]!;
    expect((payRows.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) ?? []).map((tr) => decode(text(tr)))).toEqual([
      '1. PT3 60 Days After Receiving Material At Our Premises. Supplier',
      '2. PT 30 Days After Receiving Material At Our Premises. Added',
      '3. PT9 A term switched off in the master since. Supplier Not in the master now',
    ]);
    expect(html).toContain('aria-label="Move up"');
    expect(html).toContain('aria-label="Remove"');
    // The single "Add a term" control of before is gone: each type has its own list.
    expect(html).not.toContain('Add term');
  });

  it('waits for the master before it offers the lists', () => {
    const html = renderToStaticMarkup(createElement(PoTermsEditor, { rows: [], editable: true, onChange: () => undefined }));
    expect(decode(text(html))).toBe('Loading the Terms & Conditions master…');
  });
});
