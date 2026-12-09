/**
 * Optimistic concurrency for document edit forms (owner P0, 2026-12-01; lines F5/F6).
 *
 * An edit form loads a record, the user changes it, and the save sends every line back. Without a
 * version check the last save won: a form opened from an older copy silently reverted another
 * user's quantity change made in between. The form now sends the `updated_at` it was filled from
 * (expectedUpdatedAt); the PUT compares it with the record under its row lock and refuses with 409
 * when someone else saved in between. A client that sends none keeps the old behaviour.
 */
import { z } from 'zod';
import { ConflictError, ValidationError } from '../core/errors.js';

export const expectedUpdatedAtSchema = z.string().trim().max(64).nullable().optional();

/** Milliseconds since the epoch of a driver timestamp (a Date, or its text). */
const epochMs = (v: unknown): number => (v instanceof Date ? v.getTime() : Date.parse(String(v)));

/**
 * Refuses the save when the record changed after the form loaded it. Compared at millisecond
 * precision, the precision the GET sends it in (the driver's Date).
 */
export function assertUnchangedSince(current: unknown, expected: string | null | undefined, what: string): void {
  if (expected == null || expected === '') return;
  const wanted = Date.parse(expected);
  if (Number.isNaN(wanted)) {
    throw ValidationError('The record version sent with this save is not a valid timestamp.', [
      { field: 'expectedUpdatedAt', message: 'Not a valid timestamp.' },
    ]);
  }
  if (epochMs(current) !== wanted) {
    throw ConflictError(
      `${what} was changed by someone else after you opened it. Nothing was saved: reload it to see the changes, then make your edit again.`,
      { rule: 'STALE_EDIT', currentUpdatedAt: current instanceof Date ? current.toISOString() : String(current) },
    );
  }
}
