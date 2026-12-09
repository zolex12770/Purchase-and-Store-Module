import { useState, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Download, Printer, AlertTriangle, FileText } from 'lucide-react';
import { api, qs, downloadFile } from '../../lib/api';
import { useToast } from '../../components/Toast';
import { Button, Card, CardBody, Badge, Input, Select, LoadingBlock } from '../../components/ui';
import { qty, formatDate, count } from '../../lib/format';
import { useDebounced } from '../../components/simple';

interface JobWorkAnnexureTabProps {
  onOpenAnnexureII: (module: 'conversion' | 'fms', id: number, challanNo: string) => void;
  onOpenChallan: (module: 'conversion' | 'fms', id: number, challanNo: string) => void;
}

export function JobWorkAnnexureTab({ onOpenAnnexureII, onOpenChallan }: JobWorkAnnexureTabProps) {
  const toast = useToast();
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | 'conversion' | 'fms'>('all');
  const [overdueOnly, setOverdueOnly] = useState(false);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [page, setPage] = useState(1);
  const pageSize = 25;

  const debouncedSearch = useDebounced(search.trim(), 300);

  const queryParams = useMemo(() => ({
    page,
    pageSize,
    search: debouncedSearch || undefined,
    type: typeFilter !== 'all' ? typeFilter : undefined,
    overdueOnly: overdueOnly ? 'true' : undefined,
    fromDate: fromDate || undefined,
    toDate: toDate || undefined,
  }), [page, pageSize, debouncedSearch, typeFilter, overdueOnly, fromDate, toDate]);

  const { data: res, isLoading } = useQuery({
    queryKey: ['jw-annexure-ii', queryParams],
    queryFn: () => api.get<any>(`/job-work/annexure-ii${qs(queryParams)}`),
    staleTime: 30_000,
  });

  const annexureData = res?.data || res || {};
  const rows: any[] = annexureData.rows || [];
  const pagination = annexureData.pagination || { total: rows.length, totalPages: 1 };
  const summary = annexureData.summary || {
    totalOutward: rows.length,
    totalSentQty: 0,
    totalReceivedQty: 0,
    totalBalanceQty: 0,
    overdueCount: 0,
  };

  const handleExportCsv = async () => {
    try {
      const exportParams = qs({
        search: debouncedSearch || undefined,
        type: typeFilter !== 'all' ? typeFilter : undefined,
        overdueOnly: overdueOnly ? 'true' : undefined,
        fromDate: fromDate || undefined,
        toDate: toDate || undefined,
      });
      await downloadFile(`/job-work/export/annexure-ii${exportParams}`, `annexure-ii-register-${new Date().toISOString().slice(0, 10)}.csv`);
      toast.success('Annexure-II register CSV exported successfully');
    } catch (err) {
      toast.fromError(err, 'Failed to export Annexure-II CSV');
    }
  };

  const renderStatus = (status: string) => {
    const s = String(status || '').toUpperCase();
    if (s === 'COMPLETED' || s === 'CLOSED') return <Badge tone="success" dot>{status}</Badge>;
    if (s.includes('PARTIAL')) return <Badge tone="warning" dot>{status}</Badge>;
    return <Badge tone="neutral" dot>{status || 'Open'}</Badge>;
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* ── Statutory Summary Cards ─────────────────────────────────────── */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12 }}>
        <div style={{ padding: '12px 16px', background: 'var(--surface-sunken)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)' }}>
          <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>Total Challans</div>
          <div style={{ fontSize: 'var(--fs-18)', fontWeight: 700, color: 'var(--text-1)' }}>{count(summary.totalOutward || 0)}</div>
          <div style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)', marginTop: 2 }}>Outward job work dispatches</div>
        </div>
        <div style={{ padding: '12px 16px', background: 'var(--surface-sunken)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)' }}>
          <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>Total Dispatched</div>
          <div style={{ fontSize: 'var(--fs-18)', fontWeight: 700, color: 'var(--text-1)' }}>{qty(summary.totalSentQty || 0)}</div>
          <div style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)', marginTop: 2 }}>Gross quantity / weight</div>
        </div>
        <div style={{ padding: '12px 16px', background: 'var(--surface-sunken)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)' }}>
          <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>Total Received Back</div>
          <div style={{ fontSize: 'var(--fs-18)', fontWeight: 700, color: 'var(--text-success)' }}>{qty(summary.totalReceivedQty || 0)}</div>
          <div style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)', marginTop: 2 }}>Goods returned into store</div>
        </div>
        <div style={{ padding: '12px 16px', background: 'var(--surface-sunken)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)' }}>
          <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>Balance Outside</div>
          <div style={{ fontSize: 'var(--fs-18)', fontWeight: 700, color: Number(summary.totalBalanceQty) > 0 ? 'var(--text-warning)' : 'var(--text-3)' }}>
            {qty(summary.totalBalanceQty || 0)}
          </div>
          <div style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)', marginTop: 2 }}>Pending return from processors</div>
        </div>
        <div style={{ padding: '12px 16px', background: summary.overdueCount > 0 ? 'var(--danger-50)' : 'var(--surface-sunken)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)' }}>
          <div style={{ fontSize: 'var(--fs-12)', color: summary.overdueCount > 0 ? 'var(--danger-700)' : 'var(--text-3)' }}>Statutory Overdue</div>
          <div style={{ fontSize: 'var(--fs-18)', fontWeight: 700, color: summary.overdueCount > 0 ? 'var(--danger-700)' : 'var(--text-1)' }}>
            {count(summary.overdueCount || 0)}
          </div>
          <div style={{ fontSize: 'var(--fs-11)', color: summary.overdueCount > 0 ? 'var(--danger-700)' : 'var(--text-3)', marginTop: 2 }}>Exceeding 180 days (Rule 45)</div>
        </div>
      </div>

      {/* ── Filters & Search Bar ────────────────────────────────────────── */}
      <Card>
        <CardBody>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <div style={{ width: 220 }}>
                <Input
                  value={search}
                  onChange={(e) => { setSearch(e.target.value); setPage(1); }}
                  placeholder="Search challan, vendor, item..."
                />
              </div>
              <div style={{ width: 140 }}>
                <Select value={typeFilter} onChange={(e) => { setTypeFilter(e.target.value as any); setPage(1); }}>
                  <option value="all">All Types</option>
                  <option value="conversion">Conversion Only</option>
                  <option value="fms">Outsourced FMS</option>
                </Select>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--fs-13)', color: 'var(--text-2)' }}>
                <span>From:</span>
                <input
                  type="date"
                  className="input"
                  value={fromDate}
                  onChange={(e) => { setFromDate(e.target.value); setPage(1); }}
                  style={{ width: 135 }}
                />
                <span>To:</span>
                <input
                  type="date"
                  className="input"
                  value={toDate}
                  onChange={(e) => { setToDate(e.target.value); setPage(1); }}
                  style={{ width: 135 }}
                />
              </div>
              <Button
                variant={overdueOnly ? 'danger' : 'secondary'}
                size="sm"
                icon={<AlertTriangle size={14} />}
                onClick={() => { setOverdueOnly(!overdueOnly); setPage(1); }}
              >
                {overdueOnly ? 'Showing Overdue Only' : 'Overdue (>180 Days)'}
              </Button>
            </div>

            <div style={{ display: 'flex', gap: 8 }}>
              <Button variant="secondary" size="sm" icon={<Download size={14} />} onClick={handleExportCsv}>
                Export Annexure-II CSV
              </Button>
            </div>
          </div>
        </CardBody>
      </Card>

      {/* ── Annexure-II Register Table ───────────────────────────────────── */}
      {isLoading ? (
        <LoadingBlock />
      ) : rows.length === 0 ? (
        <Card>
          <CardBody>
            <div style={{ padding: 'var(--sp-6)', textAlign: 'center', color: 'var(--text-3)' }}>
              No statutory Annexure-II outward records match the selected filters.
            </div>
          </CardBody>
        </Card>
      ) : (
        <Card>
          <div style={{ overflowX: 'auto' }}>
            <table className="table" style={{ width: '100%', fontSize: 'var(--fs-13)' }}>
              <thead>
                <tr style={{ background: 'var(--surface-sunken)', textAlign: 'left', borderBottom: '1px solid var(--border-subtle)' }}>
                  <th style={{ padding: '10px 14px' }}>Challan No</th>
                  <th style={{ padding: '10px 14px' }}>Date</th>
                  <th style={{ padding: '10px 14px' }}>Type</th>
                  <th style={{ padding: '10px 14px' }}>Vendor / Subcontractor</th>
                  <th style={{ padding: '10px 14px' }}>Goods Sent & Description</th>
                  <th style={{ padding: '10px 14px', textAlign: 'right' }}>Sent Qty</th>
                  <th style={{ padding: '10px 14px', textAlign: 'right' }}>Received Qty</th>
                  <th style={{ padding: '10px 14px', textAlign: 'right' }}>Balance Qty</th>
                  <th style={{ padding: '10px 14px', textAlign: 'center' }}>Days Elapsed</th>
                  <th style={{ padding: '10px 14px', textAlign: 'center' }}>Status</th>
                  <th style={{ padding: '10px 14px', textAlign: 'center' }}>Statutory Docs</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r: any) => {
                  const isOverdue = r.is_overdue || (Number(r.days_elapsed) > 180 && String(r.status).toUpperCase() !== 'COMPLETED');
                  const mod = String(r.type || 'CONVERSION').toLowerCase() as 'conversion' | 'fms';

                  return (
                    <tr key={`${r.type}-${r.id}`} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                      <td style={{ padding: '10px 14px', fontFamily: 'var(--font-mono)', fontWeight: 600 }}>
                        {r.challan_no}
                      </td>
                      <td style={{ padding: '10px 14px', color: 'var(--text-2)' }}>
                        {formatDate(r.challan_date)}
                      </td>
                      <td style={{ padding: '10px 14px' }}>
                        <Badge tone={r.type === 'CONVERSION' ? 'info' : 'progress'}>
                          {r.type}
                        </Badge>
                      </td>
                      <td style={{ padding: '10px 14px' }}>
                        <div style={{ fontWeight: 600 }}>{r.vendor_name || '—'}</div>
                        {r.vendor_gstin && (
                          <div style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)', fontFamily: 'var(--font-mono)' }}>
                            GSTIN: {r.vendor_gstin}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: '10px 14px', maxWidth: 220 }} className="truncate">
                        <div>{r.item_name || '—'}</div>
                        {r.process_description && (
                          <div style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)' }}>
                            Process: {r.process_description}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: '10px 14px', textAlign: 'right', fontWeight: 600 }}>
                        {qty(r.sent_qty)} <span style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)' }}>{r.uom}</span>
                      </td>
                      <td style={{ padding: '10px 14px', textAlign: 'right', color: 'var(--text-success)' }}>
                        {qty(r.received_qty)} <span style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)' }}>{r.uom}</span>
                      </td>
                      <td style={{ padding: '10px 14px', textAlign: 'right', fontWeight: 700, color: Number(r.balance_qty) > 0 ? 'var(--text-warning)' : 'var(--text-3)' }}>
                        {qty(r.balance_qty)} <span style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)' }}>{r.uom}</span>
                      </td>
                      <td style={{ padding: '10px 14px', textAlign: 'center' }}>
                        {isOverdue ? (
                          <Badge tone="danger" dot title="Exceeds 180 statutory days limit!">
                            {r.days_elapsed} d (Overdue)
                          </Badge>
                        ) : (
                          <span style={{ color: 'var(--text-2)' }}>{r.days_elapsed} d</span>
                        )}
                      </td>
                      <td style={{ padding: '10px 14px', textAlign: 'center' }}>
                        {renderStatus(r.status)}
                      </td>
                      <td style={{ padding: '10px 14px', textAlign: 'center' }}>
                        <div style={{ display: 'flex', gap: 4, justifyContent: 'center' }}>
                          <Button
                            variant="secondary"
                            size="sm"
                            icon={<FileText size={12} />}
                            title="Print Annexure-II (Rule 45 & 55)"
                            onClick={() => onOpenAnnexureII(mod, r.id, r.challan_no)}
                          >
                            Annexure-II
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            icon={<Printer size={12} />}
                            title="Print Delivery Challan"
                            onClick={() => onOpenChallan(mod, r.id, r.challan_no)}
                          />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Footer & pagination */}
          <div style={{ padding: '12px 16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid var(--border-subtle)', fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>
            <span>Total Challans: {count(pagination.total || rows.length)}</span>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <Button variant="secondary" size="sm" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                Previous
              </Button>
              <span style={{ padding: '0 8px' }}>Page {page} of {pagination.totalPages || 1}</span>
              <Button variant="secondary" size="sm" disabled={page >= (pagination.totalPages || 1)} onClick={() => setPage((p) => p + 1)}>
                Next
              </Button>
            </div>
          </div>
        </Card>
      )}
    </div>
  );
}
