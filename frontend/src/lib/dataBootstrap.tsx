/**
 * Ties the data layer to the session (package perf, 2026-11-29), mounted once inside
 * AuthProvider (main.tsx):
 *
 *   · a signed-in user (password changed, two-factor enrolled: the API answers them) gets
 *     the login prefetch of every screen they may open (lib/bootstrap.ts), once;
 *   · signing out, a session that ended (401), or another user: the prefetch stops and the
 *     cached data of the previous session is dropped (queryPolicy.clearSessionData). Nothing
 *     is ever written to localStorage or sessionStorage;
 *   · every write the server accepts marks the cached data it may have changed stale
 *     (queryPolicy.invalidateAfterWrite).
 */
import { createContext, useContext, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { setDataWriteListener } from './api';
import { useAuth } from './auth';
import { createBootstrap, type Bootstrap, type BootstrapStatus } from './bootstrap';
import { chunkPlan, prefetchPlan } from './prefetchRegistry';
import { clearSessionData, invalidateOnWrites } from './queryPolicy';

const BootstrapContext = createContext<Bootstrap | null>(null);

export function DataBootstrap({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const { user, can } = useAuth();
  const bootstrap = useMemo(() => createBootstrap(qc), [qc]);

  useEffect(() => {
    setDataWriteListener(invalidateOnWrites(qc));
    return () => setDataWriteListener(null);
  }, [qc]);

  // The previous session's data goes as soon as its user does.
  const userId = user?.id ?? null;
  const previous = useRef<number | null>(null);
  useEffect(() => {
    if (previous.current !== null && previous.current !== userId) {
      bootstrap.stop();
      void clearSessionData(qc);
    }
    previous.current = userId;
  }, [userId, bootstrap, qc]);

  const answered = Boolean(user && !user.mustChangePassword && !user.twoFactorEnrollmentRequired);
  useEffect(() => {
    if (!answered || userId === null) return;
    void bootstrap.start(String(userId), prefetchPlan(can), chunkPlan(can));
  }, [answered, userId, can, bootstrap]);

  return <BootstrapContext.Provider value={bootstrap}>{children}</BootstrapContext.Provider>;
}

const NO_STATUS: BootstrapStatus = {
  phase: 'idle', total: 0, done: 0, cached: 0, failed: [], skipped: [], startedAt: null, finishedAt: null,
};
const noop = () => () => {};

/** The prefetch's progress (components/PrefetchStatus.tsx), and Retry. */
export function useBootstrap(): { status: BootstrapStatus; retry: () => void } {
  const bootstrap = useContext(BootstrapContext);
  const status = useSyncExternalStore(bootstrap?.subscribe ?? noop, () => bootstrap?.getStatus() ?? NO_STATUS, () => NO_STATUS);
  return { status, retry: () => { void bootstrap?.retryFailed(); } };
}
