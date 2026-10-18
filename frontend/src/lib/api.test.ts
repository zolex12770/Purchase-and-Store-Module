import { describe, it, expect, vi, afterEach } from 'vitest';
import { ApiError, api } from './api';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** The fields a screen shows, as a plain object (a mismatch then diffs plainly). */
const shown = (err: unknown) => {
  const e = err as ApiError;
  return { isApiError: err instanceof ApiError, status: e?.status, code: e?.code };
};

/** A fetch that answers nothing until its signal aborts, then rejects with `reject(signal)`. */
const neverAnswers = (reject: (signal: AbortSignal) => unknown) =>
  vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, fail) => {
    init.signal!.addEventListener('abort', () => fail(reject(init.signal!)));
  }));

// C12 follow-up (review of 2026-10-18): which failure a request ended with is read from its
// time limit and its caller's signal, never from the error's type. An AbortError was taken
// for the caller's own abort, so a timeout the browser reported that way went unreported.
describe('a request that gets no answer', () => {
  it('is TIMEOUT when the limit fired, though the browser rejects with a plain AbortError', async () => {
    vi.useFakeTimers();
    // A browser without abort reasons does not reject with the limit's TimeoutError.
    vi.stubGlobal('fetch', neverAnswers(() => new DOMException('The user aborted a request.', 'AbortError')));
    const list = api.getWithMeta('/purchase-orders?page=1').catch((e: unknown) => e);
    const kpis = api.get('/analytics/kpis').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(90_000);
    // TIMEOUT is what main.tsx never re-sends (C01): an AbortError was retried like any error.
    expect(shown(await list)).toEqual({ isApiError: true, status: 0, code: 'TIMEOUT' });
    expect(shown(await kpis)).toEqual({ isApiError: true, status: 0, code: 'TIMEOUT' });
  });

  it("passes the caller's own abort on as it was (a query React Query cancelled)", async () => {
    vi.stubGlobal('fetch', neverAnswers((signal) => signal.reason));
    const ctl = new AbortController();
    const pending = api.get('/purchase-orders', ctl.signal).catch((e: unknown) => e);
    ctl.abort();
    const err = await pending;
    expect(err).toBeInstanceOf(DOMException);
    expect((err as DOMException).name).toBe('AbortError');
  });

  it('is NETWORK_ERROR when aborted by nobody who asked', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new DOMException('The user aborted a request.', 'AbortError'); }));
    expect(shown(await api.post('/requisitions', {}).catch((e: unknown) => e))).toEqual({ isApiError: true, status: 0, code: 'NETWORK_ERROR' });
  });
});

// W0 (2026-10-18): a create or post carries its submission's Idempotency-Key, so the server
// runs it once however often it is sent (backend core/idempotency.ts).
describe('a submission sent with an idempotency key', () => {
  const answered = () => vi.fn(async (_url: string, _init: RequestInit) =>
    new Response(JSON.stringify({ success: true, data: { id: 1 } }), { status: 201, headers: { 'content-type': 'application/json' } }));
  const headersOf = (fetchMock: ReturnType<typeof answered>, call = 0) =>
    fetchMock.mock.calls[call]![1].headers as Record<string, string>;

  it('sends the key as the Idempotency-Key header on post and put', async () => {
    const fetchMock = answered();
    vi.stubGlobal('fetch', fetchMock);
    await api.post('/inventory/direct-issues', { a: 1 }, { idempotencyKey: 'k-0000-0001' });
    await api.put('/grn/5', { post: true }, { idempotencyKey: 'k-0000-0002' });
    expect(headersOf(fetchMock, 0)['Idempotency-Key']).toBe('k-0000-0001');
    expect(headersOf(fetchMock, 1)['Idempotency-Key']).toBe('k-0000-0002');
    expect(fetchMock.mock.calls[0]![1].body).toBe(JSON.stringify({ a: 1 }));
  });

  it('sends no such header without a key (every other call is unchanged)', async () => {
    const fetchMock = answered();
    vi.stubGlobal('fetch', fetchMock);
    await api.post('/inventory/direct-issues', { a: 1 });
    expect('Idempotency-Key' in headersOf(fetchMock)).toBe(false);
  });

  it('says pressing again is safe when it timed out', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', neverAnswers(() => new DOMException('The user aborted a request.', 'AbortError')));
    const keyed = api.post('/grn', {}, { idempotencyKey: 'k-0000-0003' }).catch((e: unknown) => e);
    const plain = api.post('/grn', {}).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(90_000);
    const keyedErr = await keyed;
    expect(shown(keyedErr)).toEqual({ isApiError: true, status: 0, code: 'TIMEOUT' });
    expect((keyedErr as ApiError).message).toBe('The server took too long to answer. Press the button again: it will not be saved twice.');
    expect((await plain as ApiError).message).toBe('The server took too long to answer. Please try again.');
  });

  it('says pressing again is safe when the connection failed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    const keyed = await api.post('/grn', {}, { idempotencyKey: 'k-0000-0004' }).catch((e: unknown) => e) as ApiError;
    expect(shown(keyed)).toEqual({ isApiError: true, status: 0, code: 'NETWORK_ERROR' });
    expect(keyed.message).toMatch(/^Cannot reach the server\. Check the network connection, then press the button again: it will not be saved twice\./);
    const plain = await api.post('/grn', {}).catch((e: unknown) => e) as ApiError;
    expect(plain.message).toBe('Cannot reach the server. Check the network connection; if it persists, ask the administrator to check that the ERP is running.');
  });
});
