/**
 * Google Sheets Live Sync: the top bar's control.
 *
 * - The pill shows the Live Sync switch (ON / OFF; a neutral "checking" look until the
 *   server answers, never ON by default) and, while ON, what the sheet reads say:
 *   Up to date / Delayed / Error / Updating (backend google-sync/live-status.ts).
 * - Clicking it opens a panel: the reason, the last run (its counts; refused rows and
 *   conflicts are information), the last check (the scheduler's heartbeat), the next run,
 *   the per-tab switches that are off, and the actions the user holds: "Sync now"
 *   (POST /google-sync/run, sync.admin) and switching Live Sync on or off (sync.admin,
 *   with a confirmation; enforced and audited by the backend).
 * - When a run finishes that created or updated something, the open registers refetch
 *   themselves (liveSyncModel.invalidateLiveRegisters). No faster polling than before.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Cloud, CloudOff, RefreshCw, ShieldAlert } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../Toast';
import { Modal, Button, Popover } from '../ui';
import { formatDateTime } from '../../lib/format';
import { DATA_STATUS_KEY } from '../health/healthModel';
import {
  TONE_TOKEN, invalidateLiveRegisters, liveLook, pausedTabsText, runCountsText, runStamp, shouldRefreshRegisters, toggleView,
  type LiveSummary, type RunStamp,
} from './liveSyncModel';

export interface SyncStatusPayload {
  enabled: boolean;
  running: boolean;
  configured: boolean;
  mode: string;
  sheetId: string | null;
  notConfiguredReason: string | null;
  lastJob: {
    id: number;
    status: string;
    trigger_source: string;
    started_at: string;
    finished_at: string | null;
    duration_ms: number | null;
    sheets_processed: number;
    rows_read: number;
    rows_inserted: number;
    rows_updated: number;
    rows_skipped: number;
    rows_rejected: number;
    conflicts: number;
    message: string | null;
    actor_name: string | null;
  } | null;
  /** p7/live: the honest state, heartbeat, next run, newest run counts and paused tabs (older servers: absent). */
  live?: LiveSummary | null;
}

export const SYNC_STATUS_KEY = ['sync', 'status'] as const;

export function LiveSyncHeaderControl() {
  const { can, isSuperAdmin } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const canToggle = can('sync.admin') || isSuperAdmin;
  // The manual-run endpoint (POST /google-sync/run) requires sync.admin.
  const canRunNow = can('sync.admin') || isSuperAdmin;
  const canOpenSyncScreen = can('sync.view') || isSuperAdmin;

  const [confirmModalOpen, setConfirmModalOpen] = useState(false);
  const [targetState, setTargetState] = useState<boolean | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const { data: status, isError } = useQuery<SyncStatusPayload>({
    queryKey: SYNC_STATUS_KEY,
    queryFn: () => api.get<SyncStatusPayload>('/google-sync/status'),
    // As before while a run is in progress (it ends within minutes); otherwise every 30 s.
    refetchInterval: (q) => (q.state.data?.running ? 15_000 : 30_000),
    staleTime: 10_000,
  });
  const live = status?.live ?? null;

  // A run finished that created or updated something: the registers on screen refetch.
  const lastStamp = useRef<RunStamp | null | undefined>(undefined);
  const lastState = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!status) return;
    const prev = lastStamp.current;
    if (shouldRefreshRegisters(prev, live)) void invalidateLiveRegisters(queryClient);
    // The data badge follows a change of state (a run started or ended) without waiting a minute.
    const state = live?.state ?? (status.enabled ? 'ON' : 'OFF');
    if (lastState.current !== undefined && lastState.current !== state) {
      void queryClient.invalidateQueries({ queryKey: DATA_STATUS_KEY });
    }
    lastState.current = state;
    lastStamp.current = runStamp(live);
  }, [status, live, queryClient]);

  const refreshStatus = () => {
    void queryClient.invalidateQueries({ queryKey: SYNC_STATUS_KEY });
    void queryClient.invalidateQueries({ queryKey: DATA_STATUS_KEY });
  };

  const toggleMutation = useMutation({
    mutationFn: (enabled: boolean) => api.post('/google-sync/toggle', { enabled }),
    onSuccess: (_, newEnabled) => {
      refreshStatus();
      setConfirmModalOpen(false);
      toast.success(
        newEnabled ? 'Live Sync ON' : 'Live Sync OFF',
        newEnabled
          ? 'Google Sheets Live Sync switched ON. Background synchronization active.'
          : 'Google Sheets Live Sync switched OFF. The ERP is now operating 100% standalone.'
      );
    },
    onError: (err) => {
      setConfirmModalOpen(false);
      toast.fromError(err, 'Failed to change Live Sync state.');
    },
  });

  const runNow = useMutation({
    mutationFn: () =>
      api.post<{ status: string; message: string }>('/google-sync/run', { dryRun: false }),
    onMutate: () => {
      // The run starts at once on the server: show "Updating" without waiting for the poll.
      setTimeout(refreshStatus, 1500);
    },
    onSuccess: (res) => {
      if (res.status === 'SUCCESS') toast.success('Sync complete', res.message);
      else if (res.status === 'PARTIAL') toast.info('Sync complete', `${res.message} Refused rows are listed on the sync screen.`);
      else toast.error('Sync failed', res.message);
      refreshStatus();
      void invalidateLiveRegisters(queryClient);
    },
    onError: (err) => {
      refreshStatus();
      // A full run can take longer than the browser waits for an answer; it carries on on the server.
      if (err instanceof ApiError && err.code === 'TIMEOUT') {
        toast.info('Sync is still running', 'It carries on on the server; the registers refresh when it finishes.');
        return;
      }
      toast.fromError(err, 'Could not start the sync.');
    },
  });

  const view = toggleView(status);
  const isEnabled = view === 'ON';
  const isRunning = status?.running ?? false;
  const look = liveLook(status);
  const paused = pausedTabsText(live);
  const token = TONE_TOKEN[look.tone];
  // p11: the OFF word uses text-2 - text-3 read 3.97:1 on the dark header (WCAG AA needs 4.5:1); so did the
  // neutral tone's solid (#8c847a) as text, which in dark only takes text-2 (light unchanged).
  const onColor = token === 'neutral'
    ? 'var(--if-light, var(--tone-neutral-solid)) var(--if-dark, var(--text-2))'
    : `var(--tone-${token}-solid)`;
  const pillColor = view === 'ON' ? onColor : 'var(--text-2, #6b7280)';
  const stateWord = view === 'LOADING' ? (isError ? 'Unavailable' : 'Checking…') : view;

  const handleToggleClick = () => {
    if (!canToggle) {
      toast.warning('Permission required', 'You need sync.admin permission to change Google Sheets Live Sync.');
      return;
    }
    if (view === 'LOADING') return;
    setTargetState(!isEnabled);
    setPanelOpen(false);
    setConfirmModalOpen(true);
  };

  const handleConfirm = () => {
    if (targetState !== null) toggleMutation.mutate(targetState);
  };

  const ariaLabel = view === 'LOADING'
    ? `Google Sheets Live Sync: ${stateWord}`
    : `Google Sheets Live Sync: ${view}${view === 'ON' ? `, ${look.label}` : ''}${paused ? `, ${paused}` : ''}. Show details.`;

  const row = (label: string, value: ReactNode) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
      <span style={{ color: 'var(--text-3)' }}>{label}</span>
      <span style={{ textAlign: 'right' }}>{value}</span>
    </div>
  );

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setPanelOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={panelOpen}
        aria-label={ariaLabel}
        aria-busy={view === 'LOADING' || undefined}
        className="live-sync-pill"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: '4px 10px',
          borderRadius: 'var(--radius-pill, 9999px)',
          border: view === 'ON' ? `1px solid var(--tone-${token}-solid)` : '1px solid rgba(156, 163, 175, 0.35)',
          background: view === 'ON' ? `var(--tone-${token}-bg)` : 'rgba(107, 114, 128, 0.08)',
          color: 'var(--text-1)',
          cursor: 'pointer',
          fontSize: 'var(--fs-12, 12px)',
          fontWeight: 500,
          outline: 'none',
          whiteSpace: 'nowrap',
        }}
      >
        {view === 'OFF' ? (
          <CloudOff size={14} style={{ color: 'var(--text-3, #9ca3af)', flexShrink: 0 }} />
        ) : (
          <Cloud size={14} style={{ color: pillColor, flexShrink: 0 }} />
        )}
        <span className="live-sync-text" style={{ color: 'var(--text-2, #6b7280)', fontWeight: 500 }}>Live Sync:</span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontWeight: 700, color: pillColor }}>
          <span
            style={{
              width: 7, height: 7, borderRadius: '50%',
              background: view === 'ON' ? pillColor : '#9ca3af',
            }}
          />
          {stateWord}
        </span>
        {view === 'ON' && !isRunning && look.tone !== 'success' && (
          <span className="live-sync-text" style={{ color: pillColor, fontWeight: 600 }}>· {look.label}</span>
        )}
        {view === 'ON' && paused && <span className="live-sync-text" style={{ color: 'var(--text-2)' }}>· {paused}</span>}
        {isRunning && (
          <RefreshCw size={12} className="spin" style={{ color: 'var(--tone-info-solid)', marginLeft: 2 }} aria-label="Syncing now" />
        )}
      </button>

      <Popover anchorRef={triggerRef} open={panelOpen} onClose={() => setPanelOpen(false)} align="end" minWidth={300} role="dialog" label="Live Sync details">
        <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8, fontSize: 'var(--fs-12)', maxWidth: 360 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600, fontSize: 'var(--fs-13)' }}>
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: `var(--tone-${token}-solid)` }} />
            Google Sheets Live Sync: {stateWord}{view === 'ON' ? ` · ${look.label}` : ''}
          </div>
          {live?.reason && <div style={{ color: 'var(--text-2)' }}>{live.reason}</div>}
          {!live && status && !status.configured && status.notConfiguredReason && (
            <div style={{ color: 'var(--text-2)' }}>{status.notConfiguredReason}</div>
          )}
          {live && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {row('Last run', live.lastRun ? formatDateTime(live.lastRun.finishedAt) : 'None yet')}
              {live.lastRun && row('Result', runCountsText(live.lastRun))}
              {live.lastRun && live.lastRun.readFailedTabs.length > 0 && row('Not read', live.lastRun.readFailedTabs.join(', '))}
              {row('Last checked', live.lastCheckedAt
                ? `${formatDateTime(live.lastCheckedAt)}${live.lastCheckResult === 'UNCHANGED' ? ' (no change)' : live.lastCheckResult === 'READ_FAILED' ? ' (read failed)' : ''}`
                : '—')}
              {row('Next run', live.nextRunAt ? formatDateTime(live.nextRunAt) : '—')}
              {row('Interval', `${live.intervalMinutes} min`)}
              {live.pausedTabs.length > 0 && row(pausedTabsText(live) ?? 'Paused', live.pausedTabs.join(', '))}
              {live.openIssues > 0 && row('Open sheet issues', `${live.openIssues} (for review)`)}
            </div>
          )}
          {(canRunNow || canToggle || canOpenSyncScreen) && (
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap', marginTop: 4 }}>
              {canOpenSyncScreen && (
                <Link to="/admin/sync" onClick={() => setPanelOpen(false)} style={{ alignSelf: 'center', marginRight: 'auto' }}>
                  Sync screen
                </Link>
              )}
              {canRunNow && (
                <Button
                  type="button" size="sm" variant="secondary"
                  icon={<RefreshCw size={13} />}
                  onClick={() => runNow.mutate()}
                  loading={runNow.isPending}
                  disabled={!isEnabled || isRunning || !status?.configured}
                >
                  Sync now
                </Button>
              )}
              {canToggle && (
                <Button
                  type="button" size="sm" variant={isEnabled ? 'danger' : 'primary'}
                  onClick={handleToggleClick}
                  disabled={view === 'LOADING' || toggleMutation.isPending}
                >
                  {isEnabled ? 'Turn OFF' : 'Turn ON'}
                </Button>
              )}
            </div>
          )}
        </div>
      </Popover>

      <Modal
        open={confirmModalOpen}
        onClose={() => setConfirmModalOpen(false)}
        title={targetState ? 'Switch Google Sheets Live Sync ON?' : 'Switch Google Sheets Live Sync OFF?'}
        size="sm"
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {targetState ? (
            <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
              <Cloud size={24} style={{ color: '#10b981', flexShrink: 0, marginTop: 2 }} />
              <div style={{ fontSize: 'var(--fs-13)', lineHeight: 1.5, color: 'var(--text-2)' }}>
                Enabling <strong>Live Sync</strong> will resume automatic scheduled synchronization
                and allow manual sync operations from the connected Google Spreadsheet.
              </div>
            </div>
          ) : (
            <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
              <ShieldAlert size={24} style={{ color: '#f59e0b', flexShrink: 0, marginTop: 2 }} />
              <div style={{ fontSize: 'var(--fs-13)', lineHeight: 1.5, color: 'var(--text-2)' }}>
                Turning <strong>Live Sync OFF</strong> will completely halt all scheduled and
                background synchronization with Google Sheets.
                <div style={{ marginTop: 8, padding: 8, background: 'var(--surface-sunken)', borderRadius: 6, fontSize: 'var(--fs-12)' }}>
                  ✓ <strong>ERP operates 100% standalone</strong> from its own database.<br />
                  ✓ All new Indents, POs, GRNs, Requisitions and Stock Movements are preserved locally.<br />
                  ✓ No background process will overwrite ERP transactions.
                </div>
              </div>
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 }}>
            <Button
              type="button"
              variant="secondary"
              onClick={() => setConfirmModalOpen(false)}
              disabled={toggleMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant={targetState ? 'primary' : 'danger'}
              onClick={handleConfirm}
              loading={toggleMutation.isPending}
            >
              {targetState ? 'Turn ON Live Sync' : 'Turn OFF Live Sync'}
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}
