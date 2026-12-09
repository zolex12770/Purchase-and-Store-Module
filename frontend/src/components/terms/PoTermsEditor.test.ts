import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PoTermsEditor } from './PoTermsEditor';
import { toDrafts, type PoTermRow } from '../../lib/poTerms';

/** The text a reader gets, tags removed. */
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const rowsOf = (html: string) => (html.match(/<tr[^>]*>.*?<\/tr>/g) ?? []).map(text);

const row = (typeSortOrder: number, typeName: string, termCode: string, termText: string, extra: Partial<PoTermRow> = {}): PoTermRow => ({
  termsTypeId: typeSortOrder, typeCode: typeName.toUpperCase(), typeName, typeSortOrder, termId: termCode ? typeSortOrder * 10 + termCode.length : null,
  termCode, termVersion: 1, text: termText, source: 'DEFAULT', isIncomplete: false, ...extra,
});

/** A PO's terms as it prints them (migration 078): "type : text", the type once per group, in print order. */
describe('PoTermsEditor (read-only, as on the PO page)', () => {
  it('groups the rows by type in print order, naming each type once, with where each row came from', () => {
    const html = renderToStaticMarkup(createElement(PoTermsEditor, {
      editable: false,
      rows: toDrafts([
        row(110, 'Order Acknowledgement', 'ODA', 'Kindly Acknowledge The Receipt Of PO.'),
        row(50, 'Payment Terms', 'PT2', '45 Days After Receiving Material.', { source: 'SUPPLIER' }),
        row(50, 'Payment Terms', '', 'Net 30 Days', { source: 'SUPPLIER', termId: null }),
        row(10, 'Delivery Terms', 'PT19', '50% of the total amount of certification', { source: 'MANUAL_PICK', isIncomplete: true }),
      ]),
    }));
    expect(rowsOf(html)).toEqual([
      'Delivery Terms PT19 50% of the total amount of certification Added Incomplete text',
      'Payment Terms PT2 45 Days After Receiving Material. Supplier',
      '— Net 30 Days Supplier',
      'Order Acknowledgement ODA Kindly Acknowledge The Receipt Of PO. Default',
    ]);
    // No editing controls on a read-only view.
    expect(html).not.toContain('Move up');
    expect(html).not.toContain('Add term');
  });

  it('says when the master text has changed since the order kept its own', () => {
    const html = renderToStaticMarkup(createElement(PoTermsEditor, {
      editable: false,
      rows: toDrafts([row(10, 'Delivery Terms', 'DT2', 'Within 3 To 4 Weeks.', { source: 'SUPPLIER', masterText: 'Within 4 weeks.' })]),
    }));
    expect(text(html)).toContain('The master text has changed since; this order keeps its own.');
  });

  it('shows its empty text when there are no terms', () => {
    const html = renderToStaticMarkup(createElement(PoTermsEditor, { editable: false, rows: [], emptyText: 'No terms on this purchase order.' }));
    expect(text(html)).toBe('No terms on this purchase order.');
  });
});
