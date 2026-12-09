import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, setDataWriteListener } from './api';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => { setDataWriteListener(null); vi.unstubAllGlobals(); });

describe('write notice (perf: the cache is told of every accepted write)', () => {
  it('names each accepted write once its answer is read, never a read or a refused write', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/refused')) return json(422, { success: false, error: { code: 'VALIDATION_ERROR', message: 'refused' } });
      if (String(url).includes('/empty')) return new Response(null, { status: 204 });
      return json(200, { success: true, data: { ok: true } });
    }));
    // Each notice comes after the answer was read: the caller has its data by then.
    setDataWriteListener((p) => { seen.push(p); });
    await api.get('/indents?page=1');
    await expect(api.post('/grn/12/post', {})).resolves.toEqual({ ok: true });
    await expect(api.post('/refused', {})).rejects.toBeTruthy();
    await api.del('/empty/lookups/UOM/3');
    await api.put('/settings/x', { v: 1 });
    expect(seen).toEqual(['/grn/12/post', '/empty/lookups/UOM/3', '/settings/x']);
  });

  it('a listener that throws never fails the write', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(200, { success: true, data: 7 })));
    setDataWriteListener(() => { throw new Error('listener broke'); });
    await expect(api.post('/requisitions/5/issue', {})).resolves.toBe(7);
  });
});
