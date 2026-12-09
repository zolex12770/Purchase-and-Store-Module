import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addWriteSuccessObserver, api, requestWithMeta, resetRefreshState, setAccessToken, setDataWriteListener,
  type WriteSuccessEvent,
} from './api';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const stops: Array<() => void> = [];
const observe = (fn: (e: WriteSuccessEvent) => void) => { stops.push(addWriteSuccessObserver(fn)); };

afterEach(() => {
  while (stops.length > 0) stops.pop()!();
  setDataWriteListener(null);
  vi.unstubAllGlobals();
});

describe('write-success observers (p9: the success celebration hears of every accepted write)', () => {
  it('are told of each 2xx write with what was sent and what came back, never of a read or a refused write', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/refused')) return json(422, { success: false, error: { code: 'VALIDATION_ERROR', message: 'refused' } });
      if (u.includes('/stale')) return json(409, { success: false, error: { code: 'CONFLICT', message: 'changed' } });
      if (u.includes('/broken')) return json(500, { success: false, error: { code: 'SERVER_ERROR', message: 'boom' } });
      if (u.includes('/empty')) return new Response(null, { status: 204 });
      if (u.endsWith('/indents')) return json(201, { success: true, data: { id: 12, indent_no: 'ZI/SS/1130', status: 'PENDING_APPROVAL' } });
      return json(200, { success: true, data: { ok: true } });
    }));
    const seen: WriteSuccessEvent[] = [];
    observe((e) => { seen.push(e); });

    await api.get('/indents/12');
    await api.getWithMeta('/indents?page=1');
    await expect(api.post('/indents', { submit: true })).resolves.toEqual({ id: 12, indent_no: 'ZI/SS/1130', status: 'PENDING_APPROVAL' });
    await expect(api.post('/refused/indents/12/approve', {})).rejects.toMatchObject({ status: 422 });
    await expect(api.put('/stale/indents/12', { submit: true })).rejects.toMatchObject({ status: 409 });
    await expect(api.post('/broken/grn/4/post', {})).rejects.toMatchObject({ status: 500 });
    await api.del('/empty/lookups/UOM/3'); // 204: no answer to read
    await api.put('/grn/4', { post: true });
    await api.patch('/notifications/3', { read: true });

    expect(seen).toEqual([
      { method: 'POST', path: '/indents', body: { submit: true }, data: { id: 12, indent_no: 'ZI/SS/1130', status: 'PENDING_APPROVAL' } },
      { method: 'PUT', path: '/grn/4', body: { post: true }, data: { ok: true } },
      { method: 'PATCH', path: '/notifications/3', body: { read: true }, data: { ok: true } },
    ]);
  });

  it('are told by requestWithMeta too, for a write and never for a read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(200, { success: true, data: { issueNo: 'DIR/0007' }, meta: { page: 1 } })));
    const seen: string[] = [];
    observe((e) => { seen.push(`${e.method} ${e.path}`); });
    await requestWithMeta('/inventory/direct-issues?page=1');
    await expect(requestWithMeta('/inventory/direct-issues', { method: 'POST', body: { lines: [] } }))
      .resolves.toEqual({ data: { issueNo: 'DIR/0007' }, meta: { page: 1 } });
    expect(seen).toEqual(['POST /inventory/direct-issues']);
  });

  it('are told once of a write that succeeded after a session refresh', async () => {
    resetRefreshState();
    let expired = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).endsWith('/auth/refresh')) return json(200, { success: true, data: { accessToken: 'fresh-token' } });
      if (expired) {
        expired = false;
        return json(401, { success: false, error: { code: 'UNAUTHENTICATED', message: 'Session expired.' } });
      }
      return json(200, { success: true, data: { indentNo: 'ZI/SS/1130' } });
    }));
    const seen: string[] = [];
    observe((e) => { seen.push(`${e.method} ${e.path}`); });
    try {
      await expect(api.post('/indents/12/approve', {})).resolves.toEqual({ indentNo: 'ZI/SS/1130' });
      expect(seen).toEqual(['POST /indents/12/approve']);
    } finally {
      setAccessToken(null);
      resetRefreshState();
    }
  });

  it('are many, each unsubscribed alone, and one that throws never fails the write or silences the others', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(200, { success: true, data: 7 })));
    const a: string[] = [];
    const b: string[] = [];
    observe(() => { throw new Error('observer broke'); });
    const stopA = addWriteSuccessObserver((e) => { a.push(e.path); });
    observe((e) => { b.push(e.path); });
    await expect(api.post('/requisitions/5/issue', {})).resolves.toBe(7);
    stopA();
    await expect(api.post('/requisitions/6/issue', {})).resolves.toBe(7);
    expect(a).toEqual(['/requisitions/5/issue']);
    expect(b).toEqual(['/requisitions/5/issue', '/requisitions/6/issue']);
  });

  it('leave the cache listener as it was: it is still told of every accepted write', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(200, { success: true, data: { ok: true } })));
    const cache: string[] = [];
    const celebrations: string[] = [];
    setDataWriteListener((p) => { cache.push(p); });
    observe((e) => { celebrations.push(e.path); });
    await api.post('/grn/12/post', {});
    expect(cache).toEqual(['/grn/12/post']);
    expect(celebrations).toEqual(['/grn/12/post']);
  });
});
