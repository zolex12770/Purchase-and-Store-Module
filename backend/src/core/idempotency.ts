/**
 * Idempotency keys: a create or post that arrives twice runs once (migration 035).
 *
 * The client gives up on a request after 90 s while the server may still commit it,
 * a double click can get past a screen, and a re-send after a lost answer ran the
 * handler again: two POs from one indent quantity, two GRNs for one delivery, two
 * stock movements. A request that carries an Idempotency-Key now runs once per key.
 *
 * ── Opting a route in ─────────────────────────────────────────────────────────
 *
 *   router.post('/', requirePermission('grn.create'), idempotent(), validateBody(grnSchema), asyncHandler(...));
 *
 *   · after the permission check, so a user who may not act never claims a key;
 *   · before validateBody, so the body that is compared is the one the client sent;
 *   · only on a route that answers JSON. A file download is never kept or replayed.
 *
 * ── What the client sends ─────────────────────────────────────────────────────
 *
 *   Idempotency-Key: <a UUID made once per form submission, the same on every retry of it>
 *
 *   The frontend does this through lib/submission.ts (useSubmitOnce). A request
 *   without the header behaves exactly as it always has.
 *
 * ── What happens ──────────────────────────────────────────────────────────────
 *
 *   first request with a key          runs; a 2xx JSON answer is kept for 24 hours
 *   the same key and the same request the kept answer, with Idempotent-Replay: true;
 *                                     nothing runs, nothing is written
 *   the same key while the first runs waits for the first (up to 45 s), then the
 *                                     kept answer; 409 if it is still running then
 *   the same key, another body or URL 422, nothing runs
 *   the first failed and saved nothing (a refusal, a crash before any commit):
 *                                     nothing is kept, so a retry runs normally
 *   the first saved and then failed, or the server stopped while it ran:
 *                                     409 on every retry; it never runs again, since
 *                                     its document may exist
 *   another user's key                independent: keys belong to one user
 *
 * "Saved" means a withTransaction committed during the request (core/request-scope.ts).
 * Every business write goes through withTransaction; a route that writes outside it
 * must not opt in.
 */
import crypto from 'node:crypto';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { query, queryOne } from '../db/index.js';
import { AppError, ConflictError, ValidationError } from './errors.js';
import { logger } from './logger.js';
import { runInRequestScope, type RequestScope } from './request-scope.js';

export const IDEMPOTENCY_HEADER = 'Idempotency-Key';
export const REPLAY_HEADER = 'Idempotent-Replay';

/** A UUID, or any token of 8 to 128 letters, digits, '-' and '_'. */
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

/**
 * waitMs: how long a repeat waits for the first request; below the client's 90 s limit,
 * so the repeat itself still gets an answer. pollMs: how often it looks again when the
 * first runs in another process (DB_DRIVER=pg). An object so the tests can shorten the wait.
 */
export const idempotencyTiming = { waitMs: 45_000, pollMs: 250 };
/** How long an answer is kept. */
export const IDEMPOTENCY_RETENTION_HOURS = 24;

/** A claim older than this process that is still running was cut off by a restart.
    (The embedded database is opened by one process only; with several processes on a
    PostgreSQL server a claim made by an older process still running would be taken for
    one cut off, which refuses a repeat rather than running it twice.) */
let processStartedAt = Date.now();
export const getProcessStartedAt = () => processStartedAt;
export const setProcessStartedAtForTest = (ms: number) => { processStartedAt = ms; };

type KeyState = 'IN_PROGRESS' | 'DONE' | 'UNCERTAIN';

interface KeyRow {
  id: string;
  method: string;
  route_path: string;
  body_hash: string;
  state: KeyState;
  status_code: number | null;
  response_json: unknown;
  created_at: string | Date;
}

interface Fingerprint {
  method: string;
  path: string;
  hash: string;
}

/** Requests this process is running under a key: a repeat waits on this instead of polling. */
const running = new Map<string, Promise<void>>();

/* ── Errors: plain words, and a marker the client can act on (details.idempotency) ── */

const keyReused = () => new AppError(
  'VALIDATION_ERROR', 422,
  'This form was already sent once with different details, so this attempt was not run and nothing was saved. ' +
  'Check the details and press the button again.',
  { details: { idempotency: 'KEY_REUSED' } },
);

const stillRunning = () => ConflictError(
  'Your earlier attempt is still being saved. Wait a minute, then open the list to check it before trying again.',
  { idempotency: 'IN_PROGRESS' },
);

const uncertain = () => ConflictError(
  'This was sent before and may already be saved, but its answer was lost. Open the list and check it before entering it again. ' +
  'If it is not there, reload the page and enter it again.',
  { idempotency: 'UNCERTAIN' },
);

/* ── Request identity ───────────────────────────────────────────────────────── */

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(obj).sort().map((k) => [k, sortKeys(obj[k])]));
  }
  return value;
}

/** The same body hashes the same whatever order its keys were written in. */
export function bodyHash(body: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(sortKeys(body ?? null)) ?? 'null').digest('hex');
}

/** Waits for `promise` (if any) or `ms`, whichever comes first, leaving no timer behind. */
async function waitFor(promise: Promise<void> | undefined, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const sleep = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
  try {
    await (promise ? Promise.race([promise, sleep]) : sleep);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Claims the key for this request, or finds the answer it already has. Throws the
 * refusals above.
 */
async function claim(
  userId: number, key: string, fp: Fingerprint,
): Promise<{ kind: 'claimed'; id: string } | { kind: 'replay'; row: KeyRow }> {
  const deadline = Date.now() + idempotencyTiming.waitMs;
  for (;;) {
    const inserted = await queryOne<{ id: string }>(
      `INSERT INTO idempotency_keys (user_id, idempotency_key, method, route_path, body_hash)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, idempotency_key) DO NOTHING
       RETURNING id`,
      [userId, key, fp.method, fp.path, fp.hash],
    );
    if (inserted) return { kind: 'claimed', id: String(inserted.id) };

    const row = await queryOne<KeyRow>(
      `SELECT id, method, route_path, body_hash, state, status_code, response_json, created_at
         FROM idempotency_keys WHERE user_id = $1 AND idempotency_key = $2`,
      [userId, key],
    );
    // Released between the two statements (the first failed without saving): claim it now.
    if (!row) {
      if (Date.now() > deadline) throw stillRunning();
      continue;
    }
    if (row.method !== fp.method || row.route_path !== fp.path || row.body_hash !== fp.hash) throw keyReused();
    if (row.state === 'DONE') return { kind: 'replay', row };
    if (row.state === 'UNCERTAIN') throw uncertain();

    const first = running.get(`${userId}:${key}`);
    if (!first && new Date(row.created_at).getTime() < getProcessStartedAt()) {
      // The claim is from an earlier process that terminated while IN_PROGRESS.
      // If a transaction had committed before crash, state was atomically marked UNCERTAIN
      // inside withTransaction. An IN_PROGRESS state proves no business transaction committed,
      // so this request is safe to reclaim and re-execute.
      // We reclaim atomically so concurrent retries do not execute duplicates.
      const reclaimed = await queryOne<{ id: string }>(
        `UPDATE idempotency_keys
            SET created_at = now()
          WHERE id = $1 AND state = 'IN_PROGRESS' AND created_at < $2
         RETURNING id`,
        [row.id, new Date(getProcessStartedAt())],
      );
      if (reclaimed) {
        return { kind: 'claimed', id: String(reclaimed.id) };
      }
      // Another concurrent retry won the reclaim race; loop to wait for it.
      continue;
    }
    const left = deadline - Date.now();
    if (left <= 0) throw stillRunning();
    await waitFor(first, first ? left : Math.min(idempotencyTiming.pollMs, left));
  }
}

/** Sends the kept answer exactly as it was first sent. */
function replay(res: Response, row: KeyRow): void {
  res.setHeader(REPLAY_HEADER, 'true');
  res.status(row.status_code ?? 200).json(row.response_json);
}

/**
 * Runs the rest of the route once, under the claim, and keeps what it answers: a 2xx
 * JSON answer for replay; an answer after a commit as UNCERTAIN; nothing otherwise.
 * The answer is recorded BEFORE it is sent, so no client can see a success that a
 * repeat would not find.
 */
function runClaimed(res: Response, next: NextFunction, slot: string, claimId: string): void {
  let done!: () => void;
  running.set(slot, new Promise<void>((resolve) => { done = resolve; }));

  runInRequestScope((scope: RequestScope) => {
    const record = async (status: number, body: unknown, isJson: boolean): Promise<void> => {
      try {
        if (isJson && status >= 200 && status < 300) {
          await query(
            `UPDATE idempotency_keys
                SET state = 'DONE', status_code = $2, response_json = $3::jsonb, completed_at = now()
              WHERE id = $1`,
            [claimId, status, JSON.stringify(body ?? null)],
          );
        } else if (scope.committed) {
          await query(
            `UPDATE idempotency_keys
                SET state = 'UNCERTAIN', status_code = $2, response_json = $3::jsonb, completed_at = now()
              WHERE id = $1`,
            [claimId, status, isJson ? JSON.stringify(body ?? null) : null],
          );
        } else {
          await query('DELETE FROM idempotency_keys WHERE id = $1', [claimId]);
        }
      } catch (err) {
        // The answer still goes out; a repeat then finds the claim unfinished and is refused.
        logger.error('Could not record the outcome of an idempotent request', {
          claimId, status, error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        running.delete(slot);
        done();
      }
    };

    const json = res.json.bind(res);
    const send = res.send.bind(res);
    // Sent after the record is written. What a send throws (it threw synchronously into
    // the route before) goes to the error handler, so the client still gets an answer.
    const sendLater = (recorded: Promise<void>, out: () => unknown) => {
      void recorded.then(() => {
        try { out(); } catch (err) { next(err); }
      });
    };
    let answered = false;
    res.json = ((body?: unknown) => {
      if (answered) return json(body);
      answered = true;
      sendLater(record(res.statusCode, body, true), () => json(body));
      return res;
    }) as Response['json'];
    res.send = ((body?: unknown) => {
      // express hands an object (or a number or boolean) to res.json, which is wrapped above.
      const isJsonValue = (body !== null && typeof body === 'object' && !Buffer.isBuffer(body))
        || typeof body === 'number' || typeof body === 'boolean';
      if (answered || isJsonValue) return send(body);
      answered = true;
      sendLater(record(res.statusCode, undefined, false), () => send(body));
      return res;
    }) as Response['send'];

    next();
  }, claimId);
}

/**
 * The opt-in: one run per Idempotency-Key and user. See the file header for where it
 * goes in a route and what each repeat gets.
 */
export function idempotent(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.get(IDEMPOTENCY_HEADER);
    if (key === undefined) {
      next();
      return;
    }
    if (!KEY_PATTERN.test(key)) {
      next(ValidationError(
        'The Idempotency-Key header must be a UUID (8 to 128 letters, digits, "-" or "_").',
        [{ field: IDEMPOTENCY_HEADER, message: 'Send a UUID made once per form submission.' }],
      ));
      return;
    }
    const userId = req.user?.id;
    // Every route that opts in sits behind requireAuth; without a user there is no key space.
    if (userId === undefined) {
      next();
      return;
    }
    const fp: Fingerprint = { method: req.method, path: req.originalUrl.split('?')[0]!, hash: bodyHash(req.body) };
    claim(userId, key, fp)
      .then((outcome) => {
        if (outcome.kind === 'replay') replay(res, outcome.row);
        else runClaimed(res, next, `${userId}:${key}`, outcome.id);
      })
      .catch(next);
  };
}

/** Deletes the answers older than the retention. Run by the maintenance check (backup-scheduler.ts). */
export async function purgeExpiredIdempotencyKeys(): Promise<number> {
  const rows = await query<{ id: string }>(
    `DELETE FROM idempotency_keys WHERE created_at < now() - ($1::int * interval '1 hour') RETURNING id`,
    [IDEMPOTENCY_RETENTION_HOURS],
  );
  return rows.length;
}
