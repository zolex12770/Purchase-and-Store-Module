/**
 * Writing rows to Google so that ONE refused row cannot hold back every other.
 *
 * A drain sends the changed rows of every tab as one batched `values.batchUpdate`,
 * and Google applies such a batch all-or-nothing. So a single row Google refuses
 * (a cell over its 50,000-character limit, say) used to fail the whole batch on
 * every tick, forever — a poison message: nothing after it ever reached a sheet.
 *
 * `writeRows` sends the batch as before (one call in the normal case) and only
 * when Google refuses THE REQUEST does it split the batch in halves and try each,
 * down to the single row at fault, within a small call budget. Rows that went
 * through are reported `ok`; rows Google refused on their own are `refused` with
 * Google's own message, for the caller to park and show; and a failure that is
 * not about the rows at all — the network, the quota, access to the spreadsheet,
 * a deleted tab, a grid too small — stops the write at once (`abort`), because
 * splitting cannot fix it and would only spend the per-minute quota.
 */
import { batchWrite, classifyGoogleError, rowRange, sheetRange, columnLetter } from './client.js';

/** One sheet row: its cells, or a blank row clearing a record that no longer exists (`key: null`). */
export interface RowWrite {
  sheet: string;
  rowNo: number;
  cells: string[];
  /** Business key of the record written; null for a blank that clears a vanished record. */
  key: string | null;
  /** Business key of the vanished record a blank (or a reused slot) clears. */
  clears?: string | null;
}

export interface WriteOutcome {
  ok: RowWrite[];
  refused: { write: RowWrite; error: string }[];
  /** Rows not attempted because the write stopped early. */
  remaining: RowWrite[];
  /** Why the write stopped early (network, quota, access, deleted tab, grid). */
  abort?: unknown;
  calls: number;
}

/** Ranges per request, so one request never becomes enormous. */
const MAX_RANGES_PER_CALL = 500;

/** Refusals that concern a whole tab or the grid, not a row — isolating them cannot help. */
export const WHOLE_TAB_REFUSAL = /Unable to parse range|exceeds grid limits/i;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Consecutive rows of one tab, of one width, are ONE range — a 1,000-row export page is one range. */
export function rangesOf(writes: RowWrite[]): { range: string; values: string[][] }[] {
  const bySheet = new Map<string, RowWrite[]>();
  for (const w of writes) bySheet.set(w.sheet, [...(bySheet.get(w.sheet) ?? []), w]);
  const out: { range: string; values: string[][] }[] = [];
  for (const [sheet, list] of bySheet) {
    const sorted = [...list].sort((a, b) => a.rowNo - b.rowNo);
    let run: RowWrite[] = [];
    const flush = () => {
      if (run.length === 0) return;
      const width = run[0]!.cells.length;
      if (run.length === 1) {
        out.push({ range: rowRange(sheet, run[0]!.rowNo, width), values: [run[0]!.cells] });
      } else {
        out.push({
          range: sheetRange(sheet, `A${run[0]!.rowNo}:${columnLetter(width - 1)}${run[run.length - 1]!.rowNo}`),
          values: run.map((w) => w.cells),
        });
      }
      run = [];
    };
    for (const w of sorted) {
      const prev = run[run.length - 1];
      if (prev && (w.rowNo !== prev.rowNo + 1 || w.cells.length !== prev.cells.length)) flush();
      run.push(w);
    }
    flush();
  }
  return out;
}

/** Groups of at most MAX_RANGES_PER_CALL ranges each (a contiguous run of rows is one range). */
function chunks(writes: RowWrite[]): RowWrite[][] {
  const sorted = [...writes].sort((a, b) => (a.sheet === b.sheet ? a.rowNo - b.rowNo : a.sheet < b.sheet ? -1 : 1));
  const out: RowWrite[][] = [];
  let group: RowWrite[] = [];
  let ranges = 0;
  for (const w of sorted) {
    const prev = group[group.length - 1];
    const extends_ = prev && prev.sheet === w.sheet && w.rowNo === prev.rowNo + 1 && w.cells.length === prev.cells.length;
    if (!extends_) {
      if (ranges >= MAX_RANGES_PER_CALL) { out.push(group); group = []; ranges = 0; }
      ranges += 1;
    }
    group.push(w);
  }
  if (group.length > 0) out.push(group);
  return out;
}

/**
 * Writes `writes`, isolating rows Google refuses within `budget` extra calls.
 * Never throws for a Google failure: the outcome says what was written.
 */
export async function writeRows(writes: RowWrite[], opts: { budget?: number } = {}): Promise<WriteOutcome> {
  const out: WriteOutcome = { ok: [], refused: [], remaining: [], calls: 0 };
  const state = { budget: opts.budget ?? 20 };
  const groups = chunks(writes);

  const send = async (group: RowWrite[]): Promise<boolean> => {
    if (group.length === 0) return true;
    try {
      out.calls += 1;
      await batchWrite(rangesOf(group));
      out.ok.push(...group);
      return true;
    } catch (err) {
      const kind = classifyGoogleError(err);
      if (kind !== 'REQUEST' || WHOLE_TAB_REFUSAL.test(messageOf(err))) {
        out.abort = err;
        out.remaining.push(...group);
        return false;
      }
      if (group.length === 1 || state.budget < 2) {
        for (const w of group) out.refused.push({ write: w, error: messageOf(err).slice(0, 1000) });
        return true;
      }
      state.budget -= 2;
      const mid = Math.ceil(group.length / 2);
      if (!(await send(group.slice(0, mid)))) {
        out.remaining.push(...group.slice(mid));
        return false;
      }
      return send(group.slice(mid));
    }
  };

  for (let i = 0; i < groups.length; i += 1) {
    if (!(await send(groups[i]!))) {
      for (const g of groups.slice(i + 1)) out.remaining.push(...g);
      break;
    }
  }
  return out;
}
