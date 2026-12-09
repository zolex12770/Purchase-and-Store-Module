/**
 * Machine and URS of indent / purchase order lines, as the indent and PO forms save them (migration 148).
 *
 * The forms send per line `machineId` (absent = keep the line's machine, none for a new line; null = clear)
 * and `urs` (absent or null = leave the line's URS as it is). The machine is checked on the server
 * (modules/urs/machines.ts: category, active, the user's departments; keeping the saved one is always
 * accepted). The URS is saved in the same transaction after the lines (modules/urs/service.ts).
 */
import type { Queryable } from '../../db/index.js';
import type { AuditActor } from '../../core/audit.js';
import { resolveMachine, type LineMachine, type MachineScope } from '../urs/machines.js';
import {
  assertNoMissingUrs, indentLinesMissingUrs, refreshUrsFromLines, upsertIndentLineUrs, type UrsInput,
} from '../urs/service.js';

/** The machine columns a saved line holds. */
export interface SavedLineMachine {
  machine_id: number | string | null;
  machine_no: string | null;
  machine_department_id: number | string | null;
}

/**
 * The machine to write on one line. `sent` undefined keeps the saved machine (a new line: none);
 * null clears it; an id is checked (field e.g. `lines.0.machineId`) unless it is the saved one.
 */
export async function machineForLine(
  q: Queryable,
  sent: number | null | undefined,
  scope: MachineScope,
  field: string,
  saved?: SavedLineMachine | null,
): Promise<LineMachine | null> {
  const current = saved?.machine_id != null
    ? {
      id: Number(saved.machine_id), machineNo: saved.machine_no ?? '',
      departmentId: saved.machine_department_id == null ? null : Number(saved.machine_department_id),
    }
    : null;
  if (sent === undefined) return current;
  return resolveMachine(q, sent, scope, field, current);
}

/** The three column values of a machine (or of none). */
export const machineParams = (m: LineMachine | null): [number | null, string | null, number | null] =>
  [m?.id ?? null, m ? m.machineNo : null, m?.departmentId ?? null];

/**
 * Saves the URS sent with the indent form's lines (same transaction), then refreshes every URS of the
 * indent from its line (item snapshot, machine). `lineIds[i]` is the saved id of request line i.
 */
export async function saveIndentLinesUrs(
  q: Queryable,
  indentId: number,
  lines: readonly { urs?: UrsInput | null }[],
  lineIds: readonly number[],
  ctx: { actor: AuditActor; scope: MachineScope },
): Promise<void> {
  for (const [i, line] of lines.entries()) {
    if (line.urs == null) continue;
    const lineId = lineIds[i];
    if (lineId == null) continue;
    await upsertIndentLineUrs(q, lineId, { input: line.urs, actor: ctx.actor, scope: ctx.scope, fieldPrefix: `lines.${i}.urs.` });
  }
  await refreshUrsFromLines(q, { indentId });
}

/**
 * The submit rule (setting urs.required_for_new_items): every line whose item is new needs its URS before
 * the indent goes for approval. With `lineIds` (the form's save) the issue field is the request line's
 * `lines.<i>.urs`; without (POST /:id/submit) it is `urs`.
 */
export async function assertIndentUrsComplete(
  q: Queryable, indentId: number, indentNo: string, lineIds?: readonly number[],
): Promise<void> {
  const missing = await indentLinesMissingUrs(q, indentId);
  if (missing.length === 0) return;
  if (!lineIds) {
    assertNoMissingUrs(missing, `Indent ${indentNo}`, 'submitted', () => 'urs');
    return;
  }
  const indexOf = new Map(lineIds.map((id, i) => [Number(id), i]));
  assertNoMissingUrs(missing, `Indent ${indentNo}`, 'submitted', (m) => `lines.${indexOf.get(m.lineId) ?? m.index}.urs`);
}
