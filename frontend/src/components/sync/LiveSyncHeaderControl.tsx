/**
 * Dedicated Google Sheets Live Sync ON/OFF Header Control.
 *
 * Provides a permanent, highly visible toggle in the top bar:
 * - Displays exact Live Sync state: ON (green) / OFF (muted gray).
 * - Enforced by backend database setting (`google_sync.enabled`) and audit log.
 * - Displays last sync timestamp and operational mode.
 * - Guarded by `sync.admin` permission with confirmation modal.
 */
import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Cloud, CloudOff, RefreshCw, ShieldAlert } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../Toast';
import { Modal, Button, Tooltip } from '../ui';
import { formatDateTime } from '../../lib/format';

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
}

export function LiveSyncHeaderControl() {
  const { can, isSuperAdmin } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const canToggle = can('sync.admin') || isSuperAdmin;

  const [confirmModalOpen, setConfirmModalOpen] = useState(false);
  const [targetState, setTargetState] = useState<boolean | null>(null);

  const { data: status, isLoading } = useQuery<SyncStatusPayload>({
    queryKey: ['sync', 'status'],
    queryFn: () => api.get<SyncStatusPayload>('/google-sync/status'),
    refetchInterval: 15_000,
    staleTime: 10_000,
  });

  const toggleMutation = useMutation({
    mutationFn: (enabled: boolean) => api.post('/google-sync/toggle', { enabled }),
    onSuccess: (_, newEnabled) => {
      queryClient.invalidateQueries({ queryKey: ['sync', 'status'] });
      queryClient.invalidateQueries({ queryKey: ['health', 'data-status'] });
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

  const isEnabled = status?.enabled ?? true;
  const isRunning = status?.running ?? false;
  const lastSyncTime = status?.lastJob?.finished_at || status?.lastJob?.started_at;

  const handleToggleClick = () => {
    if (!canToggle) {
      toast.warning('Permission required', 'You need sync.admin permission to change Google Sheets Live Sync.');
      return;
    }
    const next = !isEnabled;
    setTargetState(next);
    setConfirmModalOpen(true);
  };

  const handleConfirm = () => {
    if (targetState !== null) {
      toggleMutation.mutate(targetState);
    }
  };

  const tooltipText = isEnabled
    ? `Google Sheets Live Sync is ON.\n${lastSyncTime ? `Last synced: ${formatDateTime(lastSyncTime)}` : 'Scheduled sync active.'}\n${canToggle ? 'Click to switch OFF.' : 'Admin permission required to toggle.'}`
    : `Google Sheets Live Sync is OFF.\nERP is operating standalone from local database.\n${canToggle ? 'Click to switch ON.' : 'Admin permission required to toggle.'}`;

  return (
    <>
      <Tooltip content={tooltipText} placement="bottom">
        <button
          type="button"
          onClick={handleToggleClick}
          disabled={isLoading || toggleMutation.isPending}
          aria-label={`Google Sheets Live Sync: ${isEnabled ? 'ON' : 'OFF'}`}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: '4px 10px',
            borderRadius: 'var(--radius-pill, 9999px)',
            border: isEnabled
              ? '1px solid rgba(16, 185, 129, 0.35)'
              : '1px solid rgba(156, 163, 175, 0.35)',
            background: isEnabled
              ? 'rgba(16, 185, 129, 0.08)'
              : 'rgba(107, 114, 128, 0.08)',
            color: 'var(--text-1)',
            cursor: canToggle ? 'pointer' : 'default',
            fontSize: 'var(--fs-12, 12px)',
            fontWeight: 500,
            transition: 'all 0.2s ease',
            outline: 'none',
            whiteSpace: 'nowrap',
          }}
          onMouseEnter={(e) => {
            if (canToggle) {
              e.currentTarget.style.filter = 'brightness(1.1)';
            }
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.filter = 'none';
          }}
        >
          {isEnabled ? (
            <Cloud size={14} style={{ color: '#10b981', flexShrink: 0 }} />
          ) : (
            <CloudOff size={14} style={{ color: 'var(--text-3, #9ca3af)', flexShrink: 0 }} />
          )}

          <span style={{ color: 'var(--text-2, #6b7280)', fontWeight: 500 }}>
            Live Sync:
          </span>

          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontWeight: 700,
              color: isEnabled ? '#10b981' : 'var(--text-3, #9ca3af)',
            }}
          >
            <span
              style={{
                width: 7,
                height: 7,
                borderRadius: '50%',
                background: isEnabled ? '#10b981' : '#9ca3af',
                boxShadow: isEnabled ? '0 0 6px #10b981' : 'none',
              }}
            />
            {isEnabled ? 'ON' : 'OFF'}
          </span>

          {isRunning && (
            <RefreshCw
              size={12}
              className="spin"
              style={{ color: '#10b981', marginLeft: 2 }}
              aria-label="Syncing now"
            />
          )}
        </button>
      </Tooltip>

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
