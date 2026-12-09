/**
 * Indent Type / PO Type values for test fixtures.
 *
 * Owner directive 2026-12-01 evening: Indent Types come only from Item Master column L (the sync
 * makes them) and the PO Type master is retired, so POST /lookups/INDENT_TYPE and
 * POST /lookups/PO_TYPE answer 409. A test that needs such a value inserts it directly, as the
 * sync (or a legacy record) would have. The same code returns the same row. The bootstrap admin
 * is recorded as its creator, as for a value made through the API (the backup/restore test checks
 * that lookups.created_by -> users survives a restore).
 */
export async function typeLookup(category: 'INDENT_TYPE' | 'PO_TYPE', code: string, name: string): Promise<number> {
  const { query } = await import('../db/index.js');
  const rows = await query<{ id: string }>(
    `INSERT INTO lookups (category, code, name, is_active, created_by, updated_by)
     SELECT $1, $2, $3, TRUE, u.id, u.id FROM (SELECT (SELECT id FROM users WHERE employee_id = '10221') AS id) u
     ON CONFLICT (category, upper(code)) WHERE deleted_at IS NULL DO UPDATE SET is_active = lookups.is_active
     RETURNING id`,
    [category, code, name],
  );
  return Number(rows[0]!.id);
}
