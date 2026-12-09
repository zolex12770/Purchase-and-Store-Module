/**
 * Requested By (owner rule 5, 2026-11-30): the employee a purchase document is raised for,
 * picked with the shared RequesterSelect (GET /lookups/users). The server accepts only an
 * existing, active, not deleted user, and stores the name beside the id as it was then.
 * "Raised by" (the signed-in creator) is a separate, unchanged field.
 */
import { txQueryOne, type Queryable } from '../db/index.js';
import { ValidationError } from '../core/errors.js';

export async function resolveRequester(
  q: Queryable, requesterUserId: number | null | undefined,
): Promise<{ id: number; name: string } | null> {
  if (requesterUserId == null) return null;
  const u = await txQueryOne<{ id: number; employee_name: string; is_active: boolean; deleted_at: string | null }>(
    q, 'SELECT id, employee_name, is_active, deleted_at FROM users WHERE id = $1', [requesterUserId],
  );
  if (!u || u.deleted_at != null || !u.is_active) {
    throw ValidationError('Requested By must be an active employee.', [
      { field: 'requesterUserId', message: 'Choose an active employee from the list.' },
    ]);
  }
  return { id: Number(u.id), name: u.employee_name };
}
