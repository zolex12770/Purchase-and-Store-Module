import { useState, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Download, Printer } from 'lucide-react';
import { api, qs, downloadFile } from '../../lib/api';
import { useToast } from '../../components/Toast';
import { Modal, Button, Input, Badge, LoadingBlock } from '../../components/ui';
import { qty, formatDate, count } from '../../lib/format';

export interface DrilldownFilter {
  kpiKey: string;
  title: string;
  subtitle: string;
  workflowFilter?: 'all' | 'conversion' | 'fms' | 'gate-pass';
  statusFilter?: string;
  overdueOnly?: boolean;
}

interface DrilldownModalProps {
  open: boolean;
  onClose: () => void;
  filter: DrilldownFilter | null;
  onOpenDoc?: (type: 'conversion' | 'fms' | 'gate-pass', id: number, no: string) => void;
}

export function JobWorkDrilldownModal({
  open,
  onClose,
  filter,
  onOpenDoc,
}: DrilldownModalProps) {
  const toast = useToast();
  const [search, setSearch] = useState('');
  const [workflowTab, setWorkflowTab] = useState<'conversion' | 'fms' | 'gate-pass'>('conversion');
  const [page, setPage] = useState(1);
  const pageSize = 20;

  // Fetch conversion outward
  const convParams = useMemo(() => ({
    page,
    pageSize,
    search: search.trim() || undefined,
    status: filter?.statusFilter || undefined,
  }), [page, pageSize, search, filter?.statusFilter]);

  const { data: convData, isLoading: convLoading } = useQuery({
    queryKey: ['jw-drilldown-conv', convParams],
    queryFn: () => api.getWithMeta<any[], any>(`/job-work/conversion/outward${qs(convParams)}`),
    enabled: open && workflowTab === 'conversion',
  });

  // Fetch FMS outward
  const fmsParams = useMemo(() => ({
    page,
    pageSize,
    search: search.trim() || undefined,
    status: filter?.statusFilter || undefined,
  }), [page, pageSize, search, filter?.statusFilter]);

  const { data: fmsData, isLoading: fmsLoading } = useQuery({
    queryKey: ['jw-drilldown-fms', fmsParams],
    queryFn: () => api.getWithMeta<any[], any>(`/job-work/fms/outward${qs(fmsParams)}`),
    enabled: open && workflowTab === 'fms',
  });

  // Fetch Gate Pass outward
  const gpParams = useMemo(() => ({
    page,
    pageSize,
    search: search.trim() || undefined,
    status: filter?.statusFilter || undefined,
  }), [page, pageSize, search, filter?.statusFilter]);

  const { data: gpData, isLoading: gpLoading } = useQuery({
    queryKey: ['jw-drilldown-gp', gpParams],
    queryFn: () => api.getWithMeta<any[], any>(`/job-work/gate-pass/outward${qs(gpParams)}`),
    enabled: open && workflowTab === 'gate-pass',
  });

  if (!open || !filter) return null;

  const currentRows = workflowTab === 'conversion'
    ? (convData?.data ?? [])
    : workflowTab === 'fms'
    ? (fmsData?.data ?? [])
    : (gpData?.data ?? []);

  const currentLoading = workflowTab === 'conversion' ? convLoading : workflowTab === 'fms' ? fmsLoading : gpLoading;
  const currentTotal = workflowTab === 'conversion'
    ? (convData?.meta?.total ?? currentRows.length)
    : workflowTab === 'fms'
    ? (fmsData?.meta?.total ?? currentRows.length)
    : (gpData?.meta?.total ?? currentRows.length);

  const handleExportCsv = async () => {
    try {
      const type = workflowTab === 'conversion' ? 'outward' : workflowTab === 'fms' ? 'fms' : 'gate-pass';
      await downloadFile(`/job-work/export/${type}`, `job-work-${type}-drilldown.csv`);
      toast.success('CSV export started');
    } catch (err) {
      toast.fromError(err, 'Failed to export CSV');
    }
  };

  const renderBadge = (status: string) => {
    const s = String(status || '').toUpperCase();
    if (s === 'COMPLETED' || s === 'CLOSED') return <Badge tone="success" dot>{status}</Badge>;
    if (s.includes('PARTIAL')) return <Badge tone="warning" dot>{status}</Badge>;
    return <Badge tone="neutral" dot>{status || 'Open'}</Badge>;
  };

  return (
    <Modal open={open} onClose={onClose} size="xl" title={filter.title} subtitle={filter.subtitle}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {/* Sub-tab selection */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <div style={{ display: 'flex', gap: 6 }}>
            <Button
              variant={workflowTab === 'conversion' ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => { setWorkflowTab('conversion'); setPage(1); }}
            >
              Conversion & Moulding
            </Button>
            <Button
              variant={workflowTab === 'fms' ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => { setWorkflowTab('fms'); setPage(1); }}
            >
              Outsourced FMS
            </Button>
            <Button
              variant={workflowTab === 'gate-pass' ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => { setWorkflowTab('gate-pass'); setPage(1); }}
            >
              Returnable Gate Pass
            </Button>
          </div>

          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <div style={{ width: 220 }}>
              <Input
                value={search}
                onChange={(e) => { setSearch(e.target.value); setPage(1); }}
                placeholder="Search vendor, item, code..."
              />
            </div>
            <Button variant="ghost" size="sm" icon={<Download size={14} />} onClick={handleExportCsv}>
              Export CSV
            </Button>
          </div>
        </div>

        {/* Data table */}
        {currentLoading ? (
          <LoadingBlock />
        ) : currentRows.length === 0 ? (
          <div style={{ padding: 'var(--sp-6)', textAlign: 'center', color: 'var(--text-3)' }}>
            No matching records found for this criteria.
          </div>
        ) : (
          <div style={{ overflowX: 'auto', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-md)' }}>
            <table className="table" style={{ width: '100%', fontSize: 'var(--fs-13)' }}>
              <thead>
                <tr style={{ background: 'var(--surface-sunken)', textAlign: 'left' }}>
                  <th style={{ padding: '8px 12px' }}>Document #</th>
                  <th style={{ padding: '8px 12px' }}>Date</th>
                  <th style={{ padding: '8px 12px' }}>Vendor / Processor</th>
                  <th style={{ padding: '8px 12px' }}>Item / Description</th>
                  <th style={{ padding: '8px 12px', textAlign: 'right' }}>Sent Qty</th>
                  <th style={{ padding: '8px 12px', textAlign: 'right' }}>Received Qty</th>
                  <th style={{ padding: '8px 12px', textAlign: 'right' }}>Balance Qty</th>
                  <th style={{ padding: '8px 12px', textAlign: 'center' }}>Status</th>
                  <th style={{ padding: '8px 12px', textAlign: 'center' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {currentRows.map((r: any, idx: number) => {
                  const docNo = r.challan_no || r.dc_no || r.gate_pass_no || `REC-${r.id}`;
                  const docDate = r.challan_date || r.date || r.created_at;
                  const vendor = r.vendor_name || r.supplier_name || '—';
                  const item = r.item_name || r.item_description || '—';
                  const sent = r.outward_qty ?? r.weight_kg ?? r.issued_qty ?? 0;
                  const rec = r.received_qty ?? r.received_weight ?? r.inward_qty ?? 0;
                  const bal = r.balance_qty ?? r.pending_weight ?? r.pending_qty ?? 0;
                  const uom = r.uom || (workflowTab === 'fms' ? 'Kg' : 'Nos');

                  return (
                    <tr key={r.id || idx} style={{ borderTop: '1px solid var(--border-subtle)' }}>
                      <td style={{ padding: '8px 12px', fontFamily: 'var(--font-mono)', fontWeight: 600 }}>
                        {docNo}
                      </td>
                      <td style={{ padding: '8px 12px', color: 'var(--text-2)' }}>
                        {formatDate(docDate)}
                      </td>
                      <td style={{ padding: '8px 12px', fontWeight: 500 }}>
                        {vendor}
                      </td>
                      <td style={{ padding: '8px 12px', color: 'var(--text-2)', maxWidth: 220 }} className="truncate">
                        {item}
                      </td>
                      <td style={{ padding: '8px 12px', textAlign: 'right', fontWeight: 600 }}>
                        {qty(sent)} <span style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)' }}>{uom}</span>
                      </td>
                      <td style={{ padding: '8px 12px', textAlign: 'right', color: 'var(--text-success)' }}>
                        {qty(rec)} <span style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)' }}>{uom}</span>
                      </td>
                      <td style={{ padding: '8px 12px', textAlign: 'right', color: Number(bal) > 0 ? 'var(--text-warning)' : 'var(--text-3)', fontWeight: 700 }}>
                        {qty(bal)} <span style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)' }}>{uom}</span>
                      </td>
                      <td style={{ padding: '8px 12px', textAlign: 'center' }}>
                        {renderBadge(r.status)}
                      </td>
                      <td style={{ padding: '8px 12px', textAlign: 'center' }}>
                        {onOpenDoc && (
                          <Button
                            variant="ghost"
                            size="sm"
                            icon={<Printer size={13} />}
                            title="View / Print Document"
                            onClick={() => onOpenDoc(workflowTab, r.id, docNo)}
                          />
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Modal footer with pagination */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>
          <span>Total Records: {count(currentTotal)}</span>
          <div style={{ display: 'flex', gap: 6 }}>
            <Button variant="secondary" size="sm" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
              Previous
            </Button>
            <span style={{ alignSelf: 'center', padding: '0 6px' }}>Page {page}</span>
            <Button variant="secondary" size="sm" disabled={currentRows.length < pageSize} onClick={() => setPage((p) => p + 1)}>
              Next
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
