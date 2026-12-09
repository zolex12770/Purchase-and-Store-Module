import { describe, expect, it } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { ApiError } from './api';
import { createBootstrap } from './bootstrap';
import type { PrefetchEntry } from './prefetchRegistry';

const entry = (id: string, queryFn: PrefetchEntry['queryFn'], staleTime = 60_000): PrefetchEntry => ({
  id, label: id, klass: 'list', allowed: () => true, queryKey: ['t', id], queryFn, staleTime,
});
const tick = (ms = 0) => new Promise<void>((r) => { setTimeout(r, ms); });
const client = () => new QueryClient({ defaultOptions: { queries: { gcTime: 60_000 } } });
const fast = { waitForIdle: async () => {}, sleep: async () => {}, retryDelaysMs: [1, 1] };

describe('login prefetch runner', () => {
  it('never has more than `concurrency` requests in flight, and fetches every entry once', async () => {
    let inFlight = 0; let peak = 0; let calls = 0;
    const slow = async () => { calls++; inFlight++; peak = Math.max(peak, inFlight); await tick(5); inFlight--; return calls; };
    const plan = Array.from({ length: 12 }, (_, i) => entry(`e${i}`, slow));
    const qc = client();
    const b = createBootstrap(qc, { ...fast, concurrency: 3 });
    await b.start('user-1', plan);
    expect(peak).toBe(3);
    expect(calls).toBe(12);
    expect(b.getStatus()).toMatchObject({ phase: 'done', total: 12, done: 12, failed: [] });
    expect(qc.getQueryData(['t', 'e0'])).toBeDefined();
  });

  it('runs once per session: starting again for the same user fetches nothing', async () => {
    let calls = 0;
    const plan = [entry('a', async () => ++calls), entry('b', async () => ++calls)];
    const b = createBootstrap(client(), fast);
    await b.start('user-1', plan);
    await b.start('user-1', plan);
    expect(calls).toBe(2);
  });

  it('does not ask for what the cache already has fresh, and joins a fetch already running', async () => {
    const qc = client();
    qc.setQueryData(['t', 'fresh'], 'cached');
    let calls = 0;
    let release!: () => void;
    const running = new Promise<string>((r) => { release = () => r('page'); });
    // The screen is already fetching 'joined' when the prefetch reaches it.
    const screenFetch = qc.fetchQuery({ queryKey: ['t', 'joined'], queryFn: () => { calls++; return running; } });
    const plan = [entry('fresh', async () => { calls++; return 'x'; }), entry('joined', async () => { calls++; return 'y'; })];
    const b = createBootstrap(qc, fast);
    const done = b.start('user-1', plan);
    await tick(1);
    release();
    await Promise.all([done, screenFetch]);
    expect(calls).toBe(1);
    expect(qc.getQueryData(['t', 'fresh'])).toBe('cached');
    expect(qc.getQueryData(['t', 'joined'])).toBe('page');
    expect(b.getStatus()).toMatchObject({ done: 2, cached: 1 });
  });

  it('tries a request that got no answer twice more, then gives up quietly and counts it', async () => {
    let calls = 0;
    const down = async () => { calls++; throw new ApiError(0, 'NETWORK_ERROR', 'Cannot reach the server.'); };
    const b = createBootstrap(client(), fast);
    await b.start('u', [entry('down', down), entry('ok', async () => 1)]);
    expect(calls).toBe(3);
    expect(b.getStatus().failed).toEqual([{ id: 'down', label: 'down', message: 'Cannot reach the server.' }]);
    expect(b.getStatus()).toMatchObject({ phase: 'done', done: 1 });
  });

  it('never sends again a refusal or a time-out; a 403 is skipped, not failed', async () => {
    const calls: Record<string, number> = { bad: 0, slow: 0, forbidden: 0 };
    const plan = [
      entry('bad', async () => { calls.bad!++; throw new ApiError(422, 'VALIDATION_ERROR', 'bad'); }),
      entry('slow', async () => { calls.slow!++; throw new ApiError(0, 'TIMEOUT', 'too long'); }),
      entry('forbidden', async () => { calls.forbidden!++; throw new ApiError(403, 'FORBIDDEN', 'no'); }),
    ];
    const b = createBootstrap(client(), fast);
    await b.start('u', plan);
    expect(calls).toEqual({ bad: 1, slow: 1, forbidden: 1 });
    expect(b.getStatus().failed.map((f) => f.id)).toEqual(['bad', 'slow']);
    expect(b.getStatus().skipped).toEqual(['forbidden']);
  });

  it('stops at a 401: the session is over', async () => {
    let after = 0;
    const plan = [entry('expired', async () => { throw new ApiError(401, 'UNAUTHENTICATED', 'sign in'); }),
      ...Array.from({ length: 5 }, (_, i) => entry(`later${i}`, async () => ++after))];
    const b = createBootstrap(client(), { ...fast, concurrency: 1 });
    await b.start('u', plan);
    expect(after).toBe(0);
    expect(b.getStatus().failed).toEqual([]);
  });

  it('stop() (sign-out) abandons the run: nothing more is asked', async () => {
    let calls = 0;
    const qc = client();
    const b = createBootstrap(qc, { ...fast, concurrency: 1 });
    const plan = Array.from({ length: 6 }, (_, i) => entry(`e${i}`, async () => { calls++; await tick(5); return i; }));
    const run = b.start('u', plan);
    await tick(7);
    b.stop();
    await run;
    expect(calls).toBeLessThanOrEqual(2);
    expect(b.getStatus().phase).toBe('idle');
    expect(b.sessionKey).toBeNull();
    // A new session starts from the beginning.
    await b.start('u2', plan);
    expect(b.getStatus()).toMatchObject({ phase: 'done', done: 6 });
  });

  it('Retry asks again only for what failed', async () => {
    let flaky = 0; let steady = 0;
    const plan = [
      entry('flaky', async () => { flaky++; if (flaky <= 3) throw new ApiError(503, 'SERVER_ERROR', 'busy'); return 'ok'; }),
      entry('steady', async () => ++steady),
    ];
    const b = createBootstrap(client(), fast);
    await b.start('u', plan);
    expect(b.getStatus().failed.map((f) => f.id)).toEqual(['flaky']);
    await b.retryFailed();
    expect(flaky).toBe(4);
    expect(steady).toBe(1);
    expect(b.getStatus()).toMatchObject({ phase: 'done', failed: [], done: 2 });
  });

  it('waits for the first screen before it starts, and tells its listeners', async () => {
    let opened!: () => void;
    const idle = new Promise<void>((r) => { opened = r; });
    let calls = 0;
    const phases: string[] = [];
    const b = createBootstrap(client(), { ...fast, waitForIdle: () => idle });
    b.subscribe(() => phases.push(b.getStatus().phase));
    const run = b.start('u', [entry('a', async () => ++calls)]);
    await tick(2);
    expect(calls).toBe(0);
    expect(b.getStatus()).toMatchObject({ phase: 'waiting', total: 1, done: 0 });
    opened();
    await run;
    expect(calls).toBe(1);
    expect(phases[0]).toBe('waiting');
    expect(phases.at(-1)).toBe('done');
  });

  it('loads route code after the data, and a failed chunk changes nothing', async () => {
    const order: string[] = [];
    const b = createBootstrap(client(), fast);
    await b.start('u', [entry('a', async () => { order.push('data'); return 1; })], [
      { id: 'c1', allowed: () => true, load: async () => { order.push('chunk'); } },
      { id: 'c2', allowed: () => true, load: async () => { throw new Error('404'); } },
    ]);
    expect(order).toEqual(['data', 'chunk']);
    expect(b.getStatus().failed).toEqual([]);
  });
});
