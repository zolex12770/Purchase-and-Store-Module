/**
 * GRN — Pending Receipt ("Material Pending to Receive").
 *
 * Every PO line still awaiting receipt — the exact same authoritative data the
 * item list inside Receive Material uses (GET /grn/po-items) — shown purchase
 * order by purchase order, each with ONE obvious action: Receive Material.
 *
 * That action opens Receive Material with the PO's pending items already
 * ticked. The supplier-consistency and quantity rules are enforced there and on
 * the server; this page only decides where the user starts.
 */
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { PackageSearch, Truck, ExternalLink, ChevronDown, ChevronRight, ChevronsUpDown, Download } from 'lucide-react';
import { api, qs } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useDownload } from '../../lib/useDownload';
import { useFilters } from '../../lib/useFilters';
import { PageHeader } from '../../layout/AppShell';
import { FilterBar } from '../../components/FilterBar';
import {
  Button, Card, LoadingBlock, EmptyState, ErrorState,
} from '../../components/ui';
import { StatTile, StatGrid } from '../../components/KpiCard';
import { HelpStrip, ReceiptBadge } from '../../components/simple';
import { groupRows } from '../../lib/pickSelection';
import { qty, money, formatDate, text, count } from '../../lib/format';
import { type UomTotalRow } from '../../lib/uomFormat';
import { useLookups } from '../../lib/masters';

/** GET /grn/po-items/totals: the list's figures over every matching line. */
interface PendingTotals {
  po_count: number;
  line_count: number;
  pending_qty: string;
  pending_value: string;
  pending_gst_value?: string;
  pending_total_value?: string;
  supplier_count: number;
  overdue_line_count?: number;
  by_uom?: UomTotalRow[];
}

interface PendingLine {
  po_line_id: number;
  po_id: number;
  po_no: string;
  po_date: string;
  supplier_id: number;
  supplier_name: string;
  po_type_name: string | null;
  item_code: string;
  item_description: string;
  item_specification: string | null;
  uom_code: string | null;
  po_qty: string;
  received_qty: string;
  pending_grn_qty: string;
  open_pending_qty?: string;
  open_pending_amount?: string;
  open_pending_gst_amount?: string;
  open_pending_total_amount?: string;
  final_rate?: string;
  gst_pct?: string;
  amount: string;
  line_status: string;
  indent_no: string | null;
  age_days: number;
}

export default function GrnPending() {
  const navigate = useNavigate();
  const { can } = useAuth();
  const download = useDownload();
  const { filters, setFilters, clearFilters, activeCount } = useFilters();
  const { data: lookups } = useLookups();
  const uomScope = { filters, lookups };

  const query = qs({
    search: filters.search,
    supplierId: filters.supplierId,
    poTypeId: filters.poTypeId,
    departmentId: filters.departmentId,
    costCentreId: filters.costCentreId,
    itemId: filters.itemId,
    uomId: filters.uomId,
    overdue: filters.overdue,
    userId: filters.userId,
    hodId: filters.hodId,
    dateFrom: filters.dateFrom,
    dateTo: filters.dateTo,
    // Owner, 2-Dec (common filters): PO number, item code / description.
    docNo: filters.docNo,
    itemText: filters.itemText,
    sortBy: filters.sortBy,
    sortDir: filters.sortDir,
    view: 'pending',
    limit: 5000,
  });
  const exportParams = qs({
    search: filters.search,
    supplierId: filters.supplierId,
    poTypeId: filters.poTypeId,
    departmentId: filters.departmentId,
    costCentreId: filters.costCentreId,
    itemId: filters.itemId,
    uomId: filters.uomId,
    overdue: filters.overdue,
    userId: filters.userId,
    hodId: filters.hodId,
    dateFrom: filters.dateFrom,
    dateTo: filters.dateTo,
    docNo: filters.docNo,
    itemText: filters.itemText,
    fy: filters.fy,
    view: 'pending',
    pendingOnly: 'true',
  });

  const list = useQuery({
    queryKey: ['grn-po-items-pending', query],
    queryFn: () => api.get<PendingLine[]>(`/grn/po-items${query}`),
    staleTime: 0,
  });

  // p12 (owner: correct Pending GRN everywhere): the tiles count EVERY matching line (the list shows at most 500).
  const totals = useQuery({
    queryKey: ['grn-po-items-pending', 'totals', query],
    queryFn: () => api.get<PendingTotals>(`/grn/po-items/totals${query}`),
    staleTime: 0,
  });

  const rows = list.data ?? [];
  const groups = useMemo(() => groupRows(rows, (r) => r.po_id), [rows]);
  const t = totals.data;
  const tile = (v: string | undefined) => (v ?? (totals.isError ? '—' : '…'));

  // Collapsible state: expanded PO groups
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const allExpanded = groups.length > 0 && groups.every((g) => expanded.has(g.key));

  const toggleGroup = (key: number) => setExpanded((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const toggleAll = () => setExpanded(
    allExpanded ? new Set() : new Set(groups.map((g) => g.key)),
  );

  const receive = (poId: number) => navigate(`/grn/new?poId=${poId}`);

  return (
    <>
      <PageHeader
        title="Material Pending to Receive"
        subtitle="Purchase orders where material has not fully come yet"
        breadcrumbs={[{ label: 'GRN', to: '/grn' }, { label: 'Pending' }]}
        actions={
          <div className="row" style={{ gap: 8 }}>
            {can('po.export') && (
              <>
                <Button variant="secondary" size="sm" icon={<Download size={14} />}
                        onClick={() => void download(`/io/export/po-lines?format=xlsx${exportParams.replace('?', '&')}`, 'material-pending-to-receive.xlsx')}>
                  Export Excel
                </Button>
                <Button variant="secondary" size="sm" icon={<Download size={14} />}
                        onClick={() => void download(`/io/export/po-lines?format=csv${exportParams.replace('?', '&')}`, 'material-pending-to-receive.csv')}>
                  Export CSV
                </Button>
              </>
            )}
            {can('grn.create') && (
              <Button variant="primary" size="sm" icon={<Truck size={14} />} onClick={() => navigate('/grn/new')}>
                Receive Material
              </Button>
            )}
          </div>
        }
      />

      <HelpStrip>
        When material comes, find its purchase order below and press <strong>Receive Material</strong>.
        Its pending items will be ready for you — you only enter the quantity that actually came.
      </HelpStrip>

      <StatGrid min={180}>
        <StatTile label="Purchase orders pending" value={tile(t && String(t.po_count))} tone={t && t.po_count > 0 ? 'warning' : undefined} />
        <StatTile label="Items pending" value={tile(t && String(t.line_count))} />
        <StatTile
          label="Pending quantity"
          value={t ? qty(Number(t.pending_qty)) : tile(undefined)}
          uomRows={t?.by_uom}
          uomMeasure="pendingQty"
          uomScope={uomScope}
          tone={t && Number(t.pending_qty) > 0 ? 'warning' : 'default'}
          loading={!t}
        />
        <StatTile
          label="Pending value"
          value={tile(t && money(Number(t.pending_value)))}
          sub={t?.pending_total_value ? `Incl. GST: ${money(Number(t.pending_total_value))}` : undefined}
        />
        <StatTile label="Suppliers" value={tile(t && String(t.supplier_count))} />
      </StatGrid>

      <FilterBar
        filters={filters} setFilters={setFilters} clearFilters={clearFilters} activeCount={activeCount}
        show={['dateRange', 'docNo', 'itemText', 'user', 'hod', 'department', 'costCentre', 'supplier', 'poType', 'item', 'uom']}
        labels={{ docNo: 'PO no' }}
        primary={['docNo', 'supplier']}
        toggles={[{ param: 'overdue', label: 'Overdue only', title: 'Pending PO lines whose due date has passed' }]}
        search={{
          value: filters.search as string | undefined,
          onChange: (v) => setFilters({ search: v }),
          placeholder: 'Search PO no, supplier, item…',
          width: 240,
        }}
        sort={{
          options: [
            { value: 'poDate', label: 'PO Date' },
            { value: 'poNo', label: 'PO No' },
            { value: 'supplierName', label: 'Supplier' },
            { value: 'itemCode', label: 'Item Code' },
            { value: 'pendingQty', label: 'Pending Qty' },
            { value: 'ageDays', label: 'Age (days)' },
          ],
          sortBy: filters.sortBy as string | undefined,
          sortDir: filters.sortDir as 'asc' | 'desc' | undefined,
          onChange: (sortBy, sortDir) => setFilters({ sortBy, sortDir }),
        }}
      />

      <Card>
        {list.isLoading ? (
          <LoadingBlock height={260} label="Loading pending purchase orders…" />
        ) : list.error ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        ) : rows.length === 0 ? (
          <EmptyState
            icon={<PackageSearch />}
            title={activeCount > 0 ? 'Nothing matches' : 'Nothing is pending'}
            message={activeCount > 0
              ? 'Try a different PO number, supplier or item, or clear the filters.'
              : 'Every issued purchase order has been fully received.'}
          />
        ) : (
          <>
            {/* Expand All / Collapse All toolbar */}
            <div style={{ display: 'flex', justifyContent: 'flex-end', padding: 'var(--sp-2) var(--sp-4)', borderBottom: '1px solid var(--border-subtle)' }}>
              <Button variant="ghost" size="sm" icon={<ChevronsUpDown size={14} />} onClick={toggleAll}>
                {allExpanded ? 'Collapse all' : 'Expand all'}
              </Button>
            </div>

            <div style={{ padding: 'var(--sp-2) 0' }}>
              {groups.map((g) => {
                const head = g.rows[0]!;
                const isOpen = expanded.has(g.key);
                const groupPendingQty = g.rows.reduce((s, r) => s + Number(r.pending_grn_qty), 0);
                return (
                  <div key={g.key} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                    {/* Collapsible PO header card */}
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => toggleGroup(g.key)}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleGroup(g.key); } }}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 'var(--sp-3)',
                        padding: 'var(--sp-3) var(--sp-4)', cursor: 'pointer',
                        background: isOpen ? 'var(--bg-inset)' : 'transparent',
                        transition: 'background 0.15s',
                      }}
                    >
                      {isOpen
                        ? <ChevronDown size={16} style={{ color: 'var(--ink-400)', flexShrink: 0 }} />
                        : <ChevronRight size={16} style={{ color: 'var(--ink-400)', flexShrink: 0 }} />
                      }
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                          <span className="cell-code" style={{ fontSize: 'var(--text-md)' }}>{head.po_no}</span>
                          <span style={{ fontWeight: 400, color: 'var(--text-muted)', fontSize: 'var(--text-sm)' }}>
                            {formatDate(head.po_date)} · {head.age_days} day(s) ago · {head.supplier_name}
                            {head.po_type_name ? ` · ${head.po_type_name}` : ''}
                          </span>
                        </div>
                        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', marginTop: 2 }}>
                          {count(g.rows.length)} item(s) · <span style={{ fontWeight: 700, color: 'var(--warning-700)' }}>{qty(groupPendingQty)}</span> pending
                        </div>
                      </div>
                      <div className="row" style={{ gap: 6, flexShrink: 0, flexWrap: 'wrap' }} onClick={(e) => e.stopPropagation()}>
                        <Button variant="ghost" size="sm" icon={<ExternalLink size={13} />}
                                onClick={() => navigate(`/purchase-orders/${head.po_id}`)}>
                          Open PO
                        </Button>
                        {can('grn.create') && (
                          <Button variant="primary" size="sm" icon={<Truck size={15} />} onClick={() => receive(head.po_id)}>
                            Receive Material
                          </Button>
                        )}
                      </div>
                    </div>

                    {/* Expanded item details */}
                    {isOpen && (
                      <div style={{ padding: '0 var(--sp-4) var(--sp-3)', paddingLeft: 'calc(var(--sp-4) + 28px)' }}>
                        <div className="table-wrap" style={{ maxHeight: '55vh' }}>
                          <table className="table table-compact" style={{ width: '100%' }}>
                          <thead>
                            <tr>
                              <th>Item</th>
                              <th className="right">Ordered</th>
                              <th className="right">Already received</th>
                              <th className="right">Pending to receive</th>
                              <th className="right">Pending value</th>
                              <th>Status</th>
                            </tr>
                          </thead>
                          <tbody>
                            {g.rows.map((r) => (
                              <tr key={r.po_line_id}>
                                <td>
                                  <div className="cell-code">{r.item_code}</div>
                                  <div style={{ fontWeight: 600 }}>{r.item_description}</div>
                                  {r.indent_no && (
                                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>Indent {r.indent_no}</div>
                                  )}
                                </td>
                                <td className="right num">{qty(r.po_qty)} {text(r.uom_code)}</td>
                                <td className="right num" style={{ color: 'var(--text-muted)' }}>{qty(r.received_qty)}</td>
                                <td className="right num" style={{ fontWeight: 700, color: 'var(--warning-700)' }}>
                                  {qty(r.pending_grn_qty)} {text(r.uom_code)}
                                </td>
                                <td className="right num">
                                  <div>{money(Number(r.open_pending_amount ?? 0))}</div>
                                  {Number(r.open_pending_gst_amount ?? 0) > 0 && (
                                    <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>
                                      Incl. GST: {money(Number(r.open_pending_total_amount ?? 0))}
                                    </div>
                                  )}
                                </td>
                                <td><ReceiptBadge status={r.line_status} /></td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}
        {rows.length >= 5000 && (
          <div style={{ padding: 'var(--sp-3) var(--sp-4)', fontSize: 'var(--text-sm)', color: 'var(--text-muted)', borderTop: '1px solid var(--border-subtle)' }}>
            Showing the first {count(5000)} pending items on screen. Use Export Excel/CSV above for all rows, or narrow the filters (PO no, item, supplier).
          </div>
        )}
      </Card>
    </>
  );
}
