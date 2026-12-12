import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  FileSpreadsheet, RefreshCw, Eye, Layers, Award, CheckCircle2, AlertTriangle, XCircle,
} from 'lucide-react';
import { api, qs, downloadFile, type PageMeta } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { DataTable, type Column } from '../../components/DataTable';
import { StatTile } from '../../components/KpiCard';
import { Button, Badge, Modal, Input, Select, Card, CardBody } from '../../components/ui';
import { qty, formatDate, count, toShortUom } from '../../lib/format';

export interface LogbookTripRow {
  id: number;
  trip_no: number;
  grn_no: string;
  invoice_no: string;
  received_date: string | null;
  received_qty: string;
  accepted_qty: string;
  rejected_qty: string;
  hold_qty: string;
  inspection_date: string | null;
  quality_status: string;
  issue_remarks: string;
  expected_delivery_date: string | null;
  delivery_delay_days: number | null;
  otd_score_pct: string | null;
  cum_received_qty: string;
  cum_accepted_qty: string;
  pending_after_trip_qty: string;
  pending_after_trip_pct: string | null;
  qty_score_pct: string | null;
  rejected_ppm: string | null;
  rejection_pct: string | null;
  quality_score_pct: string | null;
  overall_score_pct: string | null;
  month_code: string;
  source_origin: string;
}

export interface LogbookRow {
  id: number;
  source_tag: string;
  source_origin: 'GOOGLE_SHEET' | 'ERP';
  material_type: string;
  po_no: string;
  po_date: string | null;
  inspection_date: string | null;
  supplier_name: string;
  customer_name: string;
  item_code: string;
  item_name: string;
  po_qty: string;
  uom_code: string;
  invoice_no: string;
  expected_delivery_date: string | null;
  total_qty_received_date: string | null;
  delivery_delay_days: number | null;
  otd_score_pct: string | null;
  total_received_qty: string;
  pending_qty: string;
  pending_qty_pct: string | null;
  qty_score_pct: string | null;
  rejected_rework_qty: string;
  hold_qty: string;
  acceptable_qty: string;
  rejected_ppm: string | null;
  rejection_pct: string | null;
  quality_score_pct: string | null;
  overall_score_pct: string | null;
  quality_status: string;
  issue_remarks: string;
  month_code: string;
  sheet_overall_score_pct: string | null;
  sheet_pending_raw: string | null;
  score_reconciled_diff: boolean;
  trip_count: number;
  trips: LogbookTripRow[];
}

interface LogbookResponseMeta extends PageMeta {
  totals?: {
    totalRecords: number;
    totalTrips: number;
    totalReceivedQty: number;
    totalAcceptableQty: number;
    totalRejectedQty: number;
    totalHoldQty: number;
    totalPendingQty: number;
    avgOverallScore: number | null;
    avgOtdScore: number | null;
    avgQtyScore: number | null;
    avgQualityScore: number | null;
  };
  facets?: {
    materialTypes: string[];
    qualityStatuses: string[];
    months: string[];
  };
}

function scoreTone(score: string | number | null | undefined): 'success' | 'warning' | 'danger' | 'neutral' {
  if (score === null || score === undefined || score === '') return 'neutral';
  const n = Number(score);
  if (!Number.isFinite(n)) return 'neutral';
  if (n >= 85) return 'success';
  if (n >= 60) return 'warning';
  return 'danger';
}

function statusBadge(status: string) {
  const s = (status || '').toUpperCase();
  if (s.includes('OK') || s.includes('APPROVED')) {
    return <Badge tone="success"><CheckCircle2 size={11} style={{ marginRight: 3 }} /> {status}</Badge>;
  }
  if (s.includes('REJECT')) {
    return <Badge tone="danger"><XCircle size={11} style={{ marginRight: 3 }} /> {status}</Badge>;
  }
  if (s.includes('HOLD') || s.includes('REWORK')) {
    return <Badge tone="warning"><AlertTriangle size={11} style={{ marginRight: 3 }} /> {status}</Badge>;
  }
  return <Badge tone="neutral">{status || 'Pending'}</Badge>;
}

export function InwardLogbookTab() {
  const { canAny } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();

  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [materialType, setMaterialType] = useState('ALL');
  const [qualityStatus, setQualityStatus] = useState('ALL');
  const [monthCode, setMonthCode] = useState('ALL');
  const [sourceOrigin, setSourceOrigin] = useState<'ALL' | 'ERP' | 'GOOGLE_SHEET'>('ALL');
  const [detailId, setDetailId] = useState<number | null>(null);
  const [exporting, setExporting] = useState(false);

  const queryParams = {
    page,
    pageSize: 25,
    search: search.trim() || undefined,
    materialType: materialType !== 'ALL' ? materialType : undefined,
    qualityStatus: qualityStatus !== 'ALL' ? qualityStatus : undefined,
    monthCode: monthCode !== 'ALL' ? monthCode : undefined,
    sourceOrigin: sourceOrigin !== 'ALL' ? sourceOrigin : undefined,
  };

  const { data, isLoading } = useQuery({
    queryKey: ['qc-logbook', queryParams],
    queryFn: () => api.getWithMeta<LogbookRow[], LogbookResponseMeta>(`/qc/logbook${qs(queryParams)}`),
  });

  const detailQuery = useQuery({
    queryKey: ['qc-logbook-detail', detailId],
    enabled: detailId != null,
    queryFn: () => api.get<{
      entry: LogbookRow;
      trips: LogbookTripRow[];
      poBalance: {
        po_qty: string; gross_received_qty: string; qc_accepted_qty: string;
        qc_rejected_qty: string; qc_hold_qty: string; qc_pending_qty: string;
        pending_grn_qty: string; replacement_received_qty: string;
      } | null;
    }>(`/qc/logbook/${detailId}`),
  });

  const syncMutation = useMutation({
    mutationFn: () => api.post<{
      logbookInserted: number; logbookTripsInserted: number; fmsInserted: number; message: string;
    }>('/qc/logbook/sync-sheet', {}),
    onSuccess: (res) => {
      toast.success('Sheet synchronized', res.message);
      void queryClient.invalidateQueries({ queryKey: ['qc-logbook'] });
      void queryClient.invalidateQueries({ queryKey: ['qc-fms'] });
    },
    onError: (err) => toast.fromError(err, 'Google Sheet sync failed'),
  });

  const handleExport = async () => {
    setExporting(true);
    try {
      await downloadFile(
        `/qc/logbook/export${qs({ ...queryParams, page: undefined, pageSize: undefined })}`,
        `QC-Inward-Logbook-${new Date().toISOString().slice(0, 10)}.xlsx`,
      );
      toast.success('Excel exported');
    } catch (err) {
      toast.fromError(err, 'Failed to export Logbook Excel');
    } finally {
      setExporting(false);
    }
  };

  const totals = data?.meta?.totals;
  const facets = data?.meta?.facets;

  const columns: Column<LogbookRow>[] = [
    {
      key: 'po_no',
      header: 'Tag & PO Details',
      width: '170px',
      render: (r) => (
        <div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <span className="cell-code font-medium">{r.po_no || '—'}</span>
            <Badge tone={r.source_origin === 'ERP' ? 'info' : 'neutral'}>
              {r.source_origin === 'ERP' ? 'ERP' : 'Sheet'}
            </Badge>
          </div>
          <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)', marginTop: 2 }}>
            Tag: {r.source_tag || r.id} · {r.po_date ? formatDate(r.po_date) : 'No PO Date'}
          </div>
          {r.material_type && (
            <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>{r.material_type}</div>
          )}
        </div>
      ),
    },
    {
      key: 'item',
      header: 'Supplier & Material',
      render: (r) => (
        <div>
          <span className="cell-code" style={{ fontSize: 'var(--text-xs)' }}>{r.item_code}</span>
          <div className="cell-strong">{r.item_name}</div>
          <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>
            {r.supplier_name} {r.invoice_no ? `· Inv: ${r.invoice_no}` : ''}
          </div>
        </div>
      ),
    },
    {
      key: 'po_qty',
      header: 'PO Qty',
      align: 'right',
      render: (r) => (
        <div className="num">
          <div className="cell-strong">{qty(r.po_qty)} {toShortUom(r.uom_code)}</div>
          <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>
            {r.trip_count || r.trips?.length || 0} trip(s)
          </div>
        </div>
      ),
    },
    {
      key: 'received',
      header: 'Received / Accept / Rej',
      align: 'right',
      render: (r) => (
        <div className="num" style={{ fontSize: 'var(--text-xs)' }}>
          <div>Rcvd: <strong>{qty(r.total_received_qty)}</strong></div>
          <div style={{ color: 'var(--success-600)' }}>Accept: {qty(r.acceptable_qty)}</div>
          {Number(r.rejected_rework_qty) > 0 && (
            <div style={{ color: 'var(--danger-600)' }}>Rej: {qty(r.rejected_rework_qty)}</div>
          )}
          {Number(r.hold_qty) > 0 && (
            <div style={{ color: 'var(--warning-700)' }}>Hold: {qty(r.hold_qty)}</div>
          )}
        </div>
      ),
    },
    {
      key: 'pending_qty',
      header: 'Pending PO',
      align: 'right',
      render: (r) => (
        <div className="num">
          <span className="cell-strong" style={{ color: Number(r.pending_qty) > 0 ? 'var(--warning-700)' : 'var(--success-600)' }}>
            {Number(r.pending_qty) > 0 ? qty(r.pending_qty) : 'CLOSE'}
          </span>
          {r.pending_qty_pct != null && Number(r.pending_qty) > 0 && (
            <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>{r.pending_qty_pct}%</div>
          )}
        </div>
      ),
    },
    {
      key: 'scores',
      header: 'Receipt / Cumulative Scores %',
      align: 'center',
      render: (r) => (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'center' }}>
          <div className="row" style={{ gap: 4, fontSize: 'var(--text-2xs)' }}>
            <span>OTD: <strong>{r.otd_score_pct ?? '—'}</strong></span>
            <span>·</span>
            <span>Qty: <strong>{r.qty_score_pct ?? '—'}</strong></span>
            <span>·</span>
            <span>Qual: <strong>{r.quality_score_pct ?? '—'}</strong></span>
          </div>
          <Badge tone={scoreTone(r.overall_score_pct)}>
            <Award size={11} style={{ marginRight: 3 }} />
            Overall: {r.overall_score_pct ?? '—'}%
          </Badge>
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Quality Status',
      align: 'center',
      render: (r) => (
        <div>
          {statusBadge(r.quality_status)}
          {r.month_code && (
            <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)', marginTop: 2 }}>{r.month_code}</div>
          )}
        </div>
      ),
    },
    {
      key: 'actions',
      header: 'Trips',
      align: 'right',
      locked: true,
      render: (r) => (
        <Button
          size="sm"
          variant="secondary"
          icon={<Eye size={13} />}
          onClick={() => setDetailId(r.id)}
        >
          Trips ({r.trip_count || r.trips?.length || 0})
        </Button>
      ),
    },
  ];

  const canSyncSheet = canAny('qc.approve', 'qc.adjust', 'sync.admin');

  return (
    <>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))',
          gap: 'var(--sp-3)',
          marginBottom: 'var(--sp-4)',
        }}
      >
        <StatTile label="Logbook Records" value={count(totals?.totalRecords ?? 0)} />
        <StatTile label="Total Receipt Trips" value={count(totals?.totalTrips ?? 0)} tone="info" />
        <StatTile label="Acceptable Qty" value={qty(totals?.totalAcceptableQty ?? 0)} tone="success" />
        <StatTile label="Rejected / Rework Qty" value={qty(totals?.totalRejectedQty ?? 0)} tone="danger" />
        <StatTile label="Pending PO Qty" value={qty(totals?.totalPendingQty ?? 0)} tone="warning" />
        <StatTile
          label="Avg Overall Score"
          value={totals?.avgOverallScore != null ? `${totals.avgOverallScore}%` : '—'}
          sub={totals ? `OTD ${totals.avgOtdScore ?? '—'}% · Qty ${totals.avgQtyScore ?? '—'}% · Qual ${totals.avgQualityScore ?? '—'}%` : undefined}
          tone="success"
        />
      </div>

      <Card style={{ marginBottom: 'var(--sp-4)' }}>
        <CardBody style={{ padding: 'var(--sp-3)' }}>
          <div className="row" style={{ gap: 'var(--sp-3)', flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div style={{ flex: '1 1 220px' }}>
              <label style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', display: 'block', marginBottom: 4 }}>Search PO / Item / Supplier / Invoice</label>
              <Input
                value={search}
                onChange={(e) => { setSearch(e.target.value); setPage(1); }}
                placeholder="Search PO no, item code, supplier, tag..."
              />
            </div>
            <div style={{ width: 170 }}>
              <label style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', display: 'block', marginBottom: 4 }}>Material Type</label>
              <Select value={materialType} onChange={(e) => { setMaterialType(e.target.value); setPage(1); }}>
                <option value="ALL">All Types</option>
                {(facets?.materialTypes ?? []).map((t) => <option key={t} value={t}>{t}</option>)}
              </Select>
            </div>
            <div style={{ width: 180 }}>
              <label style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', display: 'block', marginBottom: 4 }}>Quality Status</label>
              <Select value={qualityStatus} onChange={(e) => { setQualityStatus(e.target.value); setPage(1); }}>
                <option value="ALL">All Statuses</option>
                {(facets?.qualityStatuses ?? []).map((s) => <option key={s} value={s}>{s}</option>)}
              </Select>
            </div>
            <div style={{ width: 130 }}>
              <label style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', display: 'block', marginBottom: 4 }}>Month</label>
              <Select value={monthCode} onChange={(e) => { setMonthCode(e.target.value); setPage(1); }}>
                <option value="ALL">All Months</option>
                {(facets?.months ?? []).map((m) => <option key={m} value={m}>{m}</option>)}
              </Select>
            </div>
            <div style={{ width: 140 }}>
              <label style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', display: 'block', marginBottom: 4 }}>Source</label>
              <Select value={sourceOrigin} onChange={(e) => { setSourceOrigin(e.target.value as 'ALL' | 'ERP' | 'GOOGLE_SHEET'); setPage(1); }}>
                <option value="ALL">All Sources</option>
                <option value="ERP">ERP Auto-Entry</option>
                <option value="GOOGLE_SHEET">Historical Sheet</option>
              </Select>
            </div>
            <div className="row" style={{ gap: 'var(--sp-2)' }}>
              <Button
                variant="secondary"
                size="sm"
                icon={<FileSpreadsheet size={14} />}
                loading={exporting}
                onClick={handleExport}
              >
                Export Excel
              </Button>
              {canSyncSheet && (
                <Button
                  variant="primary"
                  size="sm"
                  icon={<RefreshCw size={14} />}
                  loading={syncMutation.isPending}
                  onClick={() => syncMutation.mutate()}
                >
                  Sync Historical Sheet
                </Button>
              )}
            </div>
          </div>
        </CardBody>
      </Card>

      <DataTable
        rows={data?.data ?? []}
        columns={columns}
        rowKey={(r) => r.id}
        loading={isLoading}
        meta={data?.meta}
        onPageChange={setPage}
        onRowClick={(r) => setDetailId(r.id)}
        emptyTitle="No Logbook records found"
        emptyMessage="New GRNs automatically add receipt trips here. Administrators can also click Sync Historical Sheet to import the Google Sheet archive."
      />

      <Modal
        open={detailId != null}
        onClose={() => setDetailId(null)}
        title={detailQuery.data?.entry
          ? `Receipt-Wise History · PO ${detailQuery.data.entry.po_no} (${detailQuery.data.entry.item_code})`
          : 'Loading Receipt History...'}
        size="lg"
      >
        {detailQuery.isLoading ? (
          <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-muted)' }}>Loading trips...</div>
        ) : detailQuery.data?.entry ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-4)' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 'var(--sp-2)' }}>
              <StatTile label="PO Ordered Qty" value={`${qty(detailQuery.data.entry.po_qty)} ${toShortUom(detailQuery.data.entry.uom_code)}`} />
              <StatTile label="Total Received" value={qty(detailQuery.data.entry.total_received_qty)} tone="info" />
              <StatTile label="Acceptable Qty" value={qty(detailQuery.data.entry.acceptable_qty)} tone="success" />
              <StatTile label="Rejected / Rework" value={qty(detailQuery.data.entry.rejected_rework_qty)} tone="danger" />
              <StatTile label="Hold Qty" value={qty(detailQuery.data.entry.hold_qty)} tone="warning" />
              <StatTile label="Pending PO Qty" value={qty(detailQuery.data.entry.pending_qty)} tone={Number(detailQuery.data.entry.pending_qty) > 0 ? 'warning' : 'success'} />
            </div>

            {detailQuery.data.poBalance && (
              <div style={{ padding: '10px 14px', borderRadius: 8, background: 'var(--bg-subtle)', fontSize: 'var(--text-xs)' }}>
                <strong>Live PO Reconciliation:</strong>{' '}
                Ordered {qty(detailQuery.data.poBalance.po_qty)} · Physical GRNs {qty(detailQuery.data.poBalance.gross_received_qty)} ·{' '}
                QC Accepted {qty(detailQuery.data.poBalance.qc_accepted_qty)} ·{' '}
                QC Rejected {qty(detailQuery.data.poBalance.qc_rejected_qty)} ·{' '}
                QC Hold {qty(detailQuery.data.poBalance.qc_hold_qty)} ·{' '}
                Pending PO {qty(detailQuery.data.poBalance.pending_grn_qty)}
                {Number(detailQuery.data.poBalance.replacement_received_qty) > 0
                  ? ` · Replacement Rcvd ${qty(detailQuery.data.poBalance.replacement_received_qty)}`
                  : ''}
              </div>
            )}

            <div>
              <div className="row" style={{ gap: 6, marginBottom: 8, fontWeight: 600, fontSize: 'var(--text-sm)' }}>
                <Layers size={15} />
                Individual Receipt Trips (Independent Receipt-Wise Scoring — Prior Trips Never Overwritten)
              </div>
              <div style={{ overflowX: 'auto' }}>
                <table className="table" style={{ width: '100%', fontSize: 'var(--text-xs)' }}>
                  <thead>
                    <tr>
                      <th>Trip</th>
                      <th>GRN / Invoice</th>
                      <th>Received Date</th>
                      <th style={{ textAlign: 'right' }}>Rcvd Qty</th>
                      <th style={{ textAlign: 'right' }}>Accepted</th>
                      <th style={{ textAlign: 'right' }}>Rejected</th>
                      <th style={{ textAlign: 'right' }}>Delay Days</th>
                      <th style={{ textAlign: 'right' }}>OTD %</th>
                      <th style={{ textAlign: 'right' }}>Qty %</th>
                      <th style={{ textAlign: 'right' }}>Quality %</th>
                      <th style={{ textAlign: 'right' }}>Overall %</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detailQuery.data.trips.map((t) => (
                      <tr key={t.id}>
                        <td><strong>Trip {String(t.trip_no).padStart(2, '0')}</strong></td>
                        <td>
                          <div>{t.grn_no || '—'}</div>
                          <div className="cell-muted">{t.invoice_no || '—'}</div>
                        </td>
                        <td>{t.received_date ? formatDate(t.received_date) : '—'}</td>
                        <td style={{ textAlign: 'right' }} className="num">{qty(t.received_qty)}</td>
                        <td style={{ textAlign: 'right', color: 'var(--success-600)' }} className="num">{qty(t.accepted_qty)}</td>
                        <td style={{ textAlign: 'right', color: Number(t.rejected_qty) > 0 ? 'var(--danger-600)' : undefined }} className="num">
                          {qty(t.rejected_qty)}
                        </td>
                        <td style={{ textAlign: 'right' }} className="num">{t.delivery_delay_days ?? '—'}</td>
                        <td style={{ textAlign: 'right' }} className="num"><strong>{t.otd_score_pct ?? '—'}</strong></td>
                        <td style={{ textAlign: 'right' }} className="num"><strong>{t.qty_score_pct ?? '—'}</strong></td>
                        <td style={{ textAlign: 'right' }} className="num"><strong>{t.quality_score_pct ?? '—'}</strong></td>
                        <td style={{ textAlign: 'right' }}>
                          <Badge tone={scoreTone(t.overall_score_pct)}>{t.overall_score_pct ?? '—'}%</Badge>
                        </td>
                        <td>{statusBadge(t.quality_status)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {detailQuery.data.entry.sheet_overall_score_pct != null && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                Original Google Sheet Audit Snapshot: Overall {detailQuery.data.entry.sheet_overall_score_pct}%
                {detailQuery.data.entry.sheet_pending_raw ? ` · Pending Raw: ${detailQuery.data.entry.sheet_pending_raw}` : ''}
                {detailQuery.data.entry.issue_remarks ? ` · Issue: ${detailQuery.data.entry.issue_remarks}` : ''}
              </div>
            )}
          </div>
        ) : null}
      </Modal>
    </>
  );
}
