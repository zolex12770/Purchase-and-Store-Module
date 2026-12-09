/**
 * Who is acting, and from where, for the Document History triggers (migration 069).
 *
 * The history is written by the database itself (AFTER triggers on the document
 * tables), so the triggers need to know the actor without every route passing it.
 * This keeps it in AsyncLocalStorage: the auth middleware enters it for a signed-in
 * request (source ERP), the business-sheet import for its run (source GOOGLE_SHEET),
 * and withTransaction (db/index.ts) hands it to the transaction as transaction-local
 * settings (set_config(..., true)), which vanish at COMMIT or ROLLBACK. PGlite runs
 * one transaction at a time, so a setting can never leak into another request's work.
 *
 * Nothing here decides access; it only labels what the database records.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Queryable } from '../db/driver.js';

/** Where a recorded change came from (document_history.source). */
export type HistorySource = 'ERP' | 'GOOGLE_SHEET' | 'GOOGLE_DB' | 'AUTOMATED' | 'SYSTEM';

export interface ActorContext {
  userId?: number | null;
  name?: string | null;
  source: HistorySource;
}

const store = new AsyncLocalStorage<ActorContext>();

/** Runs `fn` (and everything it starts or awaits) as `ctx`. */
export function runWithActor<T>(ctx: ActorContext, fn: () => T): T {
  return store.run(ctx, fn);
}

/** The actor of the work in progress, if any. */
export function currentActor(): ActorContext | undefined {
  return store.getStore();
}

/**
 * Hands the current actor to the transaction `tx` (transaction-local). Without an actor
 * it sets nothing and the triggers record SYSTEM.
 */
export async function applyActorToTransaction(tx: Queryable, ctx: ActorContext | undefined = currentActor()): Promise<void> {
  if (!ctx) return;
  await tx.query(
    `SELECT set_config('zolex.actor_user_id', $1, true),
            set_config('zolex.actor_name', $2, true),
            set_config('zolex.history_source', $3, true)`,
    [ctx.userId != null ? String(ctx.userId) : '', ctx.name ?? '', ctx.source],
  );
}

/**
 * The reason/comment the next history rows of this transaction carry (a short-close or
 * reopen reason), when the changed row has no reason column of its own.
 */
export async function setHistoryReason(tx: Queryable, reason: string | null | undefined): Promise<void> {
  await tx.query(`SELECT set_config('zolex.history_reason', $1, true)`, [(reason ?? '').slice(0, 1000)]);
}
