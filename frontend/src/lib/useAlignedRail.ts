/**
 * Keeps a form's actions rail level with its lines table.
 *
 * The rail (.actions-rail: the remove buttons beside a lines table, a table of its own so they stay
 * in view while the lines scroll sideways) lays out separately from the lines. Its rows were level
 * only while every line row had the same height; a line that grows (a note under a field, a wrapped
 * description, the URS caption) pushed every later button beside the wrong line. This copies each
 * line row's height onto the rail row beside it, after every render and whenever the table resizes.
 */
import { useLayoutEffect, useRef, type RefObject } from 'react';

/** Sets each rail row as tall as the lines-table row beside it (head, body and foot rows in turn). */
export function alignRail(table: HTMLTableElement | null, rail: HTMLTableElement | null): void {
  if (!table || !rail) return;
  const pairs: Array<[HTMLTableSectionElement | null | undefined, HTMLTableSectionElement | null | undefined]> = [
    [table.tHead, rail.tHead],
    [table.tBodies[0], rail.tBodies[0]],
    [table.tFoot, rail.tFoot],
  ];
  // Every height is read before any is written: one layout, not one per row.
  const heights: Array<[HTMLTableRowElement, string]> = [];
  for (const [main, side] of pairs) {
    if (!main || !side) continue;
    const n = Math.min(main.rows.length, side.rows.length);
    for (let i = 0; i < n; i++) {
      heights.push([side.rows[i]!, `${main.rows[i]!.getBoundingClientRect().height}px`]);
    }
  }
  for (const [row, h] of heights) {
    if (row.style.height !== h) row.style.height = h;
  }
}

export function useAlignedRail(
  tableRef: RefObject<HTMLTableElement | null>,
  railRef: RefObject<HTMLTableElement | null>,
): void {
  const watching = useRef<{ table: HTMLTableElement; observer: ResizeObserver } | null>(null);

  // After every render: a line added, removed or changed may change a row's height.
  useLayoutEffect(() => {
    alignRail(tableRef.current, railRef.current);
    const table = tableRef.current;
    if (watching.current?.table === table || typeof ResizeObserver === 'undefined') return;
    watching.current?.observer.disconnect();
    watching.current = null;
    if (!table) return;
    // A row can also grow with no render of the form: a font arriving, the window narrowing a column.
    const observer = new ResizeObserver(() => alignRail(tableRef.current, railRef.current));
    observer.observe(table);
    watching.current = { table, observer };
  });

  useLayoutEffect(() => () => {
    watching.current?.observer.disconnect();
    watching.current = null;
  }, []);
}
