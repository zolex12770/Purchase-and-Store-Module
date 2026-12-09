/**
 * The top bar's word on the login prefetch (lib/bootstrap.ts), small and out of the way:
 *
 *   Preparing data 7/12   while the screens' data is fetched in the background;
 *   Ready                 once it is all in, for a few seconds, then nothing;
 *   Ready · 2 not loaded  when some could not be fetched, with Retry: those screens load
 *                         their data themselves when opened, as before;
 *   Updating…             while a screen shown from the cache is being refreshed.
 *
 * It never blocks anything and is never a spinner over the page. The counts are the
 * prefetch's own (BootstrapStatus): nothing is shown that did not happen.
 */
import { useEffect, useState, type CSSProperties } from 'react';
import { useIsFetching, type Query } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Loader2, RotateCcw } from 'lucide-react';
import { useBootstrap } from '../lib/dataBootstrap';
import { Tooltip } from './ui';

/** How long "Ready" stays before the chip goes. */
const READY_FOR_MS = 6_000;
/** A refresh shorter than this shows nothing, so the chip does not flicker. */
const UPDATING_AFTER_MS = 400;

/**
 * Queries that poll on a timer: their refreshes are not news. Besides these families, any
 * query a mounted screen polls (refetchInterval: Home's cards, which share the Pending
 * Receipt list's key, the data-status badge) — or the chip would blink every minute.
 */
const POLLED = new Set(['sync', 'system-health', 'notifs-count', 'notifications-unread-count', 'home-work']);
const isPolled = (q: Query) =>
  POLLED.has(String(q.queryKey[0])) || q.observers.some((o) => Boolean(o.options.refetchInterval));
const isBackgroundRefresh = (q: Query) => q.state.data !== undefined && !isPolled(q);

const chip: CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 6, height: 30, padding: '0 10px',
  borderRadius: 'var(--radius-full)', border: '1px solid var(--border)', background: 'var(--surface-1)',
  fontSize: 'var(--fs-12)', fontWeight: 500, color: 'var(--text-3)', whiteSpace: 'nowrap',
  fontVariantNumeric: 'tabular-nums',
};

export function PrefetchStatus({ compact = false }: { compact?: boolean }) {
  const { status, retry } = useBootstrap();
  const refreshing = useIsFetching({ predicate: isBackgroundRefresh }) > 0;

  // "Ready" for a few seconds after the run ends cleanly.
  const [readyShown, setReadyShown] = useState(false);
  useEffect(() => {
    if (status.phase !== 'done' || status.failed.length > 0) { setReadyShown(false); return; }
    setReadyShown(true);
    const t = setTimeout(() => setReadyShown(false), READY_FOR_MS);
    return () => clearTimeout(t);
  }, [status.phase, status.failed.length, status.finishedAt]);

  // "Updating…" only for a refresh that takes a moment.
  const [updating, setUpdating] = useState(false);
  useEffect(() => {
    if (!refreshing) { setUpdating(false); return; }
    const t = setTimeout(() => setUpdating(true), UPDATING_AFTER_MS);
    return () => clearTimeout(t);
  }, [refreshing]);

  const preparing = status.phase === 'waiting' || status.phase === 'running';
  const failed = status.failed.length;

  if (preparing) {
    const label = `Preparing data ${status.done}/${status.total}`;
    return (
      <Tooltip content="Fetching the data of your screens in the background, so each opens at once. You can work meanwhile." placement="bottom">
        <span style={chip} role="status" aria-live="polite" aria-label={label} data-testid="prefetch-status" tabIndex={0}>
          <Loader2 size={13} className="zx-spin" aria-hidden />
          {!compact && <span>{label}</span>}
        </span>
      </Tooltip>
    );
  }

  if (status.phase === 'done' && failed > 0) {
    const names = status.failed.map((f) => f.label).join(', ');
    const label = `Ready · ${failed} not loaded`;
    return (
      <span style={{ ...chip, color: 'var(--text-2)' }} data-testid="prefetch-status" role="status" aria-label={`${label}: ${names}`}>
        <Tooltip content={`Could not fetch in advance: ${names}. These screens load their data when you open them.`} placement="bottom">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }} tabIndex={0}>
            <AlertTriangle size={13} aria-hidden style={{ color: 'var(--tone-attention-solid)' }} />
            {!compact && <span>{label}</span>}
          </span>
        </Tooltip>
        <button
          type="button"
          onClick={retry}
          aria-label="Retry fetching the data that was not loaded"
          style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--brand-600)', fontWeight: 600, fontSize: 'var(--fs-12)', background: 'transparent', border: 'none', cursor: 'pointer', padding: 0 }}
        >
          <RotateCcw size={12} aria-hidden />{!compact && 'Retry'}
        </button>
      </span>
    );
  }

  if (updating) {
    return (
      <span style={chip} role="status" aria-label="Updating" data-testid="prefetch-status">
        <Loader2 size={13} className="zx-spin" aria-hidden />
        {!compact && <span>Updating…</span>}
      </span>
    );
  }

  if (readyShown) {
    return (
      <span style={chip} role="status" aria-label="Ready" data-testid="prefetch-status">
        <CheckCircle2 size={13} aria-hidden style={{ color: 'var(--tone-success-solid)' }} />
        {!compact && <span>Ready</span>}
      </span>
    );
  }

  return null;
}
