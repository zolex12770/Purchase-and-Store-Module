import { describe, it, expect, vi, afterEach } from 'vitest';
import { ApiError, api, getAccessToken, resetRefreshState, setAccessToken, setUnauthenticatedHandler, uploadFile } from './api';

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

// Decisions follow-up (2026-11-23): an upload made after the access token ran out failed with
// "sign in again", while every other call on the screen refreshed the session once and carried on.
describe('uploadFile', () => {
  const file = () => new File(['Item Code,Decision\nRM-1,KEEP\n'], 'decisions.csv', { type: 'text/csv' });
  const answer = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const expired = () => answer(401, { error: { code: 'UNAUTHORIZED', message: 'Your session has expired.' } });

  afterEach(() => {
    setAccessToken(null);
    setUnauthenticatedHandler(null);
    resetRefreshState();
  });

  it('refreshes an expired session once and sends the same file again with the new token', async () => {
    resetRefreshState();
    setAccessToken('old-token');
    const calls: [string, string | null, string | null][] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const auth = (init.headers as Record<string, string> | undefined)?.Authorization ?? null;
      const sent = init.body instanceof FormData ? (init.body.get('file') as File | null)?.name ?? null : null;
      calls.push([url, auth, sent]);
      if (url.endsWith('/auth/refresh')) return answer(200, { data: { accessToken: 'new-token', user: { id: 'u1' } } });
      return auth === 'Bearer old-token' ? expired() : answer(200, { data: { rows: 3 } });
    }));

    await expect(uploadFile<{ rows: number }>('/inventory/movement-decisions/import-preview', file())).resolves.toEqual({ rows: 3 });
    expect(calls).toEqual([
      ['/api/v1/inventory/movement-decisions/import-preview', 'Bearer old-token', 'decisions.csv'],
      ['/api/v1/auth/refresh', null, null],
      ['/api/v1/inventory/movement-decisions/import-preview', 'Bearer new-token', 'decisions.csv'],
    ]);
  });

  it('ends the session once, without trying again, when the session cannot be refreshed', async () => {
    resetRefreshState();
    setAccessToken('old-token');
    const signedOut = vi.fn();
    setUnauthenticatedHandler(signedOut);
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => expired());
    vi.stubGlobal('fetch', fetchMock);

    const err = await uploadFile('/io/import/items/preview', file()).catch((e: unknown) => e);
    expect(shown(err)).toEqual({ isApiError: true, status: 401, code: 'UNAUTHORIZED' });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/v1/io/import/items/preview', '/api/v1/auth/refresh']);
    expect(signedOut).toHaveBeenCalledTimes(1);
    expect(getAccessToken()).toBeNull();
  });

  it('passes any other refusal on unchanged, without a refresh', async () => {
    resetRefreshState();
    setAccessToken('token');
    const fetchMock = vi.fn(async () => answer(403, { error: { code: 'FORBIDDEN', message: 'You do not have permission.' } }));
    vi.stubGlobal('fetch', fetchMock);

    const err = await uploadFile('/inventory/movement-decisions/import-preview', file()).catch((e: unknown) => e);
    expect(shown(err)).toEqual({ isApiError: true, status: 403, code: 'FORBIDDEN' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
