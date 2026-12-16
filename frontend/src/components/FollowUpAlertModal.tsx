/**
 * Purchase Follow-Up Popup Alert:
 * Surfaces upcoming (<= 4 days remaining), due-today, and overdue PO deliveries
 * requiring supplier follow-up. Respects per-user acknowledgment per (target date, stage),
 * so dismissing once prevents repeat popup spam while keeping every record visible in
 * Purchase -> Follow-ups — and re-arms automatically if a revised target date nears expiry.
 */
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BellRing, CalendarClock, CheckCheck, ExternalLink } from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Badge, Button, Modal } from './ui';
import { formatDate, qty, count } from '../lib/format';

export interface FollowUpAlertRow {
  po_line_id: number;
  po_id: number;
  po_no: string;
  po_date: string;
  supplier_name: string;
  item_code: string;
  item_name: string;
  uom_code: string | null;
  pending_qty: string;
  current_target_date: string | null;
  days_remaining: number | null;
  followup_status: string;
  followup_status_label: string;
}

interface AlertsPayload {
  alerts: FollowUpAlertRow[];
  totalUnacknowledged: number;
  today: string;
}

function statusTone(status: string): 'danger' | 'warning' | 'info' | 'neutral' {
  if (status === 'OVERDUE' || status === 'DELIVERY_DUE') return 'danger';
  if (status === 'FOLLOWUP_TODAY' || status === 'DUE_FOR_FOLLOWUP') return 'warning';
  return 'info';
}

function daysText(days: number | null): string {
  if (days === null) return 'No target date';
  if (days < 0) return `${Math.abs(days)}d overdue`;
  if (days === 0) return 'Due today';
  return `${days}d remaining`;
}

export function FollowUpAlertModal() {
  const { user, can } = useAuth();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [dismissedSession, setDismissedSession] = useState(false);

  const enabled = Boolean(user) && can('po.view');

  const alertsQ = useQuery({
    queryKey: ['purchase-followups', 'alerts', user?.id ?? 0],
    queryFn: () => api.get<AlertsPayload>('/purchase-followups/alerts'),
    enabled,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });

  // Reset session dismissal if user switches accounts.
  useEffect(() => {
    setDismissedSession(false);
  }, [user?.id]);

  const ackOne = useMutation({
    mutationFn: (poLineId: number) => api.post(`/purchase-followups/${poLineId}/acknowledge`, {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['purchase-followups'] });
    },
  });

  const ackAll = useMutation({
    mutationFn: (poLineIds: number[]) => api.post('/purchase-followups/alerts/acknowledge', { poLineIds }),
    onSuccess: () => {
      setDismissedSession(true);
      void qc.invalidateQueries({ queryKey: ['purchase-followups'] });
    },
  });

  const alerts = alertsQ.data?.alerts ?? [];
  const total = alertsQ.data?.totalUnacknowledged ?? 0;
  const open = enabled && !dismissedSession && alerts.length > 0;

  if (!open) return null;

  return (
    <Modal
      open={open}
      onClose={() => setDismissedSession(true)}
      title={`Purchase Follow-Up Alerts (${count(total)} action required)`}
      size="lg"
      footer={
        <>
          <Button
            variant="ghost"
            onClick={() => setDismissedSession(true)}
          >
            Remind later
          </Button>
          <Button
            variant="secondary"
            icon={<CheckCheck size={14} />}
            loading={ackAll.isPending}
            onClick={() => ackAll.mutate(alerts.map((a) => a.po_line_id))}
          >
            Acknowledge all shown
          </Button>
          <Button
            variant="primary"
            icon={<CalendarClock size={14} />}
            onClick={() => {
              setDismissedSession(true);
              navigate('/purchase-orders/follow-ups');
            }}
          >
            Open Follow-ups Register
          </Button>
        </>
      }
    >
      <div className="row" style={{ gap: 10, padding: 'var(--sp-2) var(--sp-3)', marginBottom: 'var(--sp-3)', borderRadius: 8, background: 'var(--warning-50, #fffbeb)', border: '1px solid var(--warning-200, #fde68a)' }}>
        <BellRing size={16} style={{ color: 'var(--warning-700)', flexShrink: 0 }} />
        <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-default)' }}>
          These open PO deliveries are within the <strong>4-day supplier follow-up window</strong>, due today, or overdue.
          Acknowledge individual alerts below or open the Follow-ups register to record supplier commitments and revise target dates.
        </div>
      </div>

      <div className="table-wrap" style={{ maxHeight: '52vh' }}>
        <table className="table table-compact" style={{ width: '100%' }}>
          <thead>
            <tr>
              <th>PO No.</th>
              <th>Supplier</th>
              <th>Item</th>
              <th className="right">Pending Qty</th>
              <th>Target Delivery</th>
              <th>Days / Status</th>
              <th className="right">Action</th>
            </tr>
          </thead>
          <tbody>
            {alerts.slice(0, 15).map((a) => (
              <tr key={a.po_line_id}>
                <td>
                  <span
                    className="cell-code cell-link"
                    onClick={() => { setDismissedSession(true); navigate(`/purchase-orders/${a.po_id}`); }}
                  >
                    {a.po_no}
                  </span>
                  <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>{formatDate(a.po_date)}</div>
                </td>
                <td style={{ maxWidth: 200 }}>{a.supplier_name}</td>
                <td style={{ maxWidth: 220 }}>
                  <div className="cell-code">{a.item_code}</div>
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{a.item_name}</div>
                </td>
                <td className="right num" style={{ fontWeight: 600 }}>
                  {qty(a.pending_qty)} {a.uom_code ?? ''}
                </td>
                <td>{a.current_target_date ? formatDate(a.current_target_date) : '—'}</td>
                <td>
                  <Badge tone={statusTone(a.followup_status)}>{a.followup_status_label}</Badge>
                  <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', marginTop: 2 }}>{daysText(a.days_remaining)}</div>
                </td>
                <td className="right">
                  <div className="row" style={{ gap: 4, justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                    <Button
                      variant="ghost"
                      size="sm"
                      title="Open in Follow-ups"
                      onClick={() => {
                        setDismissedSession(true);
                        navigate(`/purchase-orders/follow-ups?poNo=${encodeURIComponent(a.po_no)}`);
                      }}
                    >
                      <ExternalLink size={12} />
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={ackOne.isPending && ackOne.variables === a.po_line_id}
                      onClick={() => ackOne.mutate(a.po_line_id)}
                    >
                      Acknowledge
                    </Button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {total > 15 && (
        <div style={{ marginTop: 'var(--sp-2)', fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
          Showing the 15 most urgent items out of {count(total)} pending follow-up alerts. Open the Follow-ups Register to view all.
        </div>
      )}
    </Modal>
  );
}
