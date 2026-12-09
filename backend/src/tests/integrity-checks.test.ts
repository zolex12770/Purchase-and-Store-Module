/**
 * Read-only data integrity report (Release 1, WP-INTEG): domain/integrity-checks.ts,
 * GET /api/v1/admin/data-management/integrity, and the database doctor on the same registry.
 *
 *  - A clean, fully consistent seed gives 0 on every database check.
 *  - One seeded violation per check gives count 1 with its document number in the samples
 *    (each scenario runs in a transaction that is rolled back, so they cannot interfere).
 *  - Every database check of the registry has a scenario (a new check without one fails here).
 *  - A check whose SQL throws reports verified:false and the endpoint still answers 200.
 *  - Sheet-only checks are verified:false with their reason and are never run.
 *  - The doctor (`cli-doctor --json`, a separate process) and the endpoint return the same counts.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Queryable } from '../db/driver.js';
import type { IntegrityCheck, IntegrityReport } from '../domain/integrity-checks.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'false';
process.env.LOG_LEVEL = 'silent';

let app: Express;
let adminToken = '';
let employeeToken = '';
let dbClosed = false;
let closeDb: () => Promise<void>;
let getDb: () => Promise<{ query: Queryable['query']; transaction: <T>(fn: (tx: Queryable) => Promise<T>) => Promise<T> }>;
let reg: typeof import('../domain/integrity-checks.js');
let routes: typeof import('../modules/admin/integrity.routes.js');

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const URL_BASE = '/api/v1/admin/data-management/integrity';

async function signIn(empId: string, passwords: string[]): Promise<string> {
  for (const password of passwords) {
    const res = await request(app).post('/api/v1/auth/login').send({ employeeId: empId, password });
    if (res.status === 200) return res.body.data.accessToken as string;
  }
  throw new Error(`Could not sign in as ${empId}`);
}
async function signInAndRotate(empId: string, initial: string, next: string): Promise<string> {
  let token = await signIn(empId, [initial, next]);
  const me = await request(app).get('/api/v1/auth/me').set(auth(token));
  if (me.body?.data?.mustChangePassword) {
    await request(app).post('/api/v1/auth/change-password').set(auth(token))
      .send({ currentPassword: initial, newPassword: next });
    token = await signIn(empId, [next]);
  }
  return token;
}

/* ── Fixture ────────────────────────────────────────────────────────────── */

interface Base {
  adminId: number;
  nos: number; kg: number; itemType: number; indentType: number; grnType: number; dept: number; cc: number;
  supplier: number;
  itemA: number; itemB: number;
  indentId: number; indentLineId: number;
  poId: number; poLineId: number;
  grnId: number; grnLineId: number;
  reqId: number; reqLineId: number; issueId: number;
}
let B: Base;

async function one<T = Record<string, unknown>>(db: Queryable, sql: string, params: unknown[] = []): Promise<T> {
  const r = await db.query<T>(sql, params);
  return r.rows[0] as T;
}
async function id(db: Queryable, sql: string, params: unknown[] = []): Promise<number> {
  const r = await one<{ id: string | number }>(db, sql, params);
  return Number(r.id);
}

async function lookup(db: Queryable, category: string, code: string): Promise<number> {
  const found = await db.query<{ id: string }>(
    'SELECT id FROM lookups WHERE category = $1 AND upper(code) = upper($2) AND deleted_at IS NULL ORDER BY id LIMIT 1', [category, code]);
  if (found.rows[0]) {
    await db.query('UPDATE lookups SET is_active = TRUE WHERE id = $1', [found.rows[0].id]);
    return Number(found.rows[0].id);
  }
  return id(db, 'INSERT INTO lookups (category, code, name) VALUES ($1, $2, $3) RETURNING id', [category, code, `${code} name`]);
}

async function insItem(db: Queryable, code: string, o: Partial<{ desc: string; uom: number | null; active: boolean; stock: number; deleted: boolean }> = {}): Promise<number> {
  return id(db,
    `INSERT INTO items (item_code, item_description, uom_id, item_type_id, indent_type_id, hsn_code, gst_rate, is_active, live_stock_qty, deleted_at, created_by)
     VALUES ($1, $2, $3, $4, $5, '8501', 18, $6, $7, CASE WHEN $8 THEN now() END, $9) RETURNING id`,
    [code, o.desc ?? `Integrity ${code} description`, o.uom === undefined ? B.nos : o.uom, B.itemType, B.indentType,
      o.active ?? true, o.stock ?? 0, o.deleted ?? false, B.adminId]);
}

async function insIndent(db: Queryable, no: string, o: Partial<{ status: string; date: string; reason: string }> = {}): Promise<number> {
  return id(db,
    `INSERT INTO purchase_indent_headers (indent_no, indent_date, indent_type_id, department_id, cost_centre_id, requested_by_user_id,
        required_by_date, status, rejection_reason, created_by)
     VALUES ($1, ${o.date ?? 'CURRENT_DATE'}, $2, $3, $4, $5, CURRENT_DATE + 30, $6, $7, $5) RETURNING id`,
    [no, B.indentType, B.dept, B.cc, B.adminId, o.status ?? 'APPROVED', o.reason ?? null]);
}
async function insIndentLine(db: Queryable, indentId: number, lineNo: number, itemId: number, code: string, qty: number): Promise<number> {
  return id(db,
    `INSERT INTO purchase_indent_lines (indent_id, line_no, item_id, item_code, item_description, indent_qty, uom_id)
     VALUES ($1, $2, $3, $4, 'line', $5, $6) RETURNING id`, [indentId, lineNo, itemId, code, qty, B.nos]);
}
async function insPo(db: Queryable, no: string, o: Partial<{ status: string; date: string; supplier: number; mode: string }> = {}): Promise<number> {
  return id(db,
    `INSERT INTO purchase_order_headers (po_no, po_date, supplier_id, source_mode, status, delivery_date, created_by)
     VALUES ($1, ${o.date ?? 'CURRENT_DATE'}, $2, $3, $4, CURRENT_DATE + 30, $5) RETURNING id`,
    [no, o.supplier ?? B.supplier, o.mode ?? 'DIRECT', o.status ?? 'OPEN', B.adminId]);
}
async function insPoLine(db: Queryable, poId: number, lineNo: number, itemId: number, code: string, qty: number): Promise<number> {
  return id(db,
    `INSERT INTO purchase_order_lines (po_id, line_no, item_id, item_code, item_description, po_qty, uom_id, rate, gst_pct)
     VALUES ($1, $2, $3, $4, 'line', $5, $6, 100, 18) RETURNING id`, [poId, lineNo, itemId, code, qty, B.nos]);
}
async function insGrn(db: Queryable, no: string, o: Partial<{ supplier: number; poId: number | null; createdBy: number | null; status: string }> = {}): Promise<number> {
  return id(db,
    `INSERT INTO grn_headers (grn_no, grn_date, supplier_id, po_id, status, grn_type_id, posted_at, created_by)
     VALUES ($1, CURRENT_DATE, $2, $3, $4, $5, now(), $6) RETURNING id`,
    [no, o.supplier ?? B.supplier, o.poId ?? null, o.status ?? 'POSTED', B.grnType, o.createdBy === undefined ? B.adminId : o.createdBy]);
}
async function insGrnLine(db: Queryable, grnId: number, lineNo: number, itemId: number, code: string, qty: number, poLineId: number | null): Promise<number> {
  return id(db,
    `INSERT INTO grn_lines (grn_id, line_no, item_id, item_code, item_description, grn_qty, uom_id, po_line_id, rate)
     VALUES ($1, $2, $3, $4, 'line', $5, $6, $7, 100) RETURNING id`, [grnId, lineNo, itemId, code, qty, B.nos, poLineId]);
}
async function insSupplier(db: Queryable, code: string, name: string, unverified = false): Promise<number> {
  const existing = await db.query<{ id: string }>('SELECT id FROM suppliers WHERE supplier_code = $1', [code]);
  const sid = existing.rows[0] ? Number(existing.rows[0].id)
    : await id(db, 'INSERT INTO suppliers (supplier_code, supplier_name) VALUES ($1, $2) RETURNING id', [code, name]);
  if (unverified) {
    // After migration 047 the verification status decides (a new row defaults to VERIFIED).
    const col = await db.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'suppliers' AND column_name = 'verification_status'`);
    if (col.rows.length > 0) {
      await db.query(`UPDATE suppliers SET verification_status = 'UNVERIFIED', origin = 'SYNC_UNMATCHED' WHERE id = $1`, [sid]);
    }
  }
  return sid;
}
async function insJob(db: Queryable, status = 'PARTIAL', startedSql = 'now()'): Promise<number> {
  return id(db,
    `INSERT INTO google_sync_jobs (status, trigger_source, sheet_id, started_at) VALUES ($1, 'MANUAL', 'TEST', ${startedSql}) RETURNING id`, [status]);
}
async function insSyncError(db: Queryable, code: string, severity: string, key: string, incoming: unknown = null): Promise<void> {
  const job = await insJob(db);
  await db.query(
    `INSERT INTO google_sync_errors (job_id, sheet_name, severity, error_code, error_message, business_key, incoming_value)
     VALUES ($1, 'Purchase Order', $2, $3, 'test message', $4, $5)`, [job, severity, code, key, incoming ? JSON.stringify(incoming) : null]);
}
async function insReq(db: Queryable, no: string, status: string, date = 'CURRENT_DATE', approved = false): Promise<number> {
  const rid = await id(db,
    `INSERT INTO requisition_headers (requisition_no, requisition_date, requester_user_id, status, created_by)
     VALUES ($1, ${date}, $2, $3, $2) RETURNING id`, [no, B.adminId, status]);
  if (approved) {
    await db.query(`INSERT INTO requisition_approvals (requisition_id, action, actor_user_id, from_status, to_status) VALUES ($1, 'APPROVE', $2, 'PENDING_APPROVAL', 'APPROVED')`, [rid, B.adminId]);
  }
  return rid;
}
async function insInventory(db: Queryable, category: string, code: string, stock: number, recon: string | null, sourceTab: string | null): Promise<number> {
  return id(db,
    `INSERT INTO inventory_items (item_code, item_description, category, live_stock_qty, recon_status, source_tab)
     VALUES ($1, 'inv', $2, $3, $4, $5) RETURNING id`, [code, category, stock, recon, sourceTab]);
}

/** A consistent purchase-to-store chain: approved indent → PO → posted GRN (MLN, ledger) → requisition issue. */
async function buildBase(db: Queryable): Promise<Base> {
  const adminId = Number((await one<{ id: string }>(db, `SELECT id FROM users WHERE employee_id = '10221'`)).id);
  B = { adminId } as Base;
  B.nos = await lookup(db, 'UOM', 'NOS');
  B.kg = await lookup(db, 'UOM', 'KG');
  B.itemType = await lookup(db, 'ITEM_TYPE', 'ITG_TYPE');
  B.indentType = await lookup(db, 'INDENT_TYPE', 'ITG_INDENT_TYPE');
  B.grnType = await lookup(db, 'GRN_TYPE', 'ITG_GRN_TYPE');
  B.dept = await lookup(db, 'DEPARTMENT', 'ITG_DEPT');
  B.cc = await lookup(db, 'COST_CENTRE', 'ITG_CC');
  B.supplier = await insSupplier(db, 'ITG-SUP-1', 'Integrity Supplier One');

  B.itemA = await insItem(db, 'ITG-A', { desc: 'Integrity item A', stock: 3 });
  B.itemB = await insItem(db, 'ITG-B', { desc: 'Integrity item B', stock: 0 });

  B.indentId = await insIndent(db, 'IND-1');
  await db.query(`UPDATE purchase_indent_headers SET approved_at = now(), approved_by = $2 WHERE id = $1`, [B.indentId, adminId]);
  await db.query(`INSERT INTO indent_approvals (indent_id, level, action, actor_user_id, from_status, to_status) VALUES ($1, 1, 'APPROVE', $2, 'PENDING_APPROVAL', 'APPROVED')`, [B.indentId, adminId]);
  B.indentLineId = await insIndentLine(db, B.indentId, 1, B.itemA, 'ITG-A', 10);

  B.poId = await insPo(db, 'PO-1', { status: 'PARTIALLY_RECEIVED', mode: 'INDENT' });
  B.poLineId = await insPoLine(db, B.poId, 1, B.itemA, 'ITG-A', 10);
  await db.query(`INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty) VALUES ($1, $2, $3, 10)`,
    [B.poLineId, B.indentLineId, B.indentId]);

  B.grnId = await insGrn(db, 'GRN-1', { poId: B.poId });
  B.grnLineId = await insGrnLine(db, B.grnId, 1, B.itemA, 'ITG-A', 4, B.poLineId);
  await db.query(`INSERT INTO grn_line_mlns (mln_no, grn_line_id, grn_id, item_id, sr_no, qty, uom_id) VALUES ('MLN-ITG-1', $1, $2, $3, 1, 4, $4)`,
    [B.grnLineId, B.grnId, B.itemA, B.nos]);
  await db.query(
    `INSERT INTO stock_ledger (item_id, txn_type, reference_type, reference_id, reference_no, grn_line_id, mln_no, po_line_id, supplier_id,
        inward_qty, outward_qty, balance_qty, uom_id, txn_date, created_by)
     VALUES ($1, 'GRN_INWARD', 'GRN', $2, 'GRN-1', $3, 'MLN-ITG-1', $4, $5, 4, 0, 4, $6, CURRENT_DATE, $7)`,
    [B.itemA, B.grnId, B.grnLineId, B.poLineId, B.supplier, B.nos, adminId]);

  B.reqId = await insReq(db, 'REQ-1', 'PARTIALLY_ISSUED', 'CURRENT_DATE', true);
  B.reqLineId = await id(db,
    `INSERT INTO requisition_lines (requisition_id, line_no, item_id, item_code, item_description, requested_qty, approved_qty, uom_id)
     VALUES ($1, 1, $2, 'ITG-A', 'line', 2, 2, $3) RETURNING id`, [B.reqId, B.itemA, B.nos]);
  B.issueId = await id(db,
    `INSERT INTO requisition_issues (issue_slip_no, requisition_id, issue_date, status, created_by) VALUES ('ISS-1', $1, CURRENT_DATE, 'POSTED', $2) RETURNING id`,
    [B.reqId, adminId]);
  await db.query(
    `INSERT INTO requisition_issue_lines (requisition_issue_id, requisition_line_id, item_id, requested_qty_snapshot, issue_qty, uom_id)
     VALUES ($1, $2, $3, 2, 1, $4)`, [B.issueId, B.reqLineId, B.itemA, B.nos]);
  await db.query(
    `INSERT INTO stock_ledger (item_id, txn_type, reference_type, reference_id, reference_no, mln_no, inward_qty, outward_qty, balance_qty, uom_id, txn_date, created_by)
     VALUES ($1, 'REQUISITION_ISSUE', 'REQUISITION', $2, 'ISS-1', 'MLN-ITG-1', 0, 1, 3, $3, CURRENT_DATE, $4)`,
    [B.itemA, B.reqId, B.nos, adminId]);

  await insInventory(db, 'RM', 'ITG-A', 3, 'MATCHED', 'RM');
  return B;
}

/* ── One violation per check ────────────────────────────────────────────── */

type Scenario = { expect: string; seed: (db: Queryable) => Promise<void> };

const SCENARIOS: Record<string, Scenario> = {
  ITEM_NO_UOM: { expect: 'ITG-NOUOM', seed: async (db) => { await insItem(db, 'ITG-NOUOM', { uom: null }); } },
  ITEM_UOM_NOT_A_UNIT: {
    expect: 'ITG-JUNKU',
    seed: async (db) => { const u = await lookup(db, 'UOM', '31-12-99'); await insItem(db, 'ITG-JUNKU', { uom: u }); },
  },
  ITEM_CODE_DUPLICATE: { expect: 'ITG-A', seed: async (db) => { await insItem(db, 'ITG- A'); } },
  ITEM_CODE_NEAR_DUPLICATE: { expect: 'ITGA', seed: async (db) => { await insItem(db, 'ITGA'); } },
  ITEM_DESCRIPTION_DUPLICATE: { expect: 'ITG-C', seed: async (db) => { await insItem(db, 'ITG-C', { desc: 'integrity  ITEM a' }); } },
  ITEM_CODE_LOOKS_LIKE_DESCRIPTION: { expect: 'White Paint', seed: async (db) => { await insItem(db, 'White Paint', { desc: 'White paint, 1 litre tin' }); } },
  ITEM_PLACEHOLDER: { expect: 'ITG-PH', seed: async (db) => { await insItem(db, 'ITG-PH', { desc: 'itg-ph' }); } },
  ITEM_CLASSIFICATION_MISSING: { expect: 'ITG-B', seed: async (db) => { await db.query('UPDATE items SET gst_rate = NULL WHERE id = $1', [B.itemB]); } },
  INACTIVE_ITEM_ON_OPEN_INDENT: {
    expect: 'IND-1 / ITG-A',
    seed: async (db) => {
      await db.query('UPDATE items SET is_active = FALSE WHERE id = $1', [B.itemA]);
      await db.query('UPDATE purchase_indent_lines SET indent_qty = 12 WHERE id = $1', [B.indentLineId]);
    },
  },
  INACTIVE_ITEM_ON_OPEN_PO: { expect: 'PO-1 / ITG-A', seed: async (db) => { await db.query('UPDATE items SET is_active = FALSE WHERE id = $1', [B.itemA]); } },
  INACTIVE_ITEM_ON_OPEN_REQUISITION: { expect: 'REQ-1 / ITG-A', seed: async (db) => { await db.query('UPDATE items SET is_active = FALSE WHERE id = $1', [B.itemA]); } },
  DELETED_ITEM_ON_DOCUMENT: {
    expect: 'IND-1 / ITG-D',
    seed: async (db) => {
      const d = await insItem(db, 'ITG-D');
      await insIndentLine(db, B.indentId, 2, d, 'ITG-D', 1);
      await db.query('UPDATE items SET deleted_at = now() WHERE id = $1', [d]);
    },
  },
  LINE_ITEM_CODE_DIFFERS_FROM_MASTER: { expect: 'GRN-1', seed: async (db) => { await db.query(`UPDATE grn_lines SET item_code = 'ITG-A-OLD' WHERE id = $1`, [B.grnLineId]); } },

  STOCK_LEDGER_MISMATCH: { expect: 'ITG-B', seed: async (db) => { await db.query('UPDATE items SET live_stock_qty = 5 WHERE id = $1', [B.itemB]); } },
  DELETED_ITEM_HOLDS_STOCK: { expect: 'ITG-DEL', seed: async (db) => { await insItem(db, 'ITG-DEL', { stock: 7, deleted: true }); } },
  NEGATIVE_ITEM_STOCK: { expect: 'ITG-B', seed: async (db) => { await db.query('UPDATE items SET live_stock_qty = -2 WHERE id = $1', [B.itemB]); } },
  NEGATIVE_INVENTORY_STOCK: { expect: 'ITG-NEG', seed: async (db) => { await insInventory(db, 'GENERAL', 'ITG-NEG', -3, 'MATCHED', 'GENERAL'); } },
  INVENTORY_ERP_ONLY: { expect: 'ITG-EO', seed: async (db) => { await insInventory(db, 'GENERAL', 'ITG-EO', 9, 'ERP_ONLY', null); } },
  INVENTORY_ERP_ONLY_DUPLICATES_SHEET_ROW: { expect: 'GENERAL ITG-A', seed: async (db) => { await insInventory(db, 'GENERAL', 'ITG-A', 3, 'ERP_ONLY', null); } },
  INVENTORY_DUPLICATE_CATEGORY_CODE: { expect: 'itg-a', seed: async (db) => { await insInventory(db, 'RM', 'itg-a', 1, 'MATCHED', 'RM'); } },
  GRN_LINE_WITHOUT_MLN: { expect: 'GRN-1', seed: async (db) => { await db.query('DELETE FROM grn_line_mlns WHERE grn_line_id = $1', [B.grnLineId]); } },
  GRN_LINE_STOCK_MISMATCH: { expect: 'GRN-1', seed: async (db) => { await db.query(`UPDATE stock_ledger SET inward_qty = 3 WHERE grn_line_id = $1`, [B.grnLineId]); } },
  CANCELLED_GRN_STOCK_NOT_REVERSED: {
    expect: 'GRN-1',
    seed: async (db) => { await db.query(`UPDATE grn_headers SET status = 'CANCELLED', cancel_reason = 'test', cancelled_at = now() WHERE id = $1`, [B.grnId]); },
  },
  LEDGER_ROW_WITHOUT_DOCUMENT: {
    expect: 'TEST-GRN-001',
    seed: async (db) => {
      await db.query(`INSERT INTO stock_ledger (item_id, txn_type, reference_type, reference_id, reference_no, inward_qty, outward_qty, balance_qty, txn_date)
                      VALUES ($1, 'GRN_INWARD', 'GRN', NULL, 'TEST-GRN-001', 10, 0, 10, CURRENT_DATE)`, [B.itemB]);
    },
  },
  DIRECT_ISSUE_LEDGER_MISMATCH: {
    expect: 'DI-1',
    seed: async (db) => {
      const h = await id(db, `INSERT INTO direct_issue_headers (issue_no, issue_date, recipient_user_id, status) VALUES ('DI-1', CURRENT_DATE, $1, 'ISSUED') RETURNING id`, [B.adminId]);
      await db.query(`INSERT INTO direct_issue_lines (direct_issue_id, line_no, item_id, item_code, item_description, issue_qty) VALUES ($1, 1, $2, 'ITG-B', 'x', 1)`, [h, B.itemB]);
    },
  },

  INDENT_LINE_QTY_NOT_POSITIVE: {
    expect: 'IND-1 / ITG-B',
    seed: async (db) => {
      await db.query('ALTER TABLE purchase_indent_lines DROP CONSTRAINT chk_indent_qty');
      await insIndentLine(db, B.indentId, 2, B.itemB, 'ITG-B', 0);
    },
  },
  INDENT_LINE_OVER_ORDERED: { expect: 'IND-1 / ITG-A', seed: async (db) => { await db.query('UPDATE purchase_indent_lines SET indent_qty = 8 WHERE id = $1', [B.indentLineId]); } },
  PO_SOURCE_INDENT_NOT_APPROVED: { expect: 'PO-1', seed: async (db) => { await db.query(`UPDATE purchase_indent_headers SET status = 'PENDING_APPROVAL' WHERE id = $1`, [B.indentId]); } },
  INDENT_REJECTED_WITHOUT_REASON: {
    expect: 'IND-R',
    seed: async (db) => {
      await db.query('ALTER TABLE purchase_indent_headers DROP CONSTRAINT chk_indent_rejection_reason');
      await insIndent(db, 'IND-R', { status: 'REJECTED' });
    },
  },
  INDENT_APPROVED_WITHOUT_APPROVAL_ROW: { expect: 'IND-1', seed: async (db) => { await db.query('DELETE FROM indent_approvals WHERE indent_id = $1', [B.indentId]); } },
  INDENT_REQUIRED_BY_MISSING: { expect: 'IND-1', seed: async (db) => { await db.query('UPDATE purchase_indent_headers SET required_by_date = NULL WHERE id = $1', [B.indentId]); } },
  PO_DATED_BEFORE_INDENT: { expect: 'PO-1', seed: async (db) => { await db.query('UPDATE purchase_order_headers SET po_date = CURRENT_DATE - 1 WHERE id = $1', [B.poId]); } },
  INDENT_DUPLICATE_LINES: { expect: 'IND-1', seed: async (db) => { await insIndentLine(db, B.indentId, 2, B.itemA, 'ITG-A', 1); } },
  INDENT_LINE_UOM_DIFFERS: { expect: 'IND-1', seed: async (db) => { await db.query('UPDATE purchase_indent_lines SET uom_id = $2 WHERE id = $1', [B.indentLineId, B.kg]); } },
  INDENT_TYPE_MISSING_OR_INACTIVE: { expect: 'IND-1', seed: async (db) => { await db.query('UPDATE lookups SET is_active = FALSE WHERE id = $1', [B.indentType]); } },
  INDENT_HEADER_FIELDS_MISSING: { expect: 'IND-1', seed: async (db) => { await db.query('UPDATE purchase_indent_headers SET department_id = NULL WHERE id = $1', [B.indentId]); } },
  INDENT_STALE_PENDING_APPROVAL: { expect: 'IND-OLD', seed: async (db) => { await insIndent(db, 'IND-OLD', { status: 'PENDING_APPROVAL', date: 'CURRENT_DATE - 40' }); } },
  INDENT_DATED_BEFORE_FY: { expect: 'IND-FY', seed: async (db) => { await insIndent(db, 'IND-FY', { status: 'CLOSED', date: `(CURRENT_DATE - interval '2 years')::date` }); } },
  INDENT_WITHOUT_LINES: { expect: 'IND-EMPTY', seed: async (db) => { await insIndent(db, 'IND-EMPTY'); } },

  PO_LINE_RATE_ZERO: { expect: 'PO-1 / ITG-A', seed: async (db) => { await db.query('UPDATE purchase_order_lines SET rate = 0 WHERE id = $1', [B.poLineId]); } },
  PO_RATE_ZERO_SHEET_HAS_RATE: {
    expect: 'PO-1 / ITG-A',
    seed: async (db) => {
      await db.query('UPDATE purchase_order_lines SET rate = 0 WHERE id = $1', [B.poLineId]);
      await insSyncError(db, 'VALUE_MISMATCH', 'CONFLICT', 'PO-1 / ITG-A', { poQty: 10, rate: 120 });
    },
  },
  PO_VALUE_MISMATCH_OPEN: { expect: 'PO-1 / ITG-A', seed: async (db) => { await insSyncError(db, 'VALUE_MISMATCH', 'CONFLICT', 'PO-1 / ITG-A', { poQty: 12, rate: 100 }); } },
  PO_INDENT_LINE_WITHOUT_SOURCE: { expect: 'PO-1', seed: async (db) => { await db.query('DELETE FROM po_indent_sources WHERE po_line_id = $1', [B.poLineId]); } },
  PO_STATUS_NOT_DERIVED: { expect: 'PO-1', seed: async (db) => { await db.query(`UPDATE purchase_order_headers SET status = 'OPEN' WHERE id = $1`, [B.poId]); } },
  PO_MONEY_COLUMNS_INCONSISTENT: {
    expect: 'PO-1',
    seed: async (db) => {
      // amount is a generated column: only a schema change outside the ERP can make it wrong.
      await db.query('ALTER TABLE purchase_order_lines ALTER COLUMN amount DROP EXPRESSION');
      await db.query('UPDATE purchase_order_lines SET amount = 1 WHERE id = $1', [B.poLineId]);
    },
  },
  NEGATIVE_PENDING: {
    expect: 'IND-1',
    seed: async (db) => {
      // The balance views clamp pending at 0; reproduce a view that does not, as a damaged schema would.
      const def = await one<{ d: string }>(db, `SELECT pg_get_viewdef('v_indent_line_balance'::regclass, true) AS d`);
      const unclamped = def.d.replace(/GREATEST\(il\.indent_qty - COALESCE\(src\.ordered_qty, 0::numeric\), 0::numeric\)::numeric\(18,4\) AS pending_qty/,
        '(il.indent_qty - COALESCE(src.ordered_qty, 0::numeric))::numeric(18,4) AS pending_qty');
      expect(unclamped).not.toBe(def.d);
      await db.query(`CREATE OR REPLACE VIEW v_indent_line_balance AS ${unclamped}`);
      await db.query('UPDATE purchase_indent_lines SET indent_qty = 8 WHERE id = $1', [B.indentLineId]);
    },
  },
  PO_DELIVERY_DATE_MISSING: { expect: 'PO-1', seed: async (db) => { await db.query('UPDATE purchase_order_headers SET delivery_date = NULL WHERE id = $1', [B.poId]); } },
  PO_DUPLICATE_LINES: { expect: 'PO-1', seed: async (db) => { await insPoLine(db, B.poId, 2, B.itemA, 'ITG-A', 1); } },
  PO_CHARGES_GST_BASE: { expect: 'PO-1', seed: async (db) => { await db.query('UPDATE purchase_order_headers SET freight_value = 100 WHERE id = $1', [B.poId]); } },
  PO_LINE_GST_ZERO: { expect: 'PO-1 / ITG-A', seed: async (db) => { await db.query('UPDATE purchase_order_lines SET gst_pct = 0 WHERE id = $1', [B.poLineId]); } },
  PO_LINE_UOM_DIFFERS: { expect: 'PO-1 / ITG-A', seed: async (db) => { await db.query('UPDATE purchase_order_lines SET uom_id = $2 WHERE id = $1', [B.poLineId, B.kg]); } },
  PO_STALE_OPEN: {
    expect: 'PO-OLD',
    seed: async (db) => { const p = await insPo(db, 'PO-OLD', { date: 'CURRENT_DATE - 100' }); await insPoLine(db, p, 1, B.itemB, 'ITG-B', 5); },
  },
  OPEN_PO_WITH_UNLINKED_STORE_GRN: {
    expect: 'PO-OPEN',
    seed: async (db) => {
      const p = await insPo(db, 'PO-OPEN'); await insPoLine(db, p, 1, B.itemB, 'ITG-B', 5);
      const g = await insGrn(db, 'GRN-STORE', { createdBy: null }); await insGrnLine(db, g, 1, B.itemB, 'ITG-B', 5, null);
    },
  },
  PO_ON_UNVERIFIED_SUPPLIER: {
    expect: 'PO-1',
    seed: async (db) => {
      const s = await insSupplier(db, 'SUP_ABC123', 'SHEET NAME TRADERS', true);
      await db.query('UPDATE purchase_order_headers SET supplier_id = $2 WHERE id = $1', [B.poId, s]);
    },
  },
  PO_DATED_BEFORE_FY: { expect: 'PO-1', seed: async (db) => { await db.query(`UPDATE purchase_order_headers SET po_date = (CURRENT_DATE - interval '2 years')::date WHERE id = $1`, [B.poId]); } },
  PO_LINE_QTY_NOT_POSITIVE: {
    expect: 'PO-1 / ITG-B',
    seed: async (db) => {
      await db.query('ALTER TABLE purchase_order_lines DROP CONSTRAINT chk_po_qty');
      await insPoLine(db, B.poId, 2, B.itemB, 'ITG-B', 0);
    },
  },
  PO_SOURCES_EXCEED_LINE: { expect: 'PO-1', seed: async (db) => { await db.query('UPDATE po_indent_sources SET consumed_qty = 12 WHERE po_line_id = $1', [B.poLineId]); } },
  PO_WITHOUT_LINES: { expect: 'PO-EMPTY', seed: async (db) => { await insPo(db, 'PO-EMPTY'); } },

  GRN_LINE_NOT_LINKED_TO_PO: { expect: 'GRN-1 / ITG-A', seed: async (db) => { await db.query('UPDATE grn_lines SET po_line_id = NULL WHERE id = $1', [B.grnLineId]); } },
  GRN_PARTLY_LINKED: { expect: 'GRN-1', seed: async (db) => { await insGrnLine(db, B.grnId, 2, B.itemB, 'ITG-B', 1, null); } },
  PO_LINE_OVER_RECEIVED: { expect: 'PO-1', seed: async (db) => { await db.query('UPDATE grn_lines SET grn_qty = 12 WHERE id = $1', [B.grnLineId]); } },
  PROBABLE_DUPLICATE_RECEIPT: {
    expect: 'GRN-SHEET ~ GRN-1',
    seed: async (db) => { const g = await insGrn(db, 'GRN-SHEET', { createdBy: null, poId: B.poId }); await insGrnLine(db, g, 1, B.itemA, 'ITG-A', 4, B.poLineId); },
  },
  GRN_LINE_ITEM_DIFFERS_FROM_PO: { expect: 'GRN-1', seed: async (db) => { await db.query('UPDATE grn_lines SET item_id = $2 WHERE id = $1', [B.grnLineId, B.itemB]); } },
  GRN_ACCEPTED_REJECTED_MISMATCH: {
    expect: 'GRN-1',
    seed: async (db) => {
      await db.query('ALTER TABLE grn_lines DROP CONSTRAINT chk_grn_accepted_rejected');
      await db.query('UPDATE grn_lines SET accepted_qty = 4, rejected_qty = 1 WHERE id = $1', [B.grnLineId]);
    },
  },
  GRN_SUPPLIER_DIFFERS_FROM_PO: {
    expect: 'GRN-1',
    seed: async (db) => { const s = await insSupplier(db, 'ITG-SUP-2', 'Integrity Supplier Two'); await db.query('UPDATE grn_headers SET supplier_id = $2 WHERE id = $1', [B.grnId, s]); },
  },
  GRN_SPANS_SEVERAL_POS: {
    expect: 'GRN-1',
    seed: async (db) => {
      const p = await insPo(db, 'PO-2'); const pl = await insPoLine(db, p, 1, B.itemB, 'ITG-B', 5);
      await insGrnLine(db, B.grnId, 2, B.itemB, 'ITG-B', 1, pl);
    },
  },
  GRN_DUPLICATE_LINES: { expect: 'GRN-1', seed: async (db) => { await insGrnLine(db, B.grnId, 2, B.itemA, 'ITG-A', 1, B.poLineId); } },
  GRN_DATED_BEFORE_PO: { expect: 'GRN-1', seed: async (db) => { await db.query('UPDATE grn_headers SET grn_date = CURRENT_DATE - 1 WHERE id = $1', [B.grnId]); } },
  GRN_TYPE_MISSING_OR_INACTIVE: { expect: 'GRN-1', seed: async (db) => { await db.query('UPDATE grn_headers SET grn_type_id = NULL WHERE id = $1', [B.grnId]); } },
  GRN_UNLINKED_ON_PLACEHOLDER_SUPPLIER: {
    expect: 'GRN-1 / ITG-A',
    seed: async (db) => {
      const s = await insSupplier(db, 'SUP-UNSPECIFIED', 'Unspecified / Direct Store Inward', true);
      await db.query('UPDATE grn_headers SET supplier_id = $2 WHERE id = $1', [B.grnId, s]);
      await db.query('UPDATE grn_lines SET po_line_id = NULL WHERE id = $1', [B.grnLineId]);
    },
  },
  GRN_ON_UNVERIFIED_SUPPLIER: {
    expect: 'GRN-1',
    seed: async (db) => {
      const s = await insSupplier(db, 'SUP_ABC123', 'SHEET NAME TRADERS', true);
      await db.query('UPDATE grn_headers SET supplier_id = $2 WHERE id = $1', [B.grnId, s]);
    },
  },
  GRN_LINE_UOM_DIFFERS_FROM_PO: { expect: 'GRN-1 / ITG-A', seed: async (db) => { await db.query('UPDATE grn_lines SET uom_id = $2 WHERE id = $1', [B.grnLineId, B.kg]); } },
  GRN_WITHOUT_LINES: { expect: 'GRN-EMPTY', seed: async (db) => { await insGrn(db, 'GRN-EMPTY'); } },
  DOCUMENT_NUMBER_NEAR_DUPLICATE: { expect: 'PO-1', seed: async (db) => { await insPo(db, 'PO1', { status: 'DRAFT' }); } },

  REQ_ISSUED_OVER_APPROVED: { expect: 'REQ-1 / ITG-A', seed: async (db) => { await db.query('UPDATE requisition_lines SET approved_qty = 0.5 WHERE id = $1', [B.reqLineId]); } },
  REQ_ISSUED_OVER_REQUESTED: { expect: 'REQ-1 / ITG-A', seed: async (db) => { await db.query('UPDATE requisition_lines SET requested_qty = 0.5 WHERE id = $1', [B.reqLineId]); } },
  REQ_ISSUE_LEDGER_MISMATCH: { expect: 'ISS-1', seed: async (db) => { await db.query(`DELETE FROM stock_ledger WHERE txn_type = 'REQUISITION_ISSUE' AND reference_no = 'ISS-1'`); } },
  REQ_APPROVED_WITHOUT_APPROVAL_ROW: { expect: 'REQ-1', seed: async (db) => { await db.query('DELETE FROM requisition_approvals WHERE requisition_id = $1', [B.reqId]); } },
  REQ_STALE_PENDING_APPROVAL: { expect: 'REQ-OLD', seed: async (db) => { await insReq(db, 'REQ-OLD', 'PENDING_APPROVAL', 'CURRENT_DATE - 40'); } },
  REQ_STALE_APPROVED_NOT_ISSUED: { expect: 'REQ-WAIT', seed: async (db) => { await insReq(db, 'REQ-WAIT', 'APPROVED', 'CURRENT_DATE - 40', true); } },
  REQ_DATE_IMPLAUSIBLE: { expect: 'REQ-FUT', seed: async (db) => { await insReq(db, 'REQ-FUT', 'DRAFT', 'CURRENT_DATE + 10'); } },

  SYNC_OPEN_ERRORS: { expect: 'ROW-KEY-1', seed: async (db) => { await insSyncError(db, 'REQUIRED_FIELD_MISSING', 'ERROR', 'ROW-KEY-1'); } },
  SYNC_OPEN_WARNINGS: { expect: 'ROW-KEY-2', seed: async (db) => { await insSyncError(db, 'INVALID_UNIT', 'WARNING', 'ROW-KEY-2'); } },
  SYNC_FAILED_RUNS_RECENT: { expect: 'Run #', seed: async (db) => { await insJob(db, 'FAILED'); } },
  SYNC_RUN_STUCK: { expect: 'Run #', seed: async (db) => { await insJob(db, 'RUNNING', `now() - interval '3 hours'`); } },
  NO_ACTIVE_SUPER_ADMIN: {
    expect: 'SUPER_ADMIN',
    seed: async (db) => {
      await db.query(`UPDATE users SET is_active = FALSE WHERE id IN (
        SELECT ur.user_id FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE r.code = 'SUPER_ADMIN')`);
    },
  },
};

const ROLLBACK = new Error('rollback');
/** Runs `fn` in a transaction that is always rolled back. */
async function inRollback(fn: (tx: Queryable) => Promise<void>): Promise<void> {
  const db = await getDb();
  try {
    await db.transaction(async (tx) => { await fn(tx); throw ROLLBACK; });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
}

/* ── Setup ──────────────────────────────────────────────────────────────── */

beforeAll(async () => {
  const { ensureStorageDirs } = await import('../config/env.js');
  const { runMigrations } = await import('../db/migrate.js');
  const { seedSystem } = await import('../db/seed.js');
  const driver = await import('../db/driver.js');
  const { createApp } = await import('../app.js');
  reg = await import('../domain/integrity-checks.js');
  routes = await import('../modules/admin/integrity.routes.js');

  ensureStorageDirs();
  const db = await driver.getDatabase();
  getDb = driver.getDatabase as unknown as typeof getDb;
  closeDb = driver.closeDatabase;

  await db.query('DROP SCHEMA IF EXISTS public CASCADE');
  await db.query('CREATE SCHEMA public');
  await runMigrations({ silent: true });
  await seedSystem();
  // These tests use items without stock; the Zero Live Stock rule (ON by default) is covered by requisition-zero-stock.test.ts.
  await (await import('../db/index.js')).query("UPDATE app_settings SET value = 'false'::jsonb WHERE key = 'requisition.restrict_zero_stock'");

  app = createApp();
  adminToken = await signInAndRotate('10221', 'Admin@12345', 'Zolex@Test2026');

  const rolesRes = await request(app).get('/api/v1/roles').set(auth(adminToken));
  const employeeRole = rolesRes.body.data.find((r: { code: string }) => r.code === 'EMPLOYEE');
  const u = await request(app).post('/api/v1/users').set(auth(adminToken)).send({
    employeeId: 'EMP-INTEG-1', employeeName: 'Integrity Reader', designation: 'Staff',
    password: 'Password123!@', roleIds: [employeeRole.id],
  });
  expect(u.status).toBe(201);
  employeeToken = await signInAndRotate('EMP-INTEG-1', 'Password123!@', 'Password456!@');

  await db.transaction(async (tx) => { await buildBase(tx); });
}, 180_000);

afterAll(async () => {
  routes?.setIntegrityRegistryForTests(null);
  if (!dbClosed) await closeDb?.();
});

/* ── Tests ──────────────────────────────────────────────────────────────── */

describe('integrity check registry', () => {
  it('every check has a unique code, an area, a label, a cause and who decides', () => {
    const codes = reg.INTEGRITY_CHECKS.map((c) => c.code);
    expect(new Set(codes).size).toBe(codes.length);
    for (const c of reg.INTEGRITY_CHECKS) {
      expect(reg.INTEGRITY_AREAS).toContain(c.area);
      expect(c.label.length).toBeGreaterThan(5);
      expect(c.cause.length).toBeGreaterThan(3);
      expect(c.decides.length).toBeGreaterThan(3);
      expect(Boolean(c.sql) !== Boolean(c.sheetOnly)).toBe(true);
    }
    // The doctor's eight ADR-005 invariants are in the registry.
    expect(reg.INTEGRITY_CHECKS.filter((c) => c.invariant).map((c) => c.code).sort()).toEqual([
      'INDENT_LINE_OVER_ORDERED', 'INDENT_REJECTED_WITHOUT_REASON', 'NEGATIVE_PENDING', 'NO_ACTIVE_SUPER_ADMIN',
      'PO_LINE_OVER_RECEIVED', 'PO_MONEY_COLUMNS_INCONSISTENT', 'PO_SOURCE_INDENT_NOT_APPROVED', 'PO_STATUS_NOT_DERIVED',
    ]);
  });

  it('every database check has a seeded-violation scenario in this file', () => {
    const dbChecks = reg.INTEGRITY_CHECKS.filter((c) => c.sql).map((c) => c.code).sort();
    expect(Object.keys(SCENARIOS).sort()).toEqual(dbChecks);
  });

  it('a clean, consistent chain gives 0 on every database check', async () => {
    const db = await getDb();
    const report = await reg.runIntegrityChecks(db as unknown as Queryable);
    const notClean = report.checks.filter((c) => c.status !== 'OK' && c.status !== 'NOT_VERIFIED')
      .map((c) => `${c.code}: ${c.status} ${c.count} ${c.note ?? ''} ${c.samples.map((s) => `${s.docNo} (${s.detail})`).join('; ')}`);
    expect(notClean).toEqual([]);
    expect(report.summary.failed).toBe(0);
    expect(report.summary.invariantFailures).toBe(0);
  });

  it('sheet-only checks are reported verified:false with their reason and never run', async () => {
    const db = await getDb();
    const report = await reg.runIntegrityChecks(db as unknown as Queryable);
    const sheet = report.checks.filter((c) => reg.INTEGRITY_CHECKS.find((k) => k.code === c.code)?.sheetOnly);
    expect(sheet.length).toBeGreaterThan(5);
    for (const c of sheet) {
      expect(c.verified).toBe(false);
      expect(c.status).toBe('NOT_VERIFIED');
      expect(c.count).toBeNull();
      expect(c.note && c.note.length).toBeTruthy();
    }
    expect(report.notVerified.map((n) => n.code).sort()).toEqual(sheet.map((c) => c.code).sort());
  });

  for (const [code, sc] of Object.entries(SCENARIOS)) {
    it(`${code}: one seeded violation counts 1 and names its document`, async () => {
      const check = reg.findIntegrityCheck(code)!;
      expect(check).toBeTruthy();
      await inRollback(async (tx) => {
        await sc.seed(tx);
        const r = await reg.runIntegrityCheck(tx, check);
        expect(r.note).toBeNull();
        expect(r.status).toBe('FINDINGS');
        expect(r.verified).toBe(true);
        expect(r.count).toBe(1);
        expect(r.samples).toHaveLength(1);
        expect(r.samples[0]!.docNo).toContain(sc.expect);
        expect(r.samples[0]!.detail.length).toBeGreaterThan(0);
        // The rows page lists the same violation.
        const page = await reg.integrityCheckRows(tx, check, 1, 50);
        expect(page.total).toBe(1);
        expect(page.rows[0]!.docNo).toBe(r.samples[0]!.docNo);
      });
    });
  }

  it('the rollback left the clean chain untouched', async () => {
    const db = await getDb();
    const report = await reg.runIntegrityChecks(db as unknown as Queryable);
    expect(report.summary.withFindings).toBe(0);
  });

  it('a check whose SQL throws is verified:false with the reason; the other checks still run (also inside a transaction)', async () => {
    const broken: IntegrityCheck = {
      code: 'BROKEN_CHECK', area: 'system', label: 'A broken check', severity: 'LOW', unit: 'rows',
      cause: 'test', decides: 'test', sql: 'SELECT doc_no FROM no_such_table',
    };
    const checks = [reg.findIntegrityCheck('ITEM_NO_UOM')!, broken, reg.findIntegrityCheck('GRN_LINE_NOT_LINKED_TO_PO')!];
    const db = await getDb();
    const plain = await reg.runIntegrityChecks(db as unknown as Queryable, { checks });
    const inTx = await db.transaction((tx) => reg.runIntegrityChecks(tx, { checks, savepoints: true }));
    for (const report of [plain, inTx]) {
      expect(report.checks.map((c) => c.status)).toEqual(['OK', 'ERROR', 'OK']);
      const b = report.checks[1]!;
      expect(b.verified).toBe(false);
      expect(b.count).toBeNull();
      expect(b.note).toMatch(/could not run/i);
      expect(report.summary.failed).toBe(1);
      expect(report.notVerified.map((n) => n.code)).toContain('BROKEN_CHECK');
    }
  });
});

describe('GET /admin/data-management/integrity', () => {
  it('answers the full report to a system administrator', async () => {
    const res = await request(app).get(URL_BASE).set(auth(adminToken));
    expect(res.status).toBe(200);
    const report = res.body.data as IntegrityReport;
    expect(report.checks).toHaveLength(reg.INTEGRITY_CHECKS.length);
    expect(report.schemaVersion).toMatch(/^\d{3}_/);
    expect(report.summary.failed).toBe(0);
    const one = report.checks.find((c) => c.code === 'GRN_LINE_NOT_LINKED_TO_PO')!;
    expect(one).toMatchObject({ area: 'grns', verified: true, status: 'OK', count: 0 });
    expect(one.cause.length).toBeGreaterThan(0);
    expect(one.decides.length).toBeGreaterThan(0);
  });

  it('filters by area', async () => {
    const res = await request(app).get(`${URL_BASE}?area=requisitions`).set(auth(adminToken));
    expect(res.status).toBe(200);
    const areas = new Set((res.body.data as IntegrityReport).checks.map((c) => c.area));
    expect([...areas]).toEqual(['requisitions']);
    expect((await request(app).get(`${URL_BASE}?area=nonsense`).set(auth(adminToken))).status).toBe(422);
  });

  it('refuses a user without system.admin', async () => {
    expect((await request(app).get(URL_BASE).set(auth(employeeToken))).status).toBe(403);
    expect((await request(app).get(`${URL_BASE}/GRN_LINE_NOT_LINKED_TO_PO/rows`).set(auth(employeeToken))).status).toBe(403);
    expect((await request(app).get(URL_BASE)).status).toBe(401);
  });

  it('one failing check never breaks the endpoint', async () => {
    routes.setIntegrityRegistryForTests([
      reg.findIntegrityCheck('ITEM_NO_UOM')!,
      { code: 'BROKEN_CHECK', area: 'system', label: 'A broken check', severity: 'LOW', unit: 'rows', cause: 'x', decides: 'x', sql: 'SELECT 1/0 AS doc_no' },
      reg.findIntegrityCheck('PO_STATUS_NOT_DERIVED')!,
    ]);
    try {
      const res = await request(app).get(URL_BASE).set(auth(adminToken));
      expect(res.status).toBe(200);
      const checks = (res.body.data as IntegrityReport).checks;
      expect(checks.map((c) => [c.code, c.status, c.verified])).toEqual([
        ['ITEM_NO_UOM', 'OK', true], ['BROKEN_CHECK', 'ERROR', false], ['PO_STATUS_NOT_DERIVED', 'OK', true],
      ]);
      expect(checks[1]!.note).toMatch(/could not run/i);
    } finally {
      routes.setIntegrityRegistryForTests(null);
    }
  });

  it('pages and downloads one check\'s rows; unknown and sheet-only checks are refused', async () => {
    const db = await getDb();
    // Persist three violations of one check (kept for the doctor parity test below).
    await db.transaction(async (tx) => {
      for (const n of [1, 2, 3]) {
        const g = await insGrn(tx, `GRN-UNLINKED-${n}`, { createdBy: null });
        const gl = await insGrnLine(tx, g, 1, B.itemB, 'ITG-B', n, null);
        await tx.query(`INSERT INTO grn_line_mlns (mln_no, grn_line_id, grn_id, item_id, sr_no, qty, uom_id) VALUES ($1, $2, $3, $4, 1, $5, $6)`,
          [`MLN-ITG-U${n}`, gl, g, B.itemB, n, B.nos]);
        await tx.query(
          `INSERT INTO stock_ledger (item_id, txn_type, reference_type, reference_id, reference_no, grn_line_id, inward_qty, outward_qty, balance_qty, txn_date)
           VALUES ($1, 'GRN_INWARD', 'GRN', $2, $3, $4, $5, 0, 0, CURRENT_DATE)`, [B.itemB, g, `GRN-UNLINKED-${n}`, gl, n]);
      }
      await tx.query('UPDATE items SET live_stock_qty = 6 WHERE id = $1', [B.itemB]);
    });

    const p1 = await request(app).get(`${URL_BASE}/GRN_LINE_NOT_LINKED_TO_PO/rows?page=1&pageSize=2`).set(auth(adminToken));
    expect(p1.status).toBe(200);
    expect(p1.body.meta).toMatchObject({ total: 3, page: 1, pageSize: 2, totalPages: 2, code: 'GRN_LINE_NOT_LINKED_TO_PO' });
    expect(p1.body.data).toHaveLength(2);
    const p2 = await request(app).get(`${URL_BASE}/grn_line_not_linked_to_po/rows?page=2&pageSize=2`).set(auth(adminToken));
    expect(p2.body.data).toHaveLength(1);
    const all = [...p1.body.data, ...p2.body.data].map((r: { docNo: string }) => r.docNo).sort();
    expect(all).toEqual(['GRN-UNLINKED-1 / ITG-B', 'GRN-UNLINKED-2 / ITG-B', 'GRN-UNLINKED-3 / ITG-B']);
    expect(p1.body.data[0]).toMatchObject({ entity: 'grn' });
    expect(typeof p1.body.data[0].entityId).toBe('number');

    const csv = await request(app).get(`${URL_BASE}/GRN_LINE_NOT_LINKED_TO_PO/rows?format=csv`).set(auth(adminToken));
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.headers['content-disposition']).toMatch(/Integrity_GRN_LINE_NOT_LINKED_TO_PO\.csv/);
    const lines = csv.text.split('\r\n');
    expect(lines[0]).toBe('Check,Document / record,Detail,Record type,Record id');
    expect(lines).toHaveLength(4);
    expect(csv.text).toContain('GRN-UNLINKED-2 / ITG-B');

    expect((await request(app).get(`${URL_BASE}/NO_SUCH_CHECK/rows`).set(auth(adminToken))).status).toBe(404);
    const sheet = await request(app).get(`${URL_BASE}/SHEET_GRN_ROWS_COMPLETE/rows`).set(auth(adminToken));
    expect(sheet.status).toBe(422);
    expect(sheet.body.error.message).toMatch(/not checked by the ERP/);

    // The report counts the same three.
    const rep = await request(app).get(URL_BASE).set(auth(adminToken));
    const c = (rep.body.data as IntegrityReport).checks.find((k) => k.code === 'GRN_LINE_NOT_LINKED_TO_PO')!;
    expect(c.count).toBe(3);
    expect(c.samples.map((s) => s.docNo)).toHaveLength(3);
  });
});

describe('database doctor', () => {
  it('reports the same counts as the endpoint (cli-doctor --json, a separate process)', async () => {
    const db = await getDb();
    // A few more persisted findings, so the comparison is not all zeros.
    await db.transaction(async (tx) => {
      await insItem(tx, 'ITG-PARITY-PH', { desc: 'ITG-PARITY-PH' });
      await tx.query(`UPDATE purchase_order_lines SET gst_pct = 0 WHERE id = $1`, [B.poLineId]);
      await insSyncError(tx, 'REQUIRED_FIELD_MISSING', 'ERROR', 'PARITY-KEY');
      await tx.query('UPDATE purchase_indent_lines SET indent_qty = 8 WHERE id = $1', [B.indentLineId]); // an invariant fails
    });
    const res = await request(app).get(URL_BASE).set(auth(adminToken));
    expect(res.status).toBe(200);
    const endpoint = res.body.data as IntegrityReport;
    expect(endpoint.summary.withFindings).toBeGreaterThanOrEqual(4);

    // PGlite is single-process: the doctor opens the same data directory once the test lets go of it.
    await closeDb();
    dbClosed = true;
    const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');
    const run = spawnSync(process.execPath, [tsxCli, 'src/db/cli-doctor.ts', '--json'], {
      cwd: backend, env: { ...process.env, LOG_LEVEL: 'silent' }, encoding: 'utf8', timeout: 180_000,
    });
    const lastLine = run.stdout.trim().split('\n').pop() ?? '';
    expect(lastLine.startsWith('{'), `doctor stdout: ${run.stdout.slice(0, 500)} stderr: ${run.stderr.slice(0, 1500)}`).toBe(true);
    const doctor = JSON.parse(lastLine) as IntegrityReport;
    // An invariant fails (the over-ordered line), so the doctor exits 1, as it always has.
    expect(run.status).toBe(1);

    const counts = (r: IntegrityReport) => Object.fromEntries(r.checks.map((c) => [c.code, [c.status, c.count]]));
    expect(counts(doctor)).toEqual(counts(endpoint));
    expect(doctor.checks.find((c) => c.code === 'INDENT_LINE_OVER_ORDERED')!.samples[0]!.docNo).toBe('IND-1 / ITG-A');
  }, 240_000);
});
