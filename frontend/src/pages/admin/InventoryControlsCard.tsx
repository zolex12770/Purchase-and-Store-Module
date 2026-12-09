/**
 * Settings → Inventory Controls (owner, 2026-12-01).
 *
 * "Restrict Requisition When Live Stock = 0": ON (the default) refuses a requisition line whose item
 * has zero or negative Live Available Stock; OFF allows it, subject to the normal approval workflow.
 * Only an administrator (system.admin) changes it, always with a reason; the change applies to the
 * next requisition saved or submitted, and every change is listed with who, when and why.
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ShieldCheck } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useToast } from '../../components/Toast';
import { Badge, Button, Card, CardBody, CardHeader, Field, LoadingBlock, Modal, Textarea } from '../../components/ui';
import { formatDateTime } from '../../lib/format';

interface ControlState {
  requisitionZeroStock: {
    key: string;
    enabled: boolean;
    updatedAt: string | null;
    history: Array<{ at: string; by: string | null; employeeId: string | null; enabled: boolean; reason: string | null }>;
  };
}

export function InventoryControlsCard() {
  const toast = useToast();
  const qc = useQueryClient();
  const [target, setTarget] = useState<boolean | null>(null);
  const [reason, setReason] = useState('');
  const state = useQuery({
    queryKey: ['settings', 'inventory-controls'],
    queryFn: () => api.get<ControlState>('/settings/inventory-controls'),
  });
  const change = useMutation({
    mutationFn: (v: { enabled: boolean; reason: string }) =>
      api.put<{ enabled: boolean }>('/settings/inventory-controls/requisition-zero-stock', v),
    onSuccess: (r) => {
      toast.success('Inventory control updated', `Restrict Requisition When Live Stock = 0 is now ${r.enabled ? 'ON' : 'OFF'}.`);
      setTarget(null);
      setReason('');
      void qc.invalidateQueries({ queryKey: ['settings'] });
      void qc.invalidateQueries({ queryKey: ['requisitions', 'stock-availability'] });
    },
    onError: (e) => toast.error('Not changed', e instanceof ApiError ? e.message : String(e)),
  });

  const z = state.data?.requisitionZeroStock;
  const reasonOk = true;
  return (
    <Card>
      <CardHeader
        icon={<ShieldCheck size={16} />}
        title="Inventory Controls"
        subtitle="Stock rules applied to every requisition entry point (screens, API and imports). Changes apply immediately and are audited."
      />
      <CardBody>
        {state.isLoading || !z ? <LoadingBlock label="Loading inventory controls…" /> : (
          <>
            <div className="row items-center" style={{ gap: 'var(--sp-3)', flexWrap: 'wrap' }}>
              <div className="grow" style={{ minWidth: 260 }}>
                <div className="cell-strong">Restrict Requisition When Live Stock = 0</div>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', marginTop: 2, lineHeight: 1.5 }}>
                  ON: an item whose Live Available Stock (live stock less what approved requisitions still hold) is zero or
                  less cannot be requisitioned — only those lines are refused. OFF: such requisitions are allowed, subject to
                  the normal approval workflow.
                </div>
              </div>
              <Badge tone={z.enabled ? 'success' : 'warning'}>{z.enabled ? 'ON' : 'OFF'}</Badge>
              <Button variant={z.enabled ? 'secondary' : 'primary'} size="sm" onClick={() => setTarget(!z.enabled)}>
                {z.enabled ? 'Switch OFF' : 'Switch ON'}
              </Button>
            </div>
            {z.updatedAt && (
              <div className="cell-muted" style={{ fontSize: 'var(--text-xs)', marginTop: 'var(--sp-2)' }}>
                Last changed {formatDateTime(z.updatedAt)}
              </div>
            )}
            {z.history.length > 0 && (
              <div className="table-wrap" style={{ marginTop: 'var(--sp-3)' }}>
                <table className="table table-compact">
                  <thead><tr><th>When</th><th>By</th><th>Set to</th><th>Reason</th></tr></thead>
                  <tbody>
                    {z.history.map((h, i) => (
                      <tr key={i}>
                        <td className="cell-muted">{formatDateTime(h.at)}</td>
                        <td>{h.by ?? '—'}{h.employeeId ? ` (${h.employeeId})` : ''}</td>
                        <td><Badge tone={h.enabled ? 'success' : 'warning'} plain>{h.enabled ? 'ON' : 'OFF'}</Badge></td>
                        <td style={{ whiteSpace: 'normal' }}>{h.reason ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </CardBody>
      <Modal
        open={target !== null}
        onClose={() => { setTarget(null); setReason(''); }}
        busy={change.isPending}
        title={`Switch "Restrict Requisition When Live Stock = 0" ${target ? 'ON' : 'OFF'}?`}
        subtitle={target
          ? 'Requisitions for items with zero Live Available Stock will be refused from the next save or submit.'
          : 'Requisitions for items with zero or negative Live Available Stock will be allowed again.'}
        size="md"
        footer={
          <>
            <Button variant="ghost" onClick={() => { setTarget(null); setReason(''); }}>Cancel</Button>
            <Button
              variant="primary" loading={change.isPending} disabled={!reasonOk}
              onClick={() => target !== null && change.mutate({ enabled: target, reason: reason.trim() })}
            >
              Switch {target ? 'ON' : 'OFF'}
            </Button>
          </>
        }
      >
        <Field label="Reason (optional)" hint="Optional — recorded in the audit trail when entered.">
          <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
        </Field>
      </Modal>
    </Card>
  );
}
