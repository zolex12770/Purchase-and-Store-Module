import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DataTable, type Column, type DataTableProps } from './DataTable';

interface Row { id: number; no: string; qty: number }

const columns: Column<Row>[] = [
  { key: 'no', header: 'Document no', render: (r) => r.no },
  { key: 'qty', header: 'Qty', align: 'right', render: (r) => String(r.qty) },
];
const rows: Row[] = [{ id: 1, no: 'ZI/0001', qty: 5 }, { id: 2, no: 'ZI/0002', qty: 7 }];

const render = (props: Partial<DataTableProps<Row>>) => renderToStaticMarkup(
  createElement<DataTableProps<Row>>(DataTable, { columns, rows, rowKey: (r: Row) => r.id, ...props }),
);
const count = (html: string, needle: string) => html.split(needle).length - 1;

describe('DataTable bulk selection (owner, 2-Dec: bulk selection + Excel/PDF export)', () => {
  it('gives each row a tick box and the header one that ticks the page', () => {
    const html = render({ selectable: true, onExport: () => undefined });
    expect(count(html, 'aria-label="Tick this row"')).toBe(rows.length);
    expect(count(html, 'aria-label="Tick every row on this page"')).toBe(1);
  });

  it('shows no tick boxes on a list that does not ask for them', () => {
    const html = render({ onExport: () => undefined });
    expect(html).not.toContain('Tick this row');
    expect(html).not.toContain('Tick every row');
  });

  it('keeps a hand-built totals row under its columns, a blank cell before them for the tick and expand boxes', () => {
    const footer = createElement('tr', null,
      createElement('td', { key: 'l' }, 'Page totals'),
      createElement('td', { key: 't', className: 'right' }, '12'));
    const html = render({
      selectable: true,
      renderSubRow: () => createElement('div', null, 'lines'),
      footer,
    });
    const tfoot = html.slice(html.indexOf('<tfoot>'), html.indexOf('</tfoot>'));
    // Two leading blanks (tick, expand), then the label and the total under Document no and Qty.
    expect(count(tfoot, '<td')).toBe(4);
    expect(tfoot.indexOf('Page totals')).toBeGreaterThan(tfoot.lastIndexOf('<td style="width:38px"></td>'));
  });
});
