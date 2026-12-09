/**
 * Admin > Data Management: Enterprise Indent, PO, GRN & Inventory Reconciliation Panel.
 *
 * Provides real-time transactional line-level balance audit, discrepancy inspection,
 * linked PO breakdown, and one-click waterfall reallocation repair.
 */
import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Wrench, Search, ChevronDown, ChevronRight, Layers } from 'lucide-react';
import { api, requestWithMeta, type PageMeta } from '../../lib/api';
import { useToast } from '../../components/Toast';
import {
  Card, CardHeader, CardBody, Button, Badge, LoadingBlock, ErrorState, Input, Select
} from '../../components/ui';
import { StatStrip } from '../../components/KpiCard';
import { formatDateTime, qty } from '../../lib/format';

interface LinkedPo {
  poId: number;
  poNo: string;
  poDate: string;
  poStatus: string;
  consumedQty: number;
  supplierName: string;
}

interface ReconciliationLine {
  indentLineId: number;
  indentId: number;
  indentNo: string;
  indentDate: string;
  lineNo: number;
  itemId: number;
  itemCode: string;
  itemDescription: string;
  uom: string;
  indentQty: number;
  totalPoQty: number;
  pendingQty: number;
  lineStatus: string;
  isEligibleForPo: boolean;
  discrepancyStatus: string;
  linkedPOs: LinkedPo[];
}

export function ReconciliationPanel() {
  const qc = useQueryClient();
  const toast = useToast();
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'OPEN' | 'PARTIALLY_ORDERED' | 'FULLY_ORDERED' | 'OVER_ORDERED'>('ALL');
  const [page, setPage] = useState(1);
  const [expandedLineId, setExpandedLineId] = useState<number | null>(null);

  // 1. Fetch reconciliation report
  const report = useQuery({
    queryKey: ['admin', 'reconciliation', 'report', searchTerm, statusFilter, page],
    queryFn: () => {
      const p = new URLSearchParams();
      p.set('page', String(page));
      p.set('pageSize', '15');
      if (searchTerm.trim()) p.set('search', searchTerm.trim());
      if (statusFilter !== 'ALL') p.set('status', statusFilter);
      return requestWithMeta<ReconciliationLine[], PageMeta>(
        `/admin/reconciliation/indent-po/report?${p.toString()}`
      );
    },
  });

  // 2. Fetch PO-GRN audit
  const poGrnAudit = useQuery({
    queryKey: ['admin', 'reconciliation', 'po-grn'],
    queryFn: () => api.get<{
      totalPoLines: number;
      completedPoLines: number;
      partiallyReceivedLines: number;
      awaitingReceiptLines: number;
      overReceivedLines: number;
      unlinkedGrnLines: number;
    }>('/admin/reconciliation/po-grn/audit'),
  });

  // 3. Waterfall Repair Mutation
  const repair = useMutation({
    mutationFn: () => api.post<{
      success: boolean;
      indentsProcessed: number;
      itemGroupsReconciled: number;
      totalSourcesUpdated: number;
      totalDanglingLinesClosed: number;
      remainingOverOrderedLines: number;
      newEligibleLinesCount: number;
      message: string;
    }>('/admin/reconciliation/indent-po/repair', { dryRun: false }),
    onSuccess: (res) => {
      toast.success(res.message || 'Waterfall reconciliation completed.');
      void qc.invalidateQueries({ queryKey: ['admin', 'reconciliation'] });
      void qc.invalidateQueries({ queryKey: ['indents-eligible-lines'] });
    },
    onError: (err) => toast.fromError(err),
  });

  const lines = report.data?.data || [];
  const meta = report.data?.meta;

  return (
    <Card style={{ marginBottom: 'var(--sp-4)' }}>
      <CardHeader
        title="100% Indent, PO, GRN & Requisition Line-Level Reconciliation"
        subtitle="Authoritative transaction parity, sequential waterfall allocation, and historical discrepancy gate"
        icon={<Layers size={18} style={{ color: 'var(--brand-600)' }} />}
        actions={
          <div className="row" style={{ gap: 'var(--sp-2)' }}>
            <Button
              variant="secondary"
              size="sm"
              icon={<RefreshCw size={13} />}
              onClick={() => {
                void report.refetch();
                void poGrnAudit.refetch();
              }}
            >
              Refresh
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<Wrench size={13} />}
              loading={repair.isPending}
              onClick={() => {
                if (window.confirm('Run waterfall capacity reallocation across candidate indents? This ensures multi-line items sequentially consume PO quantities and closes dangling duplicate lines.')) {
                  repair.mutate();
                }
              }}
            >
              Run Waterfall Reallocation
            </Button>
          </div>
        }
      />
      <CardBody>
        {/* KPI Strip */}
        <div style={{ marginBottom: 'var(--sp-4)' }}>
          <StatStrip
            items={[
              { label: 'Total Audited Indent Lines', value: meta?.total != null ? String(meta.total) : '—' },
              { label: 'PO Lines Inwarded / Complete', value: poGrnAudit.data?.completedPoLines != null ? String(poGrnAudit.data.completedPoLines) : '—', tone: 'success' },
              { label: 'Partially Received PO Lines', value: poGrnAudit.data?.partiallyReceivedLines != null ? String(poGrnAudit.data.partiallyReceivedLines) : '—' },
              { label: 'Awaiting Receipt PO Lines', value: poGrnAudit.data?.awaitingReceiptLines != null ? String(poGrnAudit.data.awaitingReceiptLines) : '—' },
            ]}
          />
        </div>

        {/* Filter bar */}
        <div className="row" style={{ gap: 'var(--sp-2)', marginBottom: 'var(--sp-3)', flexWrap: 'wrap' }}>
          <div style={{ position: 'relative', flex: 1, minWidth: 260 }}>
            <Search size={14} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
            <Input
              placeholder="Search by indent no, item code, description…"
              value={searchTerm}
              onChange={(e) => {
                setSearchTerm(e.target.value);
                setPage(1);
              }}
              style={{ paddingLeft: 32 }}
            />
          </div>
          <Select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value as any);
              setPage(1);
            }}
            style={{ width: 190 }}
          >
            <option value="ALL">All Statuses</option>
            <option value="OPEN">Open (0% Ordered)</option>
            <option value="PARTIALLY_ORDERED">Partially Ordered</option>
            <option value="FULLY_ORDERED">Fully Ordered</option>
            <option value="OVER_ORDERED">Over Ordered</option>
          </Select>
        </div>

        {/* Table */}
        {report.isLoading ? (
          <LoadingBlock label="Loading reconciliation records…" height={200} />
        ) : report.error ? (
          <ErrorState error={report.error} onRetry={() => void report.refetch()} />
        ) : lines.length === 0 ? (
          <div style={{ padding: 'var(--sp-6)', textAlign: 'center', color: 'var(--text-muted)' }}>
            No indent lines match the selected reconciliation criteria.
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="table" style={{ width: '100%', fontSize: '13px' }}>
              <thead>
                <tr>
                  <th style={{ width: 30 }}></th>
                  <th>Indent No</th>
                  <th>Line</th>
                  <th>Item Code & Description</th>
                  <th style={{ textAlign: 'right' }}>Indent Qty</th>
                  <th style={{ textAlign: 'right' }}>Linked PO Qty</th>
                  <th style={{ textAlign: 'right' }}>Pending PO Qty</th>
                  <th>Balance Status</th>
                  <th>PO Eligibility</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l) => {
                  const isExpanded = expandedLineId === l.indentLineId;
                  const hasPOs = l.linkedPOs.length > 0;
                  return (
                    <>
                      <tr
                        key={l.indentLineId}
                        style={{ cursor: hasPOs ? 'pointer' : 'default' }}
                        onClick={() => hasPOs && setExpandedLineId(isExpanded ? null : l.indentLineId)}
                      >
                        <td>
                          {hasPOs && (
                            isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />
                          )}
                        </td>
                        <td>
                          <span className="cell-code" style={{ fontWeight: 600 }}>{l.indentNo}</span>
                          <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{formatDateTime(l.indentDate).slice(0, 10)}</div>
                        </td>
                        <td>#{l.lineNo}</td>
                        <td>
                          <div style={{ fontWeight: 500 }}>{l.itemCode}</div>
                          <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{l.itemDescription}</div>
                        </td>
                        <td style={{ textAlign: 'right', fontWeight: 600 }}>
                          {qty(l.indentQty)} {l.uom}
                        </td>
                        <td style={{ textAlign: 'right', color: l.totalPoQty > 0 ? 'var(--brand-700)' : 'var(--text-muted)' }}>
                          {qty(l.totalPoQty)} {l.uom}
                        </td>
                        <td style={{ textAlign: 'right', fontWeight: 600, color: l.pendingQty > 0 ? 'var(--brand-600)' : 'var(--text-muted)' }}>
                          {qty(l.pendingQty)} {l.uom}
                        </td>
                        <td>
                          {l.lineStatus === 'FULLY_ORDERED' ? (
                            <Badge tone="success">Fully Ordered</Badge>
                          ) : l.lineStatus === 'PARTIALLY_ORDERED' ? (
                            <Badge tone="warning">Partially Ordered</Badge>
                          ) : l.lineStatus === 'OPEN' ? (
                            <Badge tone="neutral">Open</Badge>
                          ) : (
                            <Badge tone="danger">{l.lineStatus}</Badge>
                          )}
                        </td>
                        <td>
                          {l.isEligibleForPo ? (
                            <Badge tone="success">Available for PO</Badge>
                          ) : (
                            <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>Excluded</span>
                          )}
                        </td>
                      </tr>
                      {isExpanded && hasPOs && (
                        <tr key={`${l.indentLineId}-sub`} style={{ background: 'var(--surface-muted)' }}>
                          <td></td>
                          <td colSpan={8} style={{ padding: 'var(--sp-2) var(--sp-3)' }}>
                            <div style={{ fontWeight: 600, fontSize: '12px', marginBottom: 6, color: 'var(--text-muted)' }}>
                              Linked Purchase Orders for Indent {l.indentNo} Line #{l.lineNo}:
                            </div>
                            <div className="stack" style={{ gap: 4 }}>
                              {l.linkedPOs.map((po) => (
                                <div key={po.poId} className="row" style={{ justifyContent: 'space-between', fontSize: '12px', padding: '4px 8px', background: 'var(--surface)', borderRadius: 4 }}>
                                  <div className="row" style={{ gap: 'var(--sp-2)' }}>
                                    <span className="cell-code" style={{ fontWeight: 600 }}>{po.poNo}</span>
                                    <span>· {po.supplierName}</span>
                                    <span style={{ color: 'var(--text-muted)' }}>({po.poStatus})</span>
                                  </div>
                                  <div style={{ fontWeight: 600 }}>
                                    {qty(po.consumedQty)} {l.uom}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </td>
                        </tr>
                      )}
                    </>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination */}
        {meta && meta.totalPages > 1 && (
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginTop: 'var(--sp-3)' }}>
            <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
              Showing Page {meta.page} of {meta.totalPages} ({meta.total} indent lines)
            </div>
            <div className="row" style={{ gap: 'var(--sp-1)' }}>
              <Button
                variant="secondary"
                size="sm"
                disabled={!meta.hasPrev}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                Previous
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={!meta.hasNext}
                onClick={() => setPage((p) => p + 1)}
              >
                Next
              </Button>
            </div>
          </div>
        )}
      </CardBody>
    </Card>
  );
}
