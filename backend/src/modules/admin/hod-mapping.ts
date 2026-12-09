/**
 * Shared Admin helper for reading and updating Department -> HOD assignments
 * (lookups category 'DEPARTMENT', extra.hodUserId / extra.hodName).
 */
import { txQuery, txQueryOne, type Queryable } from '../../db/index.js';
import { ValidationError } from '../../core/errors.js';

export interface DeptRef {
  id: number;
  name: string;
}

export async function loadUserHodDepartmentsMap(
  q: Queryable,
  userIds: number[],
): Promise<Map<number, DeptRef[]>> {
  const out = new Map<number, DeptRef[]>();
  if (userIds.length === 0) return out;
  const rows = await txQuery<{ id: number; name: string; hod_id: string }>(
    q,
    `SELECT id, name, (extra->>'hodUserId') AS hod_id
       FROM lookups
      WHERE category = 'DEPARTMENT' AND deleted_at IS NULL
        AND (extra->>'hodUserId') ~ '^[0-9]+$'
        AND (extra->>'hodUserId')::bigint = ANY($1::bigint[])
      ORDER BY lower(name)`,
    [userIds],
  );
  for (const r of rows) {
    const uid = Number(r.hod_id);
    const list = out.get(uid) ?? [];
    list.push({ id: Number(r.id), name: r.name });
    out.set(uid, list);
  }
  return out;
}

export async function syncUserHodDepartments(
  tx: Queryable,
  userId: number,
  employeeName: string,
  hodDepartmentIds: number[],
  actorUserId: number,
): Promise<{ before: DeptRef[]; after: DeptRef[] }> {
  const wantedIds = [...new Set(hodDepartmentIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const currentRows = await txQuery<{ id: number; name: string; extra: Record<string, unknown> }>(
    tx,
    `SELECT id, name, extra FROM lookups
      WHERE category = 'DEPARTMENT' AND deleted_at IS NULL
        AND (extra->>'hodUserId') ~ '^[0-9]+$'
        AND (extra->>'hodUserId')::bigint = $1`,
    [userId],
  );
  const before: DeptRef[] = currentRows.map((r) => ({ id: Number(r.id), name: r.name }));

  const targetRows = wantedIds.length > 0
    ? await txQuery<{ id: number; name: string; extra: Record<string, unknown> }>(
        tx,
        `SELECT id, name, extra FROM lookups
          WHERE category = 'DEPARTMENT' AND deleted_at IS NULL AND id = ANY($1::bigint[])`,
        [wantedIds],
      )
    : [];
  if (targetRows.length !== wantedIds.length) {
    throw ValidationError('One or more selected HOD departments do not exist.', [
      { field: 'hodDepartmentIds', message: 'Invalid department.' },
    ]);
  }

  const removedIds: number[] = [];
  for (const cur of currentRows) {
    if (wantedIds.includes(Number(cur.id))) continue;
    const nextExtra: Record<string, unknown> = { ...(cur.extra ?? {}), hodUserId: null, hodName: '' };
    await tx.query(
      'UPDATE lookups SET extra = $2::jsonb, updated_at = now(), updated_by = $3 WHERE id = $1',
      [cur.id, JSON.stringify(nextExtra), actorUserId],
    );
    removedIds.push(Number(cur.id));
  }
  if (removedIds.length > 0) {
    await tx.query(
      `UPDATE requisition_headers
          SET hod_user_id = NULL, hod_name = '', updated_at = now()
        WHERE department_id = ANY($1::bigint[]) AND hod_user_id = $2
          AND status IN ('DRAFT', 'PENDING_APPROVAL', 'RETURNED')`,
      [removedIds, userId],
    );
  }

  for (const t of targetRows) {
    const nextExtra: Record<string, unknown> = { ...(t.extra ?? {}), hodUserId: userId, hodName: employeeName };
    await tx.query(
      'UPDATE lookups SET extra = $2::jsonb, updated_at = now(), updated_by = $3 WHERE id = $1',
      [t.id, JSON.stringify(nextExtra), actorUserId],
    );
  }
  if (wantedIds.length > 0) {
    await tx.query(
      `UPDATE requisition_headers
          SET hod_user_id = $1, hod_name = $2, updated_at = now()
        WHERE department_id = ANY($3::bigint[])
          AND status IN ('DRAFT', 'PENDING_APPROVAL', 'RETURNED')
          AND (hod_user_id IS DISTINCT FROM $1 OR hod_name IS DISTINCT FROM $2)`,
      [userId, employeeName, wantedIds],
    );
  }

  // Also keep primary user's department pending requisitions synced if user's name changed.
  const stillDept = await txQueryOne<{ id: number }>(
    tx,
    `SELECT id FROM lookups WHERE category = 'DEPARTMENT' AND deleted_at IS NULL
       AND (extra->>'hodUserId') ~ '^[0-9]+$' AND (extra->>'hodUserId')::bigint = $1 LIMIT 1`,
    [userId],
  );
  void stillDept;

  return {
    before,
    after: targetRows.map((r) => ({ id: Number(r.id), name: r.name })).sort((a, b) => a.name.localeCompare(b.name)),
  };
}
