/**
 * Audit trail writer (SRS §24).
 *
 * Every critical mutation records actor, action, entity, before/after values,
 * source, request context and result. Audit writes must NEVER break the business
 * operation: when written inside the caller's transaction they share its fate,
 * and the fire-and-forget variant swallows its own failures after logging them.
 */
import type { Request } from 'express';
import { query, txQuery, type Queryable } from '../db/index.js';
import { logger } from './logger.js';

export type AuditAction =
  | 'LOGIN' | 'LOGIN_FAILED' | 'LOGOUT' | 'TOKEN_REFRESH' | 'PASSWORD_CHANGE' | 'PASSWORD_RESET'
  | 'CREATE' | 'UPDATE' | 'DELETE' | 'RESTORE'
  | 'SUBMIT' | 'APPROVE' | 'REJECT' | 'RETURN' | 'UNAPPROVE' | 'CANCEL' | 'CLOSE' | 'REOPEN' | 'ISSUE' | 'POST'
  | 'IMPORT' | 'EXPORT' | 'PRINT'
  | 'SYNC' | 'SYNC_TOGGLE'
  | 'BACKUP' | 'RESTORE_BACKUP' | 'PURGE'
  | 'ROLE_ASSIGN' | 'PERMISSION_CHANGE' | 'SETTING_CHANGE'
  // Release 1 supplier mapping and store GRN import (r1-contract.md section 4).
  | 'SUPPLIER_HOLDER_CREATE' | 'SUPPLIER_CORRECT' | 'SUPPLIER_CONFIRM_NEW' | 'SUPPLIER_EXCEPTION_DISMISS'
  | 'SUPPLIER_DEACTIVATE_EMPTIED' | 'SUPPLIER_BULK_CORRECT' | 'SYNC_CREATE_GRN' | 'SYNC_REPAIR'
  // Migration 141: an authorised change of a recorded QC decision.
  | 'QC_DECISION_CHANGE'
  // Migration 147: an authorised amendment of an approved indent, an issued PO or a posted GRN.
  | 'AMEND'
  // p2-auth: password management and two-factor authentication (never with a secret in the row).
  | 'PASSWORD_RESET_LINK' | 'PASSWORD_FORCE_CHANGE' | 'SESSION_REVOKE' | 'ACCOUNT_UNLOCK'
  | 'TWO_FACTOR_ENABLE' | 'TWO_FACTOR_DISABLE' | 'TWO_FACTOR_RESET' | 'TWO_FACTOR_RECOVERY_CODES' | 'LOGIN_2FA_FAILED';

export type AuditSource = 'API' | 'GOOGLE_SYNC' | 'IMPORT' | 'SYSTEM';

export interface AuditActor {
  userId?: number | null;
  employeeId?: string | null;
  name?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  requestId?: string | null;
}

export interface AuditEntry {
  actor?: AuditActor;
  action: AuditAction;
  entity: string;
  entityId?: string | number | null;
  entityLabel?: string | null;
  before?: unknown;
  after?: unknown;
  source?: AuditSource;
  result?: 'SUCCESS' | 'FAILURE' | 'PARTIAL';
  message?: string | null;
}

const SQL = `
  INSERT INTO audit_logs
    (actor_user_id, actor_employee_id, actor_name, action, entity, entity_id, entity_label,
     before_data, after_data, source, result, message, ip_address, user_agent, request_id)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
`;

/** Values that must never be persisted into the audit trail. */
const SENSITIVE = new Set([
  'password', 'password_hash', 'passwordHash', 'newPassword', 'currentPassword',
  'confirmPassword', 'refresh_token_hash', 'token', 'secret',
]);

export function scrub(value: unknown, depth = 0): unknown {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || depth > 8) return value;
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1));
  // A value with its own JSON form (Date -> ISO instant, Decimal -> string, Buffer -> {type,data}) is kept in that
  // form. Rebuilding it from Object.entries() lost it: PGlite returns DATE/TIMESTAMP columns as Date objects, and every
  // date in an audit snapshot (e.g. a permanent delete's full row snapshot) was stored as {}.
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === 'function') return scrub(toJSON.call(value), depth + 1);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SENSITIVE.has(k) ? '[redacted]' : scrub(v, depth + 1);
  }
  return out;
}

function toParams(entry: AuditEntry): unknown[] {
  const a = entry.actor ?? {};
  const before = scrub(entry.before);
  const after = scrub(entry.after);
  return [
    a.userId ?? null,
    a.employeeId ?? null,
    a.name ?? null,
    entry.action,
    entry.entity,
    entry.entityId != null ? String(entry.entityId) : null,
    entry.entityLabel ?? null,
    before === undefined ? null : JSON.stringify(before),
    after === undefined ? null : JSON.stringify(after),
    entry.source ?? 'API',
    entry.result ?? 'SUCCESS',
    entry.message ?? null,
    a.ip ?? null,
    a.userAgent ?? null,
    a.requestId ?? null,
  ];
}

/**
 * Writes an audit row inside an existing transaction.
 * Use this for business mutations: if the document rolls back, so does its audit
 * record, and the trail can never claim something happened that did not.
 */
export async function auditIn(tx: Queryable, entry: AuditEntry): Promise<void> {
  await txQuery(tx, SQL, toParams(entry));
}

/** auditIn, answering the new audit_logs row's id (a record that points at its audit snapshot). */
export async function auditInReturningId(tx: Queryable, entry: AuditEntry): Promise<number> {
  const rows = await txQuery<{ id: string | number }>(tx, `${SQL} RETURNING id`, toParams(entry));
  return Number(rows[0]!.id);
}

/**
 * Writes an audit row outside any transaction, never throwing.
 * Use for observational events (login, export, print) where failing the user's
 * request because the audit insert failed would be the worse outcome.
 */
export async function audit(entry: AuditEntry): Promise<void> {
  try {
    await query(SQL, toParams(entry));
  } catch (err) {
    logger.error('Audit write failed', {
      action: entry.action,
      entity: entry.entity,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Builds an actor descriptor from the authenticated request. */
export function actorFrom(req: Request): AuditActor {
  const user = req.user;
  return {
    userId: user?.id ?? null,
    employeeId: user?.employeeId ?? null,
    name: user?.employeeName ?? null,
    ip: req.ip ?? null,
    userAgent: req.get('user-agent') ?? null,
    requestId: (req.res?.locals.requestId as string | undefined) ?? null,
  };
}

export const SYSTEM_ACTOR: AuditActor = { userId: null, employeeId: 'SYSTEM', name: 'System' };
