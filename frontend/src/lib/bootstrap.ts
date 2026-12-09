/**
 * The login prefetch (package perf, 2026-11-29): once a user is signed in, the data of every
 * screen they may open is fetched in the background, a few requests at a time, so each tab
 * opens from the cache instead of waiting for the server.
 *
 *   · it never holds up sign-in or the first screen: it starts once that screen's own
 *     requests are done (or after IDLE_WAIT_MS), and the screens stay usable meanwhile;
 *   · at most CONCURRENCY requests in flight, in the registry's order (masters first);
 *   · the SAME queryKey and fetch as each screen (lib/prefetchRegistry.ts), through
 *     queryClient.fetchQuery: a query the screen already has fresh is not asked again, one
 *     it is asking for right now is joined, not sent twice;
 *   · once per session: starting again for the same user is a no-op; only "Retry" asks
 *     again, and only for what failed;
 *   · a failure never blocks anything: no answer at all (network) or a server error is
 *     tried RETRY_DELAYS_MS.length more times, with a growing wait, then given up quietly
 *     and counted; a refusal (4xx) or a time-out is not sent again (lib/queryRetry.ts);
 *     401 ends the run — the session is over, and lib/api.ts has already tried its refresh;
 *     403 is counted as skipped (the registry's rule disagreed with the server);
 *   · stop() (sign-out, another user) abandons the run; clearSessionData drops its data.
 *
 * After the data, the code of each screen is fetched too (CHUNK_REGISTRY), two at a time,
 * so a first visit does not wait for its JavaScript either. That part is not counted.
 */
import { isCancelledError, type QueryClient } from '@tanstack/react-query';
import { ApiError } from './api';
import { shouldRetryQuery } from './queryRetry';
import type { ChunkEntry, PrefetchEntry } from './prefetchRegistry';

/**
 * Two at a time: the server answers from one in-process database, so a third request would
 * only queue there, in front of other users' requests (bench 29-Nov: with 3, another user's
 * p90 rose from ~120 to ~445 ms for the ~6 s of a Super Admin's prefetch).
 */
export const CONCURRENCY = 2;
export const CHUNK_CONCURRENCY = 2;
export const RETRY_DELAYS_MS = [1_500, 5_000] as const;
/** The longest the prefetch waits for the first screen's own requests before it starts. */
export const IDLE_WAIT_MS = 2_500;

export interface PrefetchFailure { id: string; label: string; message: string }

export interface BootstrapStatus {
  phase: 'idle' | 'waiting' | 'running' | 'done';
  total: number;
  /** Entries in the cache: fetched now, or already there and fresh. */
  done: number;
  /** Already in the cache and fresh, so not asked for (part of `done`). */
  cached: number;
  failed: PrefetchFailure[];
  /** Refused with 403: not counted as a failure, never retried. */
  skipped: string[];
  startedAt: number | null;
  finishedAt: number | null;
}

const IDLE: BootstrapStatus = {
  phase: 'idle', total: 0, done: 0, cached: 0, failed: [], skipped: [], startedAt: null, finishedAt: null,
};

export interface BootstrapOptions {
  concurrency?: number;
  chunkConcurrency?: number;
  retryDelaysMs?: readonly number[];
  /** Resolves when the screen on view has its first answers (tests pass an immediate one). */
  waitForIdle?: (qc: QueryClient) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface Bootstrap {
  /** Starts the prefetch for this session (`sessionKey`: the user); again for the same session it does nothing. */
  start(sessionKey: string, plan: readonly PrefetchEntry[], chunks?: readonly ChunkEntry[]): Promise<void>;
  /** Abandons the run (sign-out, another user). */
  stop(): void;
  /** Asks again for what failed, once per press. */
  retryFailed(): Promise<void>;
  getStatus(): BootstrapStatus;
  subscribe(listener: () => void): () => void;
  /** The session the current or last run was for. */
  readonly sessionKey: string | null;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); });

/** Resolves when nothing is being fetched (the first screen has its data), or after IDLE_WAIT_MS. */
export function waitForQuiet(qc: QueryClient, maxMs = IDLE_WAIT_MS, stepMs = 100): Promise<void> {
  const until = Date.now() + maxMs;
  return new Promise((resolve) => {
    const tick = () => {
      if (qc.isFetching() === 0 || Date.now() >= until) resolve();
      else setTimeout(tick, stepMs);
    };
    // One step first: the screen's own queries start in its first effects.
    setTimeout(tick, stepMs);
  });
}

type Outcome = { kind: 'done'; cached: boolean } | { kind: 'failed'; message: string } | { kind: 'skipped' } | { kind: 'ended' };

export function createBootstrap(qc: QueryClient, options: BootstrapOptions = {}): Bootstrap {
  const concurrency = Math.max(1, options.concurrency ?? CONCURRENCY);
  const chunkConcurrency = Math.max(1, options.chunkConcurrency ?? CHUNK_CONCURRENCY);
  const retryDelays = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  const waitForIdle = options.waitForIdle ?? ((c: QueryClient) => waitForQuiet(c));
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => Date.now());

  let status: BootstrapStatus = IDLE;
  let sessionKey: string | null = null;
  /** Bumped by stop(): a run that sees another number has been abandoned. */
  let generation = 0;
  let entries: readonly PrefetchEntry[] = [];
  const listeners = new Set<() => void>();

  const set = (patch: Partial<BootstrapStatus>) => {
    status = { ...status, ...patch };
    for (const l of listeners) l();
  };

  async function fetchOne(e: PrefetchEntry, gen: number): Promise<Outcome> {
    for (let attempt = 0; ; attempt++) {
      if (gen !== generation) return { kind: 'ended' };
      const before = qc.getQueryState(e.queryKey);
      const fresh = before?.data !== undefined && before.status === 'success'
        && !before.isInvalidated && now() - before.dataUpdatedAt < e.staleTime;
      try {
        await qc.fetchQuery({ queryKey: e.queryKey, queryFn: e.queryFn, staleTime: e.staleTime, retry: false });
        return { kind: 'done', cached: fresh };
      } catch (err) {
        if (gen !== generation) return { kind: 'ended' };
        if (err instanceof ApiError && err.status === 401) return { kind: 'ended' };
        if (err instanceof ApiError && err.status === 403) return { kind: 'skipped' };
        // A cancelled fetch (sign-out cancels every query): the run is over.
        if (isCancelledError(err) || (err instanceof Error && err.name === 'AbortError')) return { kind: 'ended' };
        const message = err instanceof Error ? err.message : String(err);
        if (attempt >= retryDelays.length || !shouldRetryQuery(0, err)) return { kind: 'failed', message };
        await sleep(retryDelays[attempt]!);
      }
    }
  }

  /** Runs `work` over `items`, `limit` at a time, in order. */
  async function pool<T>(items: readonly T[], limit: number, gen: number, work: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    const worker = async () => {
      while (gen === generation && next < items.length) {
        const item = items[next++]!;
        await work(item);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  }

  async function runEntries(list: readonly PrefetchEntry[], gen: number): Promise<boolean> {
    let ended = false;
    await pool(list, concurrency, gen, async (e) => {
      if (ended) return;
      const out = await fetchOne(e, gen);
      if (gen !== generation) return;
      if (out.kind === 'ended') { ended = true; return; }
      if (out.kind === 'done') set({ done: status.done + 1, cached: status.cached + (out.cached ? 1 : 0) });
      else if (out.kind === 'skipped') set({ skipped: [...status.skipped, e.id] });
      else set({ failed: [...status.failed.filter((f) => f.id !== e.id), { id: e.id, label: e.label, message: out.message }] });
    });
    return !ended;
  }

  async function loadChunks(chunks: readonly ChunkEntry[], gen: number): Promise<void> {
    await pool(chunks, chunkConcurrency, gen, async (c) => {
      try { await c.load(); } catch { /* the route loads its code itself when opened */ }
    });
  }

  return {
    get sessionKey() { return sessionKey; },
    getStatus: () => status,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },

    async start(key, plan, chunks = []) {
      if (sessionKey === key && status.phase !== 'idle') return;
      generation += 1;
      const gen = generation;
      sessionKey = key;
      entries = plan;
      set({ ...IDLE, phase: 'waiting', total: plan.length, startedAt: now() });
      await waitForIdle(qc);
      if (gen !== generation) return;
      set({ phase: 'running' });
      const completed = await runEntries(plan, gen);
      if (gen !== generation) return;
      set({ phase: 'done', finishedAt: now() });
      if (completed) await loadChunks(chunks, gen);
    },

    stop() {
      generation += 1;
      sessionKey = null;
      entries = [];
      set(IDLE);
    },

    async retryFailed() {
      if (status.phase !== 'done' || status.failed.length === 0) return;
      const gen = generation;
      const ids = new Set(status.failed.map((f) => f.id));
      const again = entries.filter((e) => ids.has(e.id));
      set({ phase: 'running', failed: [], finishedAt: null });
      await runEntries(again, gen);
      if (gen !== generation) return;
      set({ phase: 'done', finishedAt: now() });
    },
  };
}
