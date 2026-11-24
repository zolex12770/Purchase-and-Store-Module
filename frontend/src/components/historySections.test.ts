import { describe, it, expect } from 'vitest';
import {
  CONTEXT_SECTIONS, CONTEXT_TITLES, HISTORY_SECTIONS, MISSING, cellText, cellValue, isKnownSection, sectionCountLabel,
  type HistoryContext, type HistoryRow,
} from './historySections';

const CONTEXTS: HistoryContext[] = ['indent', 'po', 'grn', 'requisition', 'direct_issue'];

describe('item history sections', () => {
  it('every section any context can show has a renderer, with columns and a row key', () => {
    for (const c of CONTEXTS) {
      expect(CONTEXT_TITLES[c], c).toBeTruthy();
      for (const key of CONTEXT_SECTIONS[c]) {
        expect(isKnownSection(key), `${c}/${key}`).toBe(true);
        expect(HISTORY_SECTIONS[key].columns.length, key).toBeGreaterThan(0);
        expect(typeof HISTORY_SECTIONS[key].rowKey, key).toBe('function');
      }
    }
    expect(isKnownSection('something_new')).toBe(false);
  });

  it('the indent context shows the indent section only, and the PO context everything', () => {
    expect(CONTEXT_SECTIONS.indent).toEqual(['indent']);
    expect(CONTEXT_SECTIONS.po).toEqual(['indent', 'po', 'grn', 'qc', 'requisition', 'issue', 'stock', 'movement']);
    // The indent table draws no rate or value column.
    expect(HISTORY_SECTIONS.indent.columns.some((c) => c.kind === 'money')).toBe(false);
  });

  it('rows stay distinct when one PO holds the item on two lines', () => {
    // 79 (PO, item) pairs sit on more than one line in production; the old table keyed on po_id.
    const rows: HistoryRow[] = [
      { po_line_id: 11, po_id: 5, po_no: 'PO/1', po_qty: '10' },
      { po_line_id: 12, po_id: 5, po_no: 'PO/1', po_qty: '4' },
      { po_line_id: 13, po_id: 6, po_no: 'PO/2', po_qty: '1' },
    ];
    const keys = rows.map(HISTORY_SECTIONS.po.rowKey);
    expect(new Set(keys).size).toBe(rows.length);
  });

  it('issue rows from a requisition slip and a direct issue with the same line id stay distinct', () => {
    const rows: HistoryRow[] = [
      { row_key: 'R-7', issue_kind: 'REQUISITION', line_id: 7 },
      { row_key: 'D-7', issue_kind: 'DIRECT', line_id: 7 },
    ];
    expect(new Set(rows.map(HISTORY_SECTIONS.issue.rowKey)).size).toBe(2);
    const kind = HISTORY_SECTIONS.issue.columns.find((c) => c.key === 'issue_kind')!;
    expect(cellValue(kind, rows[1]!)).toBe('Direct issue');
  });

  it('row keys are unique across every section for distinct line ids', () => {
    const idField: Record<string, string> = {
      indent: 'indent_line_id', po: 'po_line_id', grn: 'grn_line_id', qc: 'grn_line_id', requisition: 'requisition_line_id',
      issue: 'row_key', stock: 'mlnId', movement: 'ledger_id', receipt: 'mln_id',
    };
    for (const [key, field] of Object.entries(idField)) {
      const r = HISTORY_SECTIONS[key as keyof typeof HISTORY_SECTIONS];
      const keys = [1, 2, 3].map((n) => r.rowKey({ [field]: n }));
      expect(new Set(keys).size, key).toBe(3);
      expect(keys.some((k) => k.includes('undefined')), key).toBe(false);
    }
  });

  it('a store-sheet receipt without a PO shows "—" for the PO, never a blank or 0', () => {
    const po = HISTORY_SECTIONS.grn.columns.find((c) => c.key === 'po_no')!;
    expect(cellText(po.kind, null)).toBe(MISSING);
    expect(cellText('qty', null)).toBe(MISSING);
    expect(cellText('qty', undefined)).toBe(MISSING);
    expect(cellText('money', '')).toBe(MISSING);
    expect(cellText('qty', '0')).toBe('0');
    expect(cellText('qty', '1234567.5')).toBe('12,34,567.5');
    expect(cellText('yesno', true)).toBe('Yes');
  });

  it('says how many records a section has and how many it shows', () => {
    expect(sectionCountLabel(0, 0)).toBe('No records');
    expect(sectionCountLabel(3, 3)).toBe('3 records');
    expect(sectionCountLabel(1, 1)).toBe('1 record');
    expect(sectionCountLabel(10, 84)).toBe('Latest 10 of 84');
  });
});
