import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  SubmissionKey, SubmitGuard, newSubmissionKey, payloadSignature, pressSubmit, afterSubmission, isKeyReused,
  isOutcomeUnknown, type KeyStorage,
} from './submission';
import { ApiError } from './api';

afterEach(() => { vi.unstubAllGlobals(); });

/** The server's own rule for a key (backend core/idempotency.ts KEY_PATTERN). */
const SERVER_KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

/** A sessionStorage stand-in that two "page loads" can share. */
function memoryStorage(): KeyStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => { data.set(k, v); },
    removeItem: (k) => { data.delete(k); },
  };
}

let n = 0;
const counter = () => `key-${String(++n).padStart(4, '0')}`;

describe('newSubmissionKey', () => {
  it('is a UUID the server accepts', () => {
    const key = newSubmissionKey();
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(key).toMatch(SERVER_KEY);
  });

  // The shop floor opens http://172.16.18.22:8080, which is not a secure context: no randomUUID there.
  it('is made from getRandomValues where crypto.randomUUID is missing', () => {
    const getRandomValues = vi.fn((a: Uint8Array) => { a.fill(0xab); return a; });
    vi.stubGlobal('crypto', { getRandomValues });
    const key = newSubmissionKey();
    expect(getRandomValues).toHaveBeenCalledOnce();
    expect(key).toBe('abababab-abab-4bab-abab-abababababab');
    expect(key).toMatch(SERVER_KEY);
  });

  it('differs every time', () => {
    expect(new Set(Array.from({ length: 50 }, newSubmissionKey)).size).toBe(50);
  });
});

describe('payloadSignature', () => {
  it('is the same for the same details in any field order, and different for any change', () => {
    const a = { recipientUserId: 7, lines: [{ itemId: 1, issueQty: 2 }], purpose: 'x' };
    const b = { purpose: 'x', lines: [{ issueQty: 2, itemId: 1 }], recipientUserId: 7 };
    expect(payloadSignature(a)).toBe(payloadSignature(b));
    expect(payloadSignature(a)).not.toBe(payloadSignature({ ...a, purpose: 'y' }));
    expect(payloadSignature(a)).not.toBe(payloadSignature({ ...a, lines: [{ itemId: 1, issueQty: 3 }] }));
    // Line order is part of the details.
    expect(payloadSignature({ l: [1, 2] })).not.toBe(payloadSignature({ l: [2, 1] }));
  });
});

describe('SubmissionKey: one key per submission, the same on every retry of it', () => {
  it('keeps the key while the details stay the same: a retry after a time-out or a lost answer', () => {
    const keys = new SubmissionKey({ makeKey: counter });
    const payload = { itemId: 1, quantity: 5 };
    const first = keys.keyFor(payload);
    expect(keys.keyFor({ quantity: 5, itemId: 1 })).toBe(first);
    expect(keys.keyFor(payload)).toBe(first);
  });

  it('gives a new key once the user edits the details', () => {
    const keys = new SubmissionKey({ makeKey: counter });
    const first = keys.keyFor({ itemId: 1, quantity: 5 });
    const edited = keys.keyFor({ itemId: 1, quantity: 6 });
    expect(edited).not.toBe(first);
    // Going back to the first details is a new submission too: the first key's answer may name a save.
    expect(keys.keyFor({ itemId: 1, quantity: 5 })).not.toBe(first);
  });

  it('gives a new key after a save, even for identical details (a second, identical document is a new press)', () => {
    const keys = new SubmissionKey({ makeKey: counter });
    const payload = { itemId: 1, quantity: 5 };
    const first = keys.keyFor(payload);
    keys.succeeded();
    expect(keys.keyFor(payload)).not.toBe(first);
  });

  it('renew() starts a new submission by hand', () => {
    const keys = new SubmissionKey({ makeKey: counter });
    const first = keys.keyFor({ a: 1 });
    keys.renew();
    expect(keys.keyFor({ a: 1 })).not.toBe(first);
  });

  it('with a form id, the same details entered again after a reload still carry the first key', () => {
    const storage = memoryStorage();
    const before = new SubmissionKey({ storageKey: 'zolex.submission.direct-issue', storage, makeKey: counter });
    const payload = { recipientUserId: 3, lines: [{ itemId: 9, issueQty: 1 }] };
    const first = before.keyFor(payload);
    expect(storage.data.get('zolex.submission.direct-issue')).not.toContain('issueQty'); // only a hash of the details

    const afterReload = new SubmissionKey({ storageKey: 'zolex.submission.direct-issue', storage, makeKey: counter });
    expect(afterReload.keyFor(payload)).toBe(first);
    afterReload.succeeded();
    expect(storage.data.has('zolex.submission.direct-issue')).toBe(false);
    const nextPage = new SubmissionKey({ storageKey: 'zolex.submission.direct-issue', storage, makeKey: counter });
    expect(nextPage.keyFor(payload)).not.toBe(first);
  });

  it('forms do not share keys', () => {
    const storage = memoryStorage();
    const a = new SubmissionKey({ storageKey: 'zolex.submission.a', storage, makeKey: counter });
    const b = new SubmissionKey({ storageKey: 'zolex.submission.b', storage, makeKey: counter });
    expect(a.keyFor({ x: 1 })).not.toBe(b.keyFor({ x: 1 }));
  });

  it('does not reuse a key older than the 24 hours the server keeps its answer', () => {
    const storage = memoryStorage();
    let now = 1_000_000;
    const clock = () => now;
    const first = new SubmissionKey({ storageKey: 'f', storage, makeKey: counter, now: clock }).keyFor({ x: 1 });
    now += 25 * 60 * 60 * 1000;
    expect(new SubmissionKey({ storageKey: 'f', storage, makeKey: counter, now: clock }).keyFor({ x: 1 })).not.toBe(first);
  });

  it('works without storage, and when the storage throws', () => {
    const throwing: KeyStorage = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
      removeItem: () => { throw new Error('blocked'); },
    };
    const keys = new SubmissionKey({ storageKey: 'f', storage: throwing, makeKey: counter });
    const first = keys.keyFor({ x: 1 });
    expect(keys.keyFor({ x: 1 })).toBe(first);
    keys.succeeded();
    expect(keys.keyFor({ x: 1 })).not.toBe(first);
    const noStorage = new SubmissionKey({ storageKey: 'f', storage: null, makeKey: counter });
    expect(noStorage.keyFor({ x: 1 })).toMatch(/^key-/);
  });

  it('ignores a stored entry it cannot read', () => {
    const storage = memoryStorage();
    storage.setItem('f', '{not json');
    expect(new SubmissionKey({ storageKey: 'f', storage, makeKey: counter }).keyFor({ x: 1 })).toMatch(/^key-/);
    storage.setItem('f', JSON.stringify({ key: 5 }));
    expect(new SubmissionKey({ storageKey: 'f', storage, makeKey: counter }).keyFor({ x: 1 })).toMatch(/^key-/);
  });
});

describe('SubmitGuard: the second click of a double click sends nothing', () => {
  it('refuses a start while one is out, and frees after finish', () => {
    const guard = new SubmitGuard();
    expect(guard.start()).toBe(true);
    expect(guard.busy).toBe(true);
    expect(guard.start()).toBe(false);
    guard.finish();
    expect(guard.busy).toBe(false);
    expect(guard.start()).toBe(true);
  });
});

describe('pressSubmit and afterSubmission: what useSubmitOnce does on each press and answer', () => {
  const payload = { recipientUserId: 3, lines: [{ itemId: 9, issueQty: 1 }] };

  it('a double click sends once', () => {
    const guard = new SubmitGuard();
    const keys = new SubmissionKey({ makeKey: counter });
    const sent: { key: string }[] = [];
    expect(pressSubmit(guard, keys, payload, (v) => sent.push(v))).toBe(true);
    expect(pressSubmit(guard, keys, payload, (v) => sent.push(v))).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it('a press after a failure (a time-out, a lost answer) sends the same key again', () => {
    const guard = new SubmitGuard();
    const keys = new SubmissionKey({ makeKey: counter });
    const sent: string[] = [];
    pressSubmit(guard, keys, payload, (v) => sent.push(v.key));
    afterSubmission(guard, keys, { ok: false, error: new ApiError(0, 'TIMEOUT', 'too long') });
    pressSubmit(guard, keys, payload, (v) => sent.push(v.key));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
  });

  it('a 409 "may already be saved" keeps the key, so pressing again cannot save twice', () => {
    const guard = new SubmitGuard();
    const keys = new SubmissionKey({ makeKey: counter });
    const sent: string[] = [];
    pressSubmit(guard, keys, payload, (v) => sent.push(v.key));
    afterSubmission(guard, keys, { ok: false, error: new ApiError(409, 'CONFLICT', 'may already be saved', [], { idempotency: 'UNCERTAIN' }) });
    pressSubmit(guard, keys, payload, (v) => sent.push(v.key));
    expect(sent[1]).toBe(sent[0]);
  });

  it('a press after a save is a new submission', () => {
    const guard = new SubmitGuard();
    const keys = new SubmissionKey({ makeKey: counter });
    const sent: string[] = [];
    pressSubmit(guard, keys, payload, (v) => sent.push(v.key));
    afterSubmission(guard, keys, { ok: true });
    pressSubmit(guard, keys, payload, (v) => sent.push(v.key));
    expect(sent[1]).not.toBe(sent[0]);
  });

  // The stock count carries the book stock it was entered against; reading it again after a
  // save that may have happened made the next press a new payload, a new key and a second count.
  it('tells an answer that may have saved from a definite refusal', () => {
    expect(isOutcomeUnknown(new ApiError(0, 'TIMEOUT', 'too long'))).toBe(true);
    expect(isOutcomeUnknown(new ApiError(0, 'NETWORK_ERROR', 'no connection'))).toBe(true);
    expect(isOutcomeUnknown(new ApiError(500, 'SERVER_ERROR', 'boom'))).toBe(true);
    expect(isOutcomeUnknown(new ApiError(409, 'CONFLICT', 'still saving', [], { idempotency: 'IN_PROGRESS' }))).toBe(true);
    expect(isOutcomeUnknown(new ApiError(409, 'CONFLICT', 'may be saved', [], { idempotency: 'UNCERTAIN' }))).toBe(true);
    expect(isOutcomeUnknown(new TypeError('Failed to fetch'))).toBe(true);
    expect(isOutcomeUnknown(new ApiError(409, 'CONFLICT', 'book stock moved', [], { bookStock: '26.0000' }))).toBe(false);
    expect(isOutcomeUnknown(new ApiError(422, 'BUSINESS_RULE_VIOLATION', 'not enough stock'))).toBe(false);
  });

  it('a KEY_REUSED refusal starts a new submission', () => {
    const reused = new ApiError(422, 'VALIDATION_ERROR', 'different details', [], { idempotency: 'KEY_REUSED' });
    expect(isKeyReused(reused)).toBe(true);
    expect(isKeyReused(new ApiError(422, 'VALIDATION_ERROR', 'x'))).toBe(false);
    const guard = new SubmitGuard();
    const keys = new SubmissionKey({ makeKey: counter });
    const sent: string[] = [];
    pressSubmit(guard, keys, payload, (v) => sent.push(v.key));
    afterSubmission(guard, keys, { ok: false, error: reused });
    pressSubmit(guard, keys, payload, (v) => sent.push(v.key));
    expect(sent[1]).not.toBe(sent[0]);
  });
});

describe('regression tests: form-reset submission key renewal and request identity preservation', () => {
  const payloadA = { recipientUserId: 10, lines: [{ itemId: 101, issueQty: 5 }], purpose: 'Initial Issue' };
  const payloadB = { recipientUserId: 10, lines: [{ itemId: 101, issueQty: 6 }], purpose: 'Modified Issue' };

  it('identical consecutive new entries after successful response: receives a new submission key', () => {
    const storage = memoryStorage();
    const guard = new SubmitGuard();
    const keys = new SubmissionKey({ storageKey: 'zolex.submission.direct-issue', storage, makeKey: counter });

    const sent: string[] = [];
    // 1st entry: submitted and succeeds
    pressSubmit(guard, keys, payloadA, (v) => sent.push(v.key));
    afterSubmission(guard, keys, { ok: true });

    // 2nd entry: identical fields submitted consecutively for a new record
    pressSubmit(guard, keys, payloadA, (v) => sent.push(v.key));
    afterSubmission(guard, keys, { ok: true });

    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatch(/^key-/);
    expect(sent[1]).toMatch(/^key-/);
    expect(sent[1]).not.toBe(sent[0]);
  });

  it('retrying the same logical request after a lost response preserves key, avoiding duplicate business record', () => {
    const storage = memoryStorage();
    const guard = new SubmitGuard();
    const keys = new SubmissionKey({ storageKey: 'zolex.submission.direct-issue', storage, makeKey: counter });

    const sent: string[] = [];
    // 1st attempt: response lost (network error / timeout / 500)
    pressSubmit(guard, keys, payloadA, (v) => sent.push(v.key));
    afterSubmission(guard, keys, { ok: false, error: new ApiError(0, 'NETWORK_ERROR', 'Network connection lost') });

    // Client retries with the same logical payload
    pressSubmit(guard, keys, payloadA, (v) => sent.push(v.key));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]); // Must preserve key!
  });

  it('closing and reopening a modal without form reset preserves key across reload/modal reopen for retry', () => {
    const storage = memoryStorage();
    let guard = new SubmitGuard();
    let keys = new SubmissionKey({ storageKey: 'zolex.submission.direct-issue', storage, makeKey: counter });

    const sent: string[] = [];
    pressSubmit(guard, keys, payloadA, (v) => sent.push(v.key));
    // Lost response
    afterSubmission(guard, keys, { ok: false, error: new ApiError(0, 'TIMEOUT', 'Request timeout') });

    // Modal is closed and reopened without reset (or page reloaded):
    guard = new SubmitGuard();
    keys = new SubmissionKey({ storageKey: 'zolex.submission.direct-issue', storage, makeKey: counter });

    // User submits same pending payload again
    pressSubmit(guard, keys, payloadA, (v) => sent.push(v.key));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]); // Must be preserved across modal reopen / reload!
  });

  it('resetting a form to create a genuinely new record renews the submission key even for identical details', () => {
    const storage = memoryStorage();
    const guard = new SubmitGuard();
    const keys = new SubmissionKey({ storageKey: 'zolex.submission.direct-issue', storage, makeKey: counter });

    const sent: string[] = [];
    pressSubmit(guard, keys, payloadA, (v) => sent.push(v.key));
    // Failed or abandoned submission
    afterSubmission(guard, keys, { ok: false, error: new ApiError(409, 'CONFLICT', 'Still running', [], { idempotency: 'IN_PROGRESS' }) });

    // User explicitly clicks Reset Form / New Form:
    keys.renew();

    // User now enters identical details for a genuinely new record:
    pressSubmit(guard, keys, payloadA, (v) => sent.push(v.key));
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toBe(sent[0]); // Must be renewed!
  });

  it('a changed form payload is never sent with the old key', () => {
    const storage = memoryStorage();
    const guard = new SubmitGuard();
    const keys = new SubmissionKey({ storageKey: 'zolex.submission.direct-issue', storage, makeKey: counter });

    const sent: string[] = [];
    pressSubmit(guard, keys, payloadA, (v) => sent.push(v.key));
    afterSubmission(guard, keys, { ok: false, error: new ApiError(500, 'SERVER_ERROR', 'Internal error') });

    // User edits the payload:
    pressSubmit(guard, keys, payloadB, (v) => sent.push(v.key));
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toBe(sent[0]); // New payload gets fresh key!
  });

  it('retrying after validation error (422) with modified payload uses new key; with same payload runs safely', () => {
    const storage = memoryStorage();
    const guard = new SubmitGuard();
    const keys = new SubmissionKey({ storageKey: 'zolex.submission.direct-issue', storage, makeKey: counter });

    const validationErr = new ApiError(422, 'VALIDATION_ERROR', 'Validation failed: issueQty must be positive');
    expect(isOutcomeUnknown(validationErr)).toBe(false);

    const sent: string[] = [];
    pressSubmit(guard, keys, payloadA, (v) => sent.push(v.key));
    afterSubmission(guard, keys, { ok: false, error: validationErr });

    // User corrects the error (payload changes to payloadB)
    pressSubmit(guard, keys, payloadB, (v) => sent.push(v.key));
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toBe(sent[0]);
  });
});
