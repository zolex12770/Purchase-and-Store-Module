/**
 * Unit tests — where the business-sheet import may end one of its short transactions
 * (P0 freeze, 29-Nov: a tab used to be one transaction, and PGlite runs one at a time, so
 * every request waited behind a whole tab). batchBoundaries decides the batch ends: never
 * inside a document new to the ERP, however far apart its rows are in the sheet; anywhere
 * on a master tab or between rows of documents the ERP already holds.
 *
 * googleapis is replaced by a fake; nothing in this file can reach the network.
 */
import { describe, it, expect, vi } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE = '';

vi.mock('googleapis', () => ({ google: { auth: { GoogleAuth: class {} }, sheets: () => ({}) } }));
vi.mock('google-auth-library', () => ({ GoogleAuth: class {} }));

const { batchBoundaries } = await import('../modules/google-sync/engine.js');

/** '|' where a batch may end (before row p), '.' where it may not. */
const marks = (keys: Array<string | null>) => batchBoundaries(keys).map((x) => (x ? '|' : '.')).join('');

describe('batchBoundaries', () => {
  it('lets a master tab end a batch after any row', () => {
    expect(marks([null, null, null])).toBe('||||');
    expect(marks([])).toBe('|');
  });

  it('never ends a batch inside a new document, even across rows far apart', () => {
    // A at rows 0 and 3: no end before rows 1, 2 or 3.
    expect(marks(['A', 'A', 'B', 'A', 'C'])).toBe('|...||');
    // A free row between two rows of A does not open a gap either.
    expect(marks(['A', null, 'A', 'B'])).toBe('|..||');
  });

  it("keeps a continuation row ('') with the row above it, whatever that row belongs to", () => {
    expect(marks(['A', '', 'B', '', '', null, 'C'])).toBe('|.|..|||');
    // After a free row (an existing document), a continuation row is free too.
    expect(marks([null, '', 'A', ''])).toBe('|||.|');
  });
});
