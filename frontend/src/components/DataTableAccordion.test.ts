import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DataTable, type Column, type DataTableProps } from './DataTable';

interface TestRow {
  id: number;
  code: string;
  name: string;
}

describe('DataTable Universal Accordion (Smart Work Queue)', () => {
  const columns: Column<TestRow>[] = [
    { key: 'code', header: 'Code', render: (r) => r.code },
    { key: 'name', header: 'Name', render: (r) => r.name },
  ];

  const rows: TestRow[] = [
    { id: 1, code: 'PO-001', name: 'Alpha Industrial' },
    { id: 2, code: 'PO-002', name: 'Beta Supplies' },
  ];

  it('renders expander column and buttons when renderSubRow is provided', () => {
    const html = renderToStaticMarkup(
      createElement<DataTableProps<TestRow>>(DataTable, {
        columns,
        rows,
        rowKey: (r: TestRow) => r.id,
        renderSubRow: (r: TestRow) => createElement('div', { className: 'subrow-content' }, `Details for ${r.code}`),
      }),
    );

    // Expect expander th in thead
    expect(html).toContain('aria-label="Expand"');
    // Expect expander button in each row
    expect(html).toContain('aria-label="Expand row"');
    expect(html).toContain('aria-expanded="false"');
    // Expect "Expand all" button in toolbar
    expect(html).toContain('Expand all');
    // When collapsed, sub-row content should not be rendered
    expect(html).not.toContain('subrow-content');
  });

  it('renders expanded sub-row when row is in expandedKeys', () => {
    const html = renderToStaticMarkup(
      createElement<DataTableProps<TestRow>>(DataTable, {
        columns,
        rows,
        rowKey: (r: TestRow) => r.id,
        expandedKeys: new Set([1]),
        renderSubRow: (r: TestRow) => createElement('div', { className: 'subrow-content' }, `Details for ${r.code}`),
      }),
    );

    // Row 1 should have Collapse row and aria-expanded=true
    expect(html).toContain('aria-label="Collapse row"');
    expect(html).toContain('aria-expanded="true"');
    // Sub-row content for Row 1 must appear
    expect(html).toContain('subrow-content');
    expect(html).toContain('Details for PO-001');
    // Row 2 should still be collapsed
    expect(html).not.toContain('Details for PO-002');
  });

  it('renders all sub-rows when all keys are expanded', () => {
    const html = renderToStaticMarkup(
      createElement<DataTableProps<TestRow>>(DataTable, {
        columns,
        rows,
        rowKey: (r: TestRow) => r.id,
        expandedKeys: new Set([1, 2]),
        renderSubRow: (r: TestRow) => createElement('div', { className: 'subrow-content' }, `Details for ${r.code}`),
      }),
    );

    // Both sub-row contents must appear
    expect(html).toContain('Details for PO-001');
    expect(html).toContain('Details for PO-002');
    // Toolbar should show Collapse all when all rows are expanded
    expect(html).toContain('Collapse all');
  });

  it('does not render expander column when renderSubRow is omitted', () => {
    const html = renderToStaticMarkup(
      createElement<DataTableProps<TestRow>>(DataTable, {
        columns,
        rows,
        rowKey: (r: TestRow) => r.id,
      }),
    );

    expect(html).not.toContain('aria-label="Expand"');
    expect(html).not.toContain('aria-label="Expand row"');
    expect(html).not.toContain('Expand all');
  });
});
