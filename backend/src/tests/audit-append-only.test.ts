/**
 * Migration 140 (owner directive 2026-12-04, item 4): every audit row records the acting user's roles and
 * department at the time of the action, and the audit history is append-only — UPDATE, DELETE and
 * TRUNCATE are refused, except inside a backup restore (zolex.history_restore) and the NULLing of
 * actor_user_id when a user is removed.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

type Q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
let query: Q;
let withTransaction: <T>(fn: (tx: { query: (sql: string, p?: unknown[]) => Promise<unknown> }) => Promise<T>) => Promise<T>;
let auditIn: typeof import('../core/audit.js').auditIn;
let audit: typeof import('../core/audit.js').audit;
let closeDb: () => Promise<void>;
let userId = 0;

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const { getDatabase, closeDatabase } = await import('../db/driver.js');
  const db = await import('../db/index.js');
  ({ auditIn, audit } = await import('../core/audit.js'));
  ensureStorageDirs();
  const raw = await getDatabase();
  closeDb = closeDatabase;
  await raw.query('DROP SCHEMA IF EXISTS public CASCADE');
  await raw.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  query = db.query as Q;
  withTransaction = db.withTransaction as typeof withTransaction;

  const [dept] = await query<{ id: string }>(
    `INSERT INTO lookups (category, code, name) VALUES ('DEPARTMENT', 'AUD-STORES', 'Audit Stores') RETURNING id`,
  );
  const [u] = await query<{ id: string }>(
    `INSERT INTO users (employee_id, employee_name, password_hash, department_id) VALUES ('AUD1', 'Audit Tester', 'x', $1) RETURNING id`,
    [dept!.id],
  );
  userId = Number(u!.id);
  await query(`INSERT INTO user_roles (user_id, role_id) SELECT $1, id FROM roles WHERE code IN ('HOD', 'STORE_USER')`, [userId]);
});

afterAll(async () => { await closeDb?.(); });

describe('audit history (migration 140)', () => {
  it('stamps the actor\'s roles and department at the time of the action', async () => {
    await audit({ actor: { userId, employeeId: 'AUD1', name: 'Audit Tester' }, action: 'UPDATE', entity: 'purchase_indent', entityId: 7, entityLabel: 'ZI/SS/9001', before: { qty: 5 }, after: { qty: 6 }, message: 'qty corrected' });
    const [row] = await query<{ actor_roles: string | null; actor_department: string | null }>(
      "SELECT actor_roles, actor_department FROM audit_logs WHERE entity_label = 'ZI/SS/9001'",
    );
    expect(row!.actor_department).toBe('Audit Stores');
    expect(row!.actor_roles).toMatch(/HOD|Head/i);
    // A later department change does not rewrite the history.
    await query("UPDATE users SET department_id = NULL WHERE id = $1", [userId]);
    const [again] = await query<{ actor_department: string | null }>("SELECT actor_department FROM audit_logs WHERE entity_label = 'ZI/SS/9001'");
    expect(again!.actor_department).toBe('Audit Stores');
  });

  it('refuses UPDATE, DELETE and TRUNCATE of audit records', async () => {
    await expect(query("UPDATE audit_logs SET message = 'tampered' WHERE entity_label = 'ZI/SS/9001'")).rejects.toThrow(/permanent/);
    await expect(query("DELETE FROM audit_logs WHERE entity_label = 'ZI/SS/9001'")).rejects.toThrow(/permanent/);
    await expect(query('TRUNCATE audit_logs')).rejects.toThrow(/permanent/);
    const [n] = await query<{ n: string }>("SELECT count(*) AS n FROM audit_logs WHERE entity_label = 'ZI/SS/9001' AND message = 'qty corrected'");
    expect(Number(n!.n)).toBe(1);
  });

  it('removing a user keeps the row (name and employee id) and only clears the user link', async () => {
    const [u] = await query<{ id: string }>(`INSERT INTO users (employee_id, employee_name, password_hash) VALUES ('AUD2', 'Leaver', 'x') RETURNING id`);
    await withTransaction(async (tx) => {
      await auditIn(tx as never, { actor: { userId: Number(u!.id), employeeId: 'AUD2', name: 'Leaver' }, action: 'CREATE', entity: 'item', entityLabel: 'AUD-ITEM' });
    });
    await query('DELETE FROM users WHERE id = $1', [u!.id]);
    const [row] = await query<{ actor_user_id: string | null; actor_name: string }>("SELECT actor_user_id, actor_name FROM audit_logs WHERE entity_label = 'AUD-ITEM'");
    expect(row!.actor_user_id).toBeNull();
    expect(row!.actor_name).toBe('Leaver');
  });

  it('a restore (zolex.history_restore inside its transaction) may clear the table', async () => {
    await withTransaction(async (tx) => {
      await tx.query("SELECT set_config('zolex.history_restore', 'on', true)");
      await tx.query("DELETE FROM audit_logs WHERE entity_label = 'AUD-ITEM'");
    });
    const [n] = await query<{ n: string }>("SELECT count(*) AS n FROM audit_logs WHERE entity_label = 'AUD-ITEM'");
    expect(Number(n!.n)).toBe(0);
    // ...and the switch ends with that transaction.
    await expect(query("DELETE FROM audit_logs WHERE entity_label = 'ZI/SS/9001'")).rejects.toThrow(/permanent/);
  });
});
