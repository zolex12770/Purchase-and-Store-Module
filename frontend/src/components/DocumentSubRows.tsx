/**
 * Document child line sub-rows for the Universal Smart Work Queue.
 *
 * Renders on-demand inline expandable details for POs, GRNs, Indents, and Requisitions
 * directly within the DataTable work queue, without navigating away or losing context.
 */
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ExternalLink, Truck, ShoppingCart, FileText } from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Button, StatusBadge, Badge, LoadingBlock, ErrorState, EmptyState } from './ui';
import { ReceiptBadge } from './simple';
import { money, qty, text } from '../lib/format';

interface PoLineData {
  po_line_id: number;
  line_no: number;
  item_code: string;
  item_description: string;
  item_specification?: string | null;
  uom_code?: string | null;
  po_qty: string | number;
  received_qty: string | number;
  open_pending_qty: string | number;
  rate: string | number;
  amount: string | number;
  line_status: string;
  sources?: { indentNo?: string }[];
}

interface PoDetailResponse {
  header: Record<string, unknown>;
  lines: PoLineData[];
  sourceIndents?: { indentNo: string }[];
}

export function PoSubRow({ poId }: { poId: number }) {
  const navigate = useNavigate();
  const { can } = useAuth();

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['po-sub-row', poId],
    queryFn: () => api.get<PoDetailResponse>(`/purchase-orders/${poId}`),
    staleTime: 30_000,
  });

  if (isLoading) {
    return (
      <div style={{ padding: 'var(--space-3) var(--space-4)' }}>
        <LoadingBlock label="Loading order lines…" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div style={{ padding: 'var(--space-3) var(--space-4)' }}>
        <ErrorState error={error ?? new Error('Failed to load')} onRetry={() => void refetch()} />
      </div>
    );
  }

  const raw = data as unknown as Record<string, unknown>;
  const header = ((raw?.header ?? raw) ?? {}) as Record<string, unknown>;
  const lines = (data?.lines as PoLineData[] | undefined) ?? [];
  const sourceIndents = (data?.sourceIndents as { indentNo: string }[] | undefined) ?? [];
  const hasPending = lines.some((l) => Number(l.open_pending_qty ?? 0) > 0);
  const indents = (sourceIndents ?? []).map((s) => s.indentNo).filter(Boolean).join(', ');

  return (
    <div style={{ padding: 'var(--space-3) var(--space-4)', background: 'var(--surface-sunken)', borderTop: '1px solid var(--border-subtle)', borderBottom: '1px solid var(--border)' }}>
      {/* Action / Context Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 'var(--space-2)', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
          <FileText size={14} style={{ color: 'var(--text-faint)' }} />
          <span>
            <strong>{header.supplier_name as string}</strong>
            {header.po_type_name ? ` · ${header.po_type_name as string}` : ''}
            {indents ? ` · Indent(s): ${indents}` : ''}
            {header.payment_terms ? ` · Terms: ${header.payment_terms as string}` : ''}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Button
            variant="ghost"
            size="sm"
            icon={<ExternalLink size={13} />}
            onClick={(e) => { e.stopPropagation(); navigate(`/purchase-orders/${poId}`); }}
          >
            Open Order
          </Button>
          {can('grn.create') && hasPending && (
            <Button
              variant="primary"
              size="sm"
              icon={<Truck size={14} />}
              onClick={(e) => { e.stopPropagation(); navigate(`/grn/new?poId=${poId}`); }}
            >
              Receive Material
            </Button>
          )}
        </div>
      </div>

      {/* Child Items Table */}
      {lines.length === 0 ? (
        <EmptyState title="No line items found on this order." />
      ) : (
        <div style={{ maxHeight: 320, overflowY: 'auto', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', background: 'var(--surface-1)' }}>
          <table className="table table-compact" style={{ width: '100%', marginBottom: 0 }}>
            <thead>
              <tr>
                <th style={{ width: 34 }}>#</th>
                <th>Item</th>
                <th className="right">Ordered</th>
                <th className="right">Received</th>
                <th className="right">Pending GRN</th>
                <th className="right">Rate</th>
                <th className="right">Amount</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l, idx) => {
                const isPending = Number(l.open_pending_qty ?? 0) > 0;
                return (
                  <tr key={l.po_line_id ?? idx}>
                    <td className="cell-muted num">{idx + 1}</td>
                    <td>
                      <div className="cell-code">{l.item_code}</div>
                      <div style={{ fontWeight: 600 }}>{l.item_description}</div>
                      {l.item_specification && (
                        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{l.item_specification}</div>
                      )}
                    </td>
                    <td className="right num">{qty(l.po_qty)} {text(l.uom_code)}</td>
                    <td className="right num" style={{ color: 'var(--text-muted)' }}>{qty(l.received_qty)}</td>
                    <td className="right num" style={{ fontWeight: 700, color: isPending ? 'var(--warning-700)' : 'var(--text-muted)' }}>
                      {qty(l.open_pending_qty)} {text(l.uom_code)}
                    </td>
                    <td className="right num">{money(l.rate, 2)}</td>
                    <td className="right num cell-strong">{money(l.amount)}</td>
                    <td>
                      <ReceiptBadge status={l.line_status} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

interface GrnLineData {
  id: number;
  line_no: number;
  item_code: string;
  item_description: string;
  item_specification?: string | null;
  uom_code?: string | null;
  grn_qty: string | number;
  accepted_qty?: string | number | null;
  rejected_qty?: string | number | null;
  receipt_location?: string | null;
  po_no?: string | null;
  qc_inspection_status?: string | null;
}

interface GrnDetailResponse {
  header: Record<string, unknown>;
  lines: GrnLineData[];
}

export function GrnSubRow({ grnId }: { grnId: number }) {
  const navigate = useNavigate();

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['grn-sub-row', grnId],
    queryFn: () => api.get<GrnDetailResponse>(`/grn/${grnId}`),
    staleTime: 30_000,
  });

  if (isLoading) {
    return (
      <div style={{ padding: 'var(--space-3) var(--space-4)' }}>
        <LoadingBlock label="Loading receipt lines…" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div style={{ padding: 'var(--space-3) var(--space-4)' }}>
        <ErrorState error={error ?? new Error('Failed to load')} onRetry={() => void refetch()} />
      </div>
    );
  }

  const raw = data as unknown as Record<string, unknown>;
  const header = ((raw?.header ?? raw) ?? {}) as Record<string, unknown>;
  const lines = (data?.lines as GrnLineData[] | undefined) ?? [];

  return (
    <div style={{ padding: 'var(--space-3) var(--space-4)', background: 'var(--surface-sunken)', borderTop: '1px solid var(--border-subtle)', borderBottom: '1px solid var(--border)' }}>
      {/* Action / Context Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 'var(--space-2)', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
          <FileText size={14} style={{ color: 'var(--text-faint)' }} />
          <span>
            <strong>{header.supplier_name as string}</strong>
            {header.po_no ? ` · PO: ${header.po_no as string}` : ''}
            {header.invoice_no ? ` · Invoice: ${header.invoice_no as string}` : ''}
            {header.challan_no ? ` · Challan: ${header.challan_no as string}` : ''}
            {header.received_by_name ? ` · Receiver: ${header.received_by_name as string}` : ''}
          </span>
        </div>
        <div>
          <Button
            variant="ghost"
            size="sm"
            icon={<ExternalLink size={13} />}
            onClick={(e) => { e.stopPropagation(); navigate(`/grn/${grnId}`); }}
          >
            Open GRN
          </Button>
        </div>
      </div>

      {/* Child Items Table */}
      {lines.length === 0 ? (
        <EmptyState title="No items found on this receipt." />
      ) : (
        <div style={{ maxHeight: 320, overflowY: 'auto', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', background: 'var(--surface-1)' }}>
          <table className="table table-compact" style={{ width: '100%', marginBottom: 0 }}>
            <thead>
              <tr>
                <th style={{ width: 34 }}>#</th>
                <th>Item</th>
                {lines.some((l) => l.po_no) && <th>PO Ref</th>}
                <th className="right">Received Qty</th>
                <th className="right">Accepted Qty</th>
                <th className="right">Rejected Qty</th>
                <th>Location</th>
                <th>QC / Status</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l, idx) => (
                <tr key={l.id ?? idx}>
                  <td className="cell-muted num">{idx + 1}</td>
                  <td>
                    <div className="cell-code">{l.item_code}</div>
                    <div style={{ fontWeight: 600 }}>{l.item_description}</div>
                    {l.item_specification && (
                      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{l.item_specification}</div>
                    )}
                  </td>
                  {lines.some((line) => line.po_no) && (
                    <td><span className="cell-code">{l.po_no ?? '—'}</span></td>
                  )}
                  <td className="right num cell-strong">{qty(l.grn_qty)} {text(l.uom_code)}</td>
                  <td className="right num" style={{ color: 'var(--success-700)' }}>
                    {l.accepted_qty != null ? qty(l.accepted_qty) : '—'}
                  </td>
                  <td className="right num" style={{ color: Number(l.rejected_qty ?? 0) > 0 ? 'var(--danger-600)' : 'var(--text-muted)' }}>
                    {l.rejected_qty != null ? qty(l.rejected_qty) : '—'}
                  </td>
                  <td><span className="cell-muted">{l.receipt_location || '—'}</span></td>
                  <td>
                    {l.qc_inspection_status ? (
                      <StatusBadge status={l.qc_inspection_status} plain />
                    ) : (
                      <Badge tone="success" plain>Accepted</Badge>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

interface IndentLineData {
  indent_line_id: number;
  item_code: string;
  item_description: string;
  item_specification?: string | null;
  uom_code?: string | null;
  indent_qty: string | number;
  ordered_qty: string | number;
  pending_qty: string | number;
  department_name?: string | null;
  cost_centre_name?: string | null;
  line_status?: string | null;
}

export function IndentSubRow({ indentId }: { indentId: number }) {
  const navigate = useNavigate();
  const { can } = useAuth();

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['indent-sub-row', indentId],
    queryFn: () => api.get<Record<string, unknown>>(`/indents/${indentId}`),
    staleTime: 30_000,
  });

  if (isLoading) {
    return (
      <div style={{ padding: 'var(--space-3) var(--space-4)' }}>
        <LoadingBlock label="Loading indent lines…" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div style={{ padding: 'var(--space-3) var(--space-4)' }}>
        <ErrorState error={error ?? new Error('Failed to load')} onRetry={() => void refetch()} />
      </div>
    );
  }

  const lines = (data.lines as IndentLineData[] | undefined) ?? [];
  const hasPending = lines.some((l) => Number(l.pending_qty ?? 0) > 0);
  const isApproved = data.status === 'APPROVED';

  return (
    <div style={{ padding: 'var(--space-3) var(--space-4)', background: 'var(--surface-sunken)', borderTop: '1px solid var(--border-subtle)', borderBottom: '1px solid var(--border)' }}>
      {/* Action / Context Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 'var(--space-2)', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
          <FileText size={14} style={{ color: 'var(--text-faint)' }} />
          <span>
            <strong>{data.department_name as string || 'General'}</strong>
            {data.cost_centre_name ? ` · ${data.cost_centre_name as string}` : ''}
            {data.requested_by_name ? ` · Raised by: ${data.requested_by_name as string}` : ''}
            {data.suggested_supplier_name ? ` · Supplier: ${data.suggested_supplier_name as string}` : ''}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Button
            variant="ghost"
            size="sm"
            icon={<ExternalLink size={13} />}
            onClick={(e) => { e.stopPropagation(); navigate(`/indents/${indentId}`); }}
          >
            Open Indent
          </Button>
          {can('po.create') && isApproved && hasPending && (
            <Button
              variant="primary"
              size="sm"
              icon={<ShoppingCart size={14} />}
              onClick={(e) => { e.stopPropagation(); navigate(`/purchase-orders/new?indentId=${indentId}`); }}
            >
              Create PO
            </Button>
          )}
        </div>
      </div>

      {/* Child Items Table */}
      {lines.length === 0 ? (
        <EmptyState title="No items found on this indent." />
      ) : (
        <div style={{ maxHeight: 320, overflowY: 'auto', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', background: 'var(--surface-1)' }}>
          <table className="table table-compact" style={{ width: '100%', marginBottom: 0 }}>
            <thead>
              <tr>
                <th style={{ width: 34 }}>#</th>
                <th>Item</th>
                <th>Department / CC</th>
                <th className="right">Indent Qty</th>
                <th className="right">Ordered Qty</th>
                <th className="right">Waiting to Order</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l, idx) => {
                const isPending = Number(l.pending_qty ?? 0) > 0;
                return (
                  <tr key={l.indent_line_id ?? idx}>
                    <td className="cell-muted num">{idx + 1}</td>
                    <td>
                      <div className="cell-code">{l.item_code}</div>
                      <div style={{ fontWeight: 600 }}>{l.item_description}</div>
                      {l.item_specification && (
                        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{l.item_specification}</div>
                      )}
                    </td>
                    <td style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                      {[l.department_name, l.cost_centre_name].filter(Boolean).join(' · ') || '—'}
                    </td>
                    <td className="right num">{qty(l.indent_qty)} {text(l.uom_code)}</td>
                    <td className="right num" style={{ color: 'var(--text-muted)' }}>{qty(l.ordered_qty)}</td>
                    <td className="right num" style={{ fontWeight: 700, color: isPending ? 'var(--warning-700)' : 'var(--text-muted)' }}>
                      {qty(l.pending_qty)} {text(l.uom_code)}
                    </td>
                    <td>
                      <StatusBadge status={Number(l.ordered_qty) > 0 ? 'PARTIALLY_ORDERED' : 'NOT_ORDERED'} plain />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

interface RequisitionLineData {
  requisition_line_id: number;
  item_code: string;
  item_description: string;
  uom_code?: string | null;
  requested_qty: string | number;
  issued_qty: string | number;
  pending_qty: string | number;
  available_stock?: string | null;
  line_status: string;
}

export function RequisitionSubRow({ requisitionId }: { requisitionId: number }) {
  const navigate = useNavigate();

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['requisition-sub-row', requisitionId],
    queryFn: () => api.get<Record<string, unknown>>(`/requisitions/${requisitionId}`),
    staleTime: 30_000,
  });

  if (isLoading) {
    return (
      <div style={{ padding: 'var(--space-3) var(--space-4)' }}>
        <LoadingBlock label="Loading requisition lines…" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div style={{ padding: 'var(--space-3) var(--space-4)' }}>
        <ErrorState error={error ?? new Error('Failed to load')} onRetry={() => void refetch()} />
      </div>
    );
  }

  const lines = (data.lines as RequisitionLineData[] | undefined) ?? [];

  return (
    <div style={{ padding: 'var(--space-3) var(--space-4)', background: 'var(--surface-sunken)', borderTop: '1px solid var(--border-subtle)', borderBottom: '1px solid var(--border)' }}>
      {/* Action / Context Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 'var(--space-2)', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
          <FileText size={14} style={{ color: 'var(--text-faint)' }} />
          <span>
            <strong>{data.department_name as string || 'General'}</strong>
            {data.requester_name ? ` · Requester: ${data.requester_name as string}` : ''}
            {data.hod_name ? ` · HOD: ${data.hod_name as string}` : ''}
            {data.machine_name ? ` · Machine: ${data.machine_name as string}` : ''}
          </span>
        </div>
        <div>
          <Button
            variant="ghost"
            size="sm"
            icon={<ExternalLink size={13} />}
            onClick={(e) => { e.stopPropagation(); navigate(`/requisitions/${requisitionId}`); }}
          >
            Open Requisition
          </Button>
        </div>
      </div>

      {/* Child Items Table */}
      {lines.length === 0 ? (
        <EmptyState title="No items found on this requisition." />
      ) : (
        <div style={{ maxHeight: 320, overflowY: 'auto', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', background: 'var(--surface-1)' }}>
          <table className="table table-compact" style={{ width: '100%', marginBottom: 0 }}>
            <thead>
              <tr>
                <th style={{ width: 34 }}>#</th>
                <th>Item</th>
                <th className="right">Available Stock</th>
                <th className="right">Requested</th>
                <th className="right">Issued</th>
                <th className="right">Pending Issue</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l, idx) => {
                const isPending = Number(l.pending_qty ?? 0) > 0;
                return (
                  <tr key={l.requisition_line_id ?? idx}>
                    <td className="cell-muted num">{idx + 1}</td>
                    <td>
                      <div className="cell-code">{l.item_code}</div>
                      <div style={{ fontWeight: 600 }}>{l.item_description}</div>
                    </td>
                    <td className="right num" style={{ color: 'var(--text-muted)' }}>
                      {l.available_stock != null ? qty(l.available_stock) : '—'}
                    </td>
                    <td className="right num">{qty(l.requested_qty)} {text(l.uom_code)}</td>
                    <td className="right num" style={{ color: 'var(--text-muted)' }}>{qty(l.issued_qty)}</td>
                    <td className="right num" style={{ fontWeight: 700, color: isPending ? 'var(--warning-700)' : 'var(--text-muted)' }}>
                      {qty(l.pending_qty)} {text(l.uom_code)}
                    </td>
                    <td>
                      <StatusBadge status={l.line_status} plain />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
