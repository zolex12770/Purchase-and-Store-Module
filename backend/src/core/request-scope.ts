/**
 * What one request has done to the database, as far as the request needs to know.
 *
 * Only the idempotency middleware (core/idempotency.ts) asks, and it asks one thing:
 * did a transaction commit while this request ran? A request that failed after one
 * did may have saved its document, so a retry must not run it again; one that failed
 * before any did saved nothing, so a retry may. The answer comes from withTransaction
 * (db/index.ts), the one door every business write goes through.
 *
 * Kept apart from the middleware so db/index.ts does not import the HTTP layer.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestScope {
  committed: boolean;
}

const scope = new AsyncLocalStorage<RequestScope>();

/** Runs `fn` (and everything it starts or awaits) in a fresh scope it is handed. */
export function runInRequestScope<T>(fn: (scope: RequestScope) => T): T {
  const s: RequestScope = { committed: false };
  return scope.run(s, () => fn(s));
}

/** A transaction has just committed (withTransaction). Outside a scope it does nothing. */
export function noteTransactionCommitted(): void {
  const s = scope.getStore();
  if (s) s.committed = true;
}
