/**
 * The write plan for one tab — pure: what the sheet holds (the row index) against what the
 * ERP holds now (the desired rows), as the fewest writes.
 *
 *   · a key the ERP no longer has      -> its sheet row is DELETED (rows below move up)
 *   · a key whose content changed      -> its row is REWRITTEN in place
 *   · a key the sheet does not hold    -> APPENDED after the last row, in ERP order
 *   · unchanged rows                   -> nothing
 *
 * A key is held at most once (the index's primary key), so a record is never written to a
 * second row: the sheet cannot double-count a movement. Deletions are applied bottom-up so
 * each row number stays valid while the others are removed.
 */
import type { Cell } from './format.js';

export interface IndexEntry { key: string; rowNo: number; digest: string }
export interface DesiredRow { key: string; cells: Cell[]; digest: string }

export interface TabPlan {
  /** Sheet row numbers to delete, highest first. */
  deletes: number[];
  /** Rows rewritten in place (row numbers AFTER the deletions). */
  updates: { rowNo: number; key: string; cells: Cell[] }[];
  /** Rows added after the last data row, in ERP order. */
  appends: { rowNo: number; key: string; cells: Cell[] }[];
  /** The index once the plan is applied. */
  index: IndexEntry[];
  /** First row whose position-numbered column (Sr No) must be renumbered, or null. */
  renumberFrom: number | null;
  /** Rows the tab holds afterwards. */
  dataRows: number;
  unchanged: number;
}

/**
 * @param firstDataRow sheet row number of the first data row (header rows + 1)
 */
export function planTab(index: IndexEntry[], desired: DesiredRow[], firstDataRow: number): TabPlan {
  const want = new Map<string, DesiredRow>();
  for (const d of desired) {
    if (want.has(d.key)) throw new Error(`Duplicate ERP key ${d.key} in one tab — refusing to write it twice.`);
    want.set(d.key, d);
  }
  const held = [...index].sort((a, b) => a.rowNo - b.rowNo);
  const seenRows = new Set<number>();
  for (const h of held) {
    if (seenRows.has(h.rowNo)) throw new Error(`Row index holds two keys on sheet row ${h.rowNo} — the tab must be rewritten.`);
    seenRows.add(h.rowNo);
  }

  const deletes = held.filter((h) => !want.has(h.key)).map((h) => h.rowNo).sort((a, b) => b - a);
  const deletedAsc = [...deletes].sort((a, b) => a - b);
  const shift = (rowNo: number): number => {
    // number of deleted rows above this one
    let lo = 0; let hi = deletedAsc.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (deletedAsc[mid]! < rowNo) lo = mid + 1; else hi = mid; }
    return rowNo - lo;
  };

  const updates: TabPlan['updates'] = [];
  const nextIndex: IndexEntry[] = [];
  let unchanged = 0;
  let lastRow = firstDataRow - 1;
  for (const h of held) {
    const d = want.get(h.key);
    if (!d) continue;
    const rowNo = shift(h.rowNo);
    lastRow = Math.max(lastRow, rowNo);
    if (d.digest !== h.digest) updates.push({ rowNo, key: d.key, cells: d.cells });
    else unchanged += 1;
    nextIndex.push({ key: d.key, rowNo, digest: d.digest });
  }

  const heldKeys = new Set(held.map((h) => h.key));
  const appends: TabPlan['appends'] = [];
  for (const d of desired) {
    if (heldKeys.has(d.key)) continue;
    lastRow += 1;
    appends.push({ rowNo: lastRow, key: d.key, cells: d.cells });
    nextIndex.push({ key: d.key, rowNo: lastRow, digest: d.digest });
  }

  const renumberFrom = deletes.length > 0
    ? Math.min(...deletes.map((r) => shift(r)))
    : appends.length > 0 ? appends[0]!.rowNo : null;

  return {
    deletes, updates, appends, index: nextIndex,
    renumberFrom: renumberFrom === null ? null : Math.max(firstDataRow, renumberFrom),
    dataRows: nextIndex.length, unchanged,
  };
}

/** Contiguous runs of rows, so a block of appended rows is written as one range. */
export function runs<T extends { rowNo: number }>(rows: T[]): T[][] {
  const sorted = [...rows].sort((a, b) => a.rowNo - b.rowNo);
  const out: T[][] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && last[last.length - 1]!.rowNo + 1 === r.rowNo) last.push(r);
    else out.push([r]);
  }
  return out;
}
