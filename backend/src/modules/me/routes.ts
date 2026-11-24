/**
 * The signed-in user's own settings (Release 2, WP-COLS): table layouts.
 *
 *   GET    /api/v1/me/table-preferences            -> { [tableKey]: { prefs, updatedAt } }
 *   PUT    /api/v1/me/table-preferences/:tableKey  -> { tableKey, prefs, updatedAt }   (upsert)
 *   DELETE /api/v1/me/table-preferences/:tableKey  -> 204                              (reset to default)
 *
 * A layout is which columns a table shows, in what order, at what widths and row density
 * (frontend lib/tableConfig). It belongs to the user, not to the PC: office PCs are shared.
 *
 * Access needs only a session (the guarded router applies requireAuth and the password-rotation
 * block). There is no permission code: every statement is scoped `WHERE user_id = req.user.id`, so
 * a user can reach only their own rows, and nothing here names another user. UI state, not
 * business data: not audited, not backed up (db/restore.ts NOT_BACKED_UP).
 */
import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne } from '../../db/index.js';
import { asyncHandler, sendOk, validateBody } from '../../core/http.js';
import { ValidationError } from '../../core/errors.js';

const router = Router();

/** A table key: lower case, digits, '.', '_' and '-', 1-80 characters (the 051 CHECK). */
export const TABLE_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
/** A column key inside a layout. */
const COLUMN_KEY_RE = /^[a-zA-Z0-9_.-]{1,60}$/;
/** The 051 CHECK caps the stored document at 16 KB. */
export const MAX_PREFS_BYTES = 16_384;
export const MIN_COLUMN_WIDTH = 40;
export const MAX_COLUMN_WIDTH = 800;

const columnKey = z.string().regex(COLUMN_KEY_RE, 'A column key is 1-60 letters, digits, ".", "_" or "-".');

export const tablePrefsSchema = z.object({
  v: z.literal(1),
  order: z.array(columnKey).max(100),
  hidden: z.array(columnKey).max(100),
  widths: z.record(columnKey, z.number().int().min(MIN_COLUMN_WIDTH).max(MAX_COLUMN_WIDTH))
    .refine((w) => Object.keys(w).length <= 100, 'At most 100 column widths.'),
  density: z.enum(['compact', 'comfortable']).optional(),
}).strict();

export type TablePrefs = z.infer<typeof tablePrefsSchema>;

function tableKeyParam(raw: string | undefined): string {
  const key = String(raw ?? '');
  if (!TABLE_KEY_RE.test(key)) {
    throw ValidationError('Unknown table.', [
      { field: 'tableKey', message: 'A table key is 1-80 lower-case letters, digits, ".", "_" or "-", starting with a letter or digit.' },
    ]);
  }
  return key;
}

interface PrefRow { table_key: string; prefs: TablePrefs; updated_at: string | Date }

const iso = (v: string | Date) => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());

router.get(
  '/table-preferences',
  asyncHandler(async (req, res) => {
    const rows = await query<PrefRow>(
      'SELECT table_key, prefs, updated_at FROM user_table_preferences WHERE user_id = $1 ORDER BY table_key',
      [req.user!.id],
    );
    const out: Record<string, { prefs: TablePrefs; updatedAt: string }> = {};
    for (const r of rows) out[r.table_key] = { prefs: r.prefs, updatedAt: iso(r.updated_at) };
    sendOk(res, out);
  }),
);

router.put(
  '/table-preferences/:tableKey',
  validateBody(tablePrefsSchema),
  asyncHandler(async (req, res) => {
    const tableKey = tableKeyParam(req.params.tableKey);
    const prefs = req.body as TablePrefs;
    const json = JSON.stringify(prefs);
    if (Buffer.byteLength(json, 'utf8') > MAX_PREFS_BYTES) {
      throw ValidationError('This table layout is too large to save.', [
        { field: '(root)', message: `A saved layout may be at most ${MAX_PREFS_BYTES} bytes.` },
      ]);
    }
    const row = await queryOne<PrefRow>(
      `INSERT INTO user_table_preferences (user_id, table_key, prefs, updated_at)
       VALUES ($1, $2, $3::jsonb, now())
       ON CONFLICT (user_id, table_key) DO UPDATE SET prefs = EXCLUDED.prefs, updated_at = now()
       RETURNING table_key, prefs, updated_at`,
      [req.user!.id, tableKey, json],
    );
    sendOk(res, { tableKey, prefs: row!.prefs, updatedAt: iso(row!.updated_at) });
  }),
);

router.delete(
  '/table-preferences/:tableKey',
  asyncHandler(async (req, res) => {
    const tableKey = tableKeyParam(req.params.tableKey);
    await query('DELETE FROM user_table_preferences WHERE user_id = $1 AND table_key = $2', [req.user!.id, tableKey]);
    res.status(204).end();
  }),
);

export default router;
