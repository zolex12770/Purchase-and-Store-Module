/**
 * One form submission is saved once — however often it is sent.
 *
 * Two holes let a form save the same thing twice:
 *   · a double click: `loading` disables the button only after the next render, so the
 *     second click of a quick double click sent a second request (E2E S4-12);
 *   · a retry: the client gives up after 90 s while the server may still commit, and
 *     the user presses again, or reloads the page and enters the same details again.
 * The guard closes the first; the idempotency key the second. The server runs a
 * request once per key and answers a repeat with the first answer (backend
 * core/idempotency.ts, migration 035).
 *
 * ── Use it like this (one hook per create or post) ───────────────────────────
 *
 *   const createIssue = useSubmitOnce({
 *     formId: 'direct-issue',                      // the key survives a reload of the page
 *     send: (payload: IssuePayload, key) =>
 *       api.post<IssueResult>('/inventory/direct-issues', payload, { idempotencyKey: key }),
 *     onSuccess: (res) => { toast.success(res.message); closeAndReset(); },
 *     onError: (err) => toast.fromError(err, 'The issue was not saved'),
 *   });
 *
 *   <Button loading={createIssue.isPending} onClick={() => createIssue.submit(buildPayload())}>Issue</Button>
 *
 *   · `submit` returns false and sends nothing while an earlier press is still out:
 *     that is the double click. Validate first, then call it.
 *   · The key belongs to the payload: pressing again with the same details (after a
 *     time-out, a lost answer, a reload) sends the same key, and the server answers with
 *     the first result instead of saving again. Changing anything the payload carries is
 *     a new submission with a new key. So build the payload ONLY from what the user
 *     entered: a timestamp or random value made at send time makes every press new.
 *   · After a success the next submission is new, even with identical details (a
 *     second, identical issue is allowed; it is a new press after a confirmed save).
 *   · `renew()` starts a new submission by hand, for a change the payload does not
 *     show (rarely needed).
 *   · A payload that carries a figure read from the server (a stale check: the stock
 *     count's expectedSystemQty, the requisition issue's expectedIssuedQty) must not
 *     have that figure read again after a failure that may have saved — see
 *     isOutcomeUnknown: the first save moved it, and the retry would be a new payload,
 *     a new key, and a second document.
 *   · The server's refusals arrive as ordinary errors with plain messages:
 *     409 "still being saved" or "may already be saved" (details.idempotency
 *     IN_PROGRESS / UNCERTAIN; the key is kept, so pressing again cannot save twice),
 *     422 KEY_REUSED (cannot happen through this hook; the key is renewed if it does).
 *
 * For a flow `useSubmitOnce` does not fit (several buttons posting one form), compose
 * the parts: `useSubmitGuard()` for the double click and `useSubmissionKey(formId)` for
 * the key (keyFor(payload) when sending, succeeded() after a save), as pressSubmit and
 * afterSubmission below do.
 */
import { useCallback, useRef } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ApiError } from './api';

/* ── Keys ─────────────────────────────────────────────────────────────────── */

/**
 * A random UUID (version 4). crypto.randomUUID exists only in a secure context, and
 * the LAN address the shop floor uses (http://172.16.18.22:8080) is not one; the
 * random bytes come from getRandomValues, which every browser has there.
 */
export function newSubmissionKey(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') {
    try { return c.randomUUID(); } catch { /* not a secure context */ }
  }
  const bytes = new Uint8Array(16);
  if (typeof c?.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(obj).sort().map((k) => [k, sortKeys(obj[k])]));
  }
  return value;
}

/**
 * Names a payload: the same details give the same signature, whatever order their
 * fields were written in. A 53-bit hash, so the details themselves are never stored.
 */
export function payloadSignature(payload: unknown): string {
  const text = JSON.stringify(sortKeys(payload ?? null)) ?? 'null';
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

/** The part of sessionStorage a key needs. */
export type KeyStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** How long a key is worth keeping: the server keeps its answer 24 hours. */
const KEY_LIFETIME_MS = 24 * 60 * 60 * 1000;

interface StoredKey { key: string; signature: string; at: number }

/**
 * The key of one form's current submission. The same payload keeps its key until
 * the server has saved it; another payload, a success or renew() starts a new one.
 * With a storage key it is kept in sessionStorage, so the same details entered again
 * after a reload of the page still carry the first key (the owner's "browser refresh").
 */
export class SubmissionKey {
  private current: StoredKey | null = null;
  private readonly storage: KeyStorage | null;
  private readonly storageKey: string | null;
  private readonly makeKey: () => string;
  private readonly now: () => number;

  constructor(options: { storageKey?: string; storage?: KeyStorage | null; makeKey?: () => string; now?: () => number } = {}) {
    this.storage = options.storageKey ? options.storage ?? null : null;
    this.storageKey = options.storageKey ?? null;
    this.makeKey = options.makeKey ?? newSubmissionKey;
    this.now = options.now ?? Date.now;
    this.current = this.load();
  }

  /** The Idempotency-Key for these details: unchanged while they are, new once they change. */
  keyFor(payload: unknown): string {
    const signature = payloadSignature(payload);
    if (!this.current || this.current.signature !== signature || this.now() - this.current.at > KEY_LIFETIME_MS) {
      this.current = { key: this.makeKey(), signature, at: this.now() };
      this.save();
    }
    return this.current.key;
  }

  /** The server saved it: the next submission is a new one, even with the same details. */
  succeeded(): void {
    this.renew();
  }

  /** Starts a new submission: the next keyFor gives a new key. */
  renew(): void {
    this.current = null;
    this.save();
  }

  private load(): StoredKey | null {
    if (!this.storage || !this.storageKey) return null;
    try {
      const raw = this.storage.getItem(this.storageKey);
      if (!raw) return null;
      const stored = JSON.parse(raw) as Partial<StoredKey>;
      if (typeof stored.key !== 'string' || typeof stored.signature !== 'string' || typeof stored.at !== 'number') return null;
      return this.now() - stored.at > KEY_LIFETIME_MS ? null : (stored as StoredKey);
    } catch {
      return null;
    }
  }

  private save(): void {
    if (!this.storage || !this.storageKey) return;
    try {
      if (this.current) this.storage.setItem(this.storageKey, JSON.stringify(this.current));
      else this.storage.removeItem(this.storageKey);
    } catch {
      // Storage blocked or full: the key still works for this page, just not across a reload.
    }
  }
}

/* ── The double-click guard ─────────────────────────────────────────────────── */

/**
 * Set synchronously when a press sends, so the second click of a double click finds
 * it set before React has re-rendered the button as disabled.
 */
export class SubmitGuard {
  private inFlight = false;

  /** True, and now busy, when nothing is out; false when an earlier press still is. */
  start(): boolean {
    if (this.inFlight) return false;
    this.inFlight = true;
    return true;
  }

  /** The request ended, however it ended: the button may be pressed again. */
  finish(): void {
    this.inFlight = false;
  }

  get busy(): boolean {
    return this.inFlight;
  }
}

/* ── One press, one answer ─────────────────────────────────────────────────── */

/** True for the server's "this key was used with other details" refusal. */
export function isKeyReused(error: unknown): boolean {
  return error instanceof ApiError && error.details?.idempotency === 'KEY_REUSED';
}

/**
 * True when a failed submission may still have been saved: no answer came back (a
 * time-out, a lost connection), the server failed (5xx), or it is still saving or
 * cannot tell (409 IN_PROGRESS / UNCERTAIN). Keep the form exactly as it was sent
 * then: a figure in the payload that was read from the server (a stale check such as
 * expectedSystemQty or expectedIssuedQty) must NOT be read again, or the press after
 * it is a different payload, a new key, and a second save. Re-read only after a
 * definite refusal (any other 4xx), which saved nothing.
 */
export function isOutcomeUnknown(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  if (error.status === 0 || error.status >= 500) return true;
  return error.details?.idempotency === 'IN_PROGRESS' || error.details?.idempotency === 'UNCERTAIN';
}

/**
 * One press of the button. Sends nothing (false) while an earlier press is still out;
 * otherwise sends the payload with its key and returns true.
 */
export function pressSubmit<P>(
  guard: SubmitGuard, keys: SubmissionKey, payload: P, send: (vars: { payload: P; key: string }) => void,
): boolean {
  if (!guard.start()) return false;
  send({ payload, key: keys.keyFor(payload) });
  return true;
}

/** What follows an answer: a save starts a new submission; any answer frees the button. */
export function afterSubmission(guard: SubmitGuard, keys: SubmissionKey, outcome: { ok: true } | { ok: false; error: unknown }): void {
  if (outcome.ok) keys.succeeded();
  // Cannot happen through useSubmitOnce (the key follows the payload); if it does, the
  // next press is a new submission rather than the same refusal again.
  else if (isKeyReused(outcome.error)) keys.renew();
  guard.finish();
}

/* ── Hooks ──────────────────────────────────────────────────────────────────── */

function sessionStore(): KeyStorage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null; // blocked site data
  }
}

/** A double-click guard that lives as long as the component. */
export function useSubmitGuard(): SubmitGuard {
  const ref = useRef<SubmitGuard | null>(null);
  if (ref.current === null) ref.current = new SubmitGuard();
  return ref.current;
}

/** The submission key of one form; with a formId it survives a reload of the page. */
export function useSubmissionKey(formId?: string): SubmissionKey {
  const lastFormIdRef = useRef<string | undefined>(formId);
  const ref = useRef<SubmissionKey | null>(null);
  if (ref.current === null || lastFormIdRef.current !== formId) {
    lastFormIdRef.current = formId;
    ref.current = new SubmissionKey(formId ? { storageKey: `zolex.submission.${formId}`, storage: sessionStore() } : {});
  }
  return ref.current;
}

export interface SubmitOnceOptions<P, R> {
  /** Sends one submission: pass the key on, e.g. api.post(path, payload, { idempotencyKey: key }). */
  send: (payload: P, idempotencyKey: string) => Promise<R>;
  /**
   * Names the form (e.g. 'direct-issue', 'grn-create'), so the same details entered
   * again after a reload still carry the first key. One id per form, not per record:
   * the key itself follows the details.
   */
  formId?: string;
  onSuccess?: (result: R, payload: P) => void;
  onError?: (error: unknown, payload: P) => void;
  onSettled?: () => void;
}

/**
 * A create or post that is saved once: the double-click guard and the idempotency key
 * around one react-query mutation. See the file header.
 */
export function useSubmitOnce<P, R = unknown>(options: SubmitOnceOptions<P, R>) {
  const guard = useSubmitGuard();
  const keys = useSubmissionKey(options.formId);
  // The latest callbacks, so a submission answers into the current render's state.
  const latest = useRef(options);
  latest.current = options;

  const mutation = useMutation({
    mutationFn: ({ payload, key }: { payload: P; key: string }) => latest.current.send(payload, key),
    onSuccess: (result, { payload }) => {
      afterSubmission(guard, keys, { ok: true });
      latest.current.onSuccess?.(result, payload);
    },
    onError: (error, { payload }) => {
      afterSubmission(guard, keys, { ok: false, error });
      latest.current.onError?.(error, payload);
    },
    onSettled: () => latest.current.onSettled?.(),
  });
  const { mutate } = mutation;

  const submit = useCallback((payload: P) => pressSubmit(guard, keys, payload, mutate), [guard, keys, mutate]);
  const renew = useCallback(() => keys.renew(), [keys]);

  const reset = useCallback(() => {
    keys.renew();
    mutation.reset();
  }, [keys, mutation]);

  return {
    /** Sends the payload once; false (nothing sent) while an earlier press is still out. */
    submit,
    /** True from the press until the answer: show the button as loading. */
    isPending: mutation.isPending,
    /** Starts a new submission for a change the payload does not show. */
    renew,
    error: mutation.error,
    data: mutation.data,
    reset,
  };
}
