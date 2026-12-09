/**
 * URS register: /urs (owner directive 5-Dec-2026 "URS verification UI").
 *
 * Every SAVED URS (real records from urs_forms, newest change first) with what the owner verifies: the indent or
 * Direct-PO reference, the machine and its department, Supplier 1 / Supplier 2 rates, the final supplier and rate,
 * the purpose ticks, the purchase type, the HOD approval of the indent line (the existing ERP approval), the print
 * count and the Purchase FMS write-back of columns L / M. Below them, the ERP lines that still need a URS (a new item
 * on a draft / pending indent or a draft Direct PO). Statuses come from the server (GET /urs/register); nothing here
 * is sample data.
 *
 * G.M and M.D approve by signing the printed URS by hand: there is no G.M / M.D approval in the application.
 */
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ExternalLink, FileText, Printer } from 'lucide-react';
import { api } from '../../lib/api';
import { PageHeader } from '../../layout/AppShell';
import { Badge, Banner, Card, CardBody, CardHeader, EmptyState, ErrorState, Input, LoadingBlock, Segmented, StatusBadge } from '../../components/ui';
import { formatDate, formatDateTime, text } from '../../lib/format';
import { URS_PRIORITIES, purchaseTypeLabel, ursRateText, type UrsView } from '../../lib/urs';

type SheetState = 'WRITTEN' | 'QUEUED' | 'FAILED' | 'NOT_YET' | 'NOT_APPLICABLE';
interface RegisterRecord extends Omit<UrsView, 'sheet'> {
  sheet: { applicable: boolean; written?: boolean; state?: SheetState; reason: string | null };
  hodApproval?: { status: 'APPROVED' | 'PENDING' | 'REJECTED' | 'NOT_SUBMITTED' | 'NOT_APPLICABLE'; by: string | null; at: string | null };
  printCount?: number;
  registerStatus?: 'IMPLEMENTED' | 'FAILED';
}
interface PendingLine {
  linkType: 'INDENT' | 'PO';
  documentId: number;
  documentNo: string;
  documentStatus: string;
  documentDate: string | null;
  lineId: number;
  lineNo: number;
  itemId: number;
  itemCode: string;
  itemDescription: string;
  qty: string;
  uomCode: string | null;
  machineNo: string | null;
  departmentName: string | null;
  createdByName: string | null;
}
interface RegisterMeta { ruleOn: boolean; counts: { implemented: number; failed: number; pending: number } }

type Filter = 'ALL' | 'IMPLEMENTED' | 'PENDING' | 'FAILED';

const docLink = (linkType: 'INDENT' | 'PO', id: number | null) =>
  id == null ? '#' : linkType === 'INDENT' ? `/indents/${id}` : `/purchase-orders/${id}`;

function HodCell({ r }: { r: RegisterRecord }) {
  const h = r.hodApproval;
  if (!h || h.status === 'NOT_APPLICABLE') return <span className="text-muted">Direct PO (no indent approval)</span>;
  const tone = h.status === 'APPROVED' ? 'success' : h.status === 'REJECTED' ? 'danger' : h.status === 'PENDING' ? 'warning' : 'neutral';
  const label = { APPROVED: 'Approved', REJECTED: 'Rejected', PENDING: 'Pending HOD', NOT_SUBMITTED: 'Not submitted' }[h.status];
  return (
    <div>
      <Badge tone={tone}>{label}</Badge>
      {h.by && <div className="text-muted" style={{ fontSize: 12 }}>{h.by}{h.at ? `, ${formatDateTime(h.at)}` : ''}</div>}
    </div>
  );
}

function SheetCell({ r }: { r: RegisterRecord }) {
  const s = r.sheet.state ?? (r.sheet.written ? 'WRITTEN' : r.sheet.applicable ? 'QUEUED' : 'NOT_APPLICABLE');
  const map: Record<SheetState, { tone: 'success' | 'info' | 'warning' | 'danger' | 'neutral'; label: string }> = {
    WRITTEN: { tone: 'success', label: 'L/M written' },
    QUEUED: { tone: 'info', label: 'Queued' },
    FAILED: { tone: 'danger', label: 'Write failed' },
    NOT_YET: { tone: 'neutral', label: 'On submit' },
    NOT_APPLICABLE: { tone: 'neutral', label: 'Not applicable' },
  };
  return (
    <span title={r.sheet.reason ?? 'Purchase FMS column L holds this URS link; M its status.'}>
      <Badge tone={map[s].tone}>{map[s].label}</Badge>
    </span>
  );
}

function SupplierCell({ name, rate, uom }: { name: string | null; rate: string | null; uom?: string | null }) {
  if (!name && rate == null) return <span className="text-muted">-</span>;
  return (
    <div>
      <div>{text(name)}</div>
      {rate != null && <div className="text-muted" style={{ fontSize: 12 }}>{ursRateText(rate)}{uom ? ` / ${uom}` : ''}</div>}
    </div>
  );
}

export default function UrsRegister() {
  const [filter, setFilter] = useState<Filter>('ALL');
  const [search, setSearch] = useState('');
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['urs', 'register'],
    queryFn: ({ signal }) => api.getWithMeta<{ records: RegisterRecord[]; pending: PendingLine[] }, RegisterMeta>('/urs/register', signal),
    refetchInterval: 120_000,
  });

  const term = search.trim().toLowerCase();
  const matches = (...values: (string | null | undefined)[]) => !term || values.some((v) => v?.toLowerCase().includes(term));
  const records = useMemo(
    () => (data?.data.records ?? [])
      .filter((r) => filter === 'ALL' || (filter === 'FAILED' ? r.registerStatus === 'FAILED' : filter === 'IMPLEMENTED' && r.registerStatus !== 'FAILED'))
      .filter((r) => matches(r.ursNo, r.indentNo, r.poNo, r.itemCode, r.itemDescription, r.machineNo, r.departmentName, r.supplier1Name, r.supplier2Name, r.finalSupplierName)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, filter, term],
  );
  const pending = useMemo(
    () => (filter === 'ALL' || filter === 'PENDING' ? data?.data.pending ?? [] : [])
      .filter((p) => matches(p.documentNo, p.itemCode, p.itemDescription, p.machineNo, p.departmentName, p.createdByName)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, filter, term],
  );
  const meta = data?.meta;

  return (
    <div className="page">
      <PageHeader
        title="URS register"
        subtitle="User Requirement Specifications saved with indents and Direct POs, and new-item lines still waiting for one."
      />
      {isLoading && <LoadingBlock />}
      {error && <ErrorState error={error} onRetry={() => void refetch()} />}
      {data && (
        <>
          <Banner tone="info">
            URS is Item Master driven (Column V: URS Require across all departments): items marked <strong>YES</strong> require a URS form before an indent is submitted or a Direct PO is issued; items marked <strong>NO</strong> or blank do not require a URS.
            {' '}Existing historical URS records stay viewable and printable as PDFs.
          </Banner>
          <div className="row" style={{ gap: 'var(--sp-3)', flexWrap: 'wrap', margin: 'var(--sp-4) 0' }}>
            <Segmented
              ariaLabel="URS status"
              value={filter}
              onChange={(v) => setFilter(v as Filter)}
              options={[
                { value: 'ALL', label: 'All' },
                { value: 'IMPLEMENTED', label: `Implemented (${meta?.counts.implemented ?? 0})` },
                { value: 'PENDING', label: `Pending (${meta?.counts.pending ?? 0})` },
                { value: 'FAILED', label: `Failed (${meta?.counts.failed ?? 0})` },
              ]}
            />
            <Input
              placeholder="Search URS no, indent / PO no, item, machine, supplier"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              style={{ minWidth: 320 }}
            />
          </div>

          {filter !== 'PENDING' && (
            <Card style={{ marginBottom: 'var(--sp-4)' }}>
              <CardHeader icon={<FileText size={16} />} title={`Saved URS (${records.length})`} subtitle="Open a URS to see the full form, edit it (if your rights allow) and print or download its PDF." />
              <CardBody>
                {records.length === 0 ? (
                  <EmptyState title="No URS saved yet" message="A URS is saved from an indent or Direct-PO line (the URS button on the line)." />
                ) : (
                  <div className="table-wrap" style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)' }}>
                    <table className="table table-compact">
                      <thead>
                        <tr>
                          <th>URS</th><th>Status</th><th>Indent / PO</th><th>Item</th><th>Machine</th>
                          <th>Supplier 1</th><th>Supplier 2</th><th>Final</th><th>Purpose</th><th>Type</th>
                          <th>HOD approval</th><th>Sheet L/M</th><th>Prints</th><th />
                        </tr>
                      </thead>
                      <tbody>
                        {records.map((r) => (
                          <tr key={r.id}>
                            <td><Link to={`/urs/${r.id}`}><strong>{r.ursNo}</strong></Link><div className="text-muted" style={{ fontSize: 12 }}>{formatDateTime(r.updatedAt as string)}</div></td>
                            <td>{r.registerStatus === 'FAILED' ? <Badge tone="danger">Failed</Badge> : <Badge tone="success">Implemented</Badge>}</td>
                            <td>
                              <Link to={docLink(r.linkType, r.linkType === 'INDENT' ? r.indentId : r.poId)}>{r.linkType === 'INDENT' ? r.indentNo : `Direct PO ${r.poNo ?? ''}`}</Link>
                              <div className="text-muted" style={{ fontSize: 12 }}>Line {r.lineNo ?? '-'} · {formatDate((r.linkType === 'INDENT' ? r.indentDate : r.poDate) ?? null)}</div>
                              {r.documentStatus && <StatusBadge status={r.documentStatus} />}
                            </td>
                            <td><div>{r.itemCode}</div><div className="text-muted" style={{ fontSize: 12 }}>{r.itemDescription}</div><div style={{ fontSize: 12 }}>{text(r.requiredQty)} {r.uomCode ?? ''}</div></td>
                            <td>{r.machineNo ? <><div>{r.machineNo}</div><div className="text-muted" style={{ fontSize: 12 }}>{text(r.machineDepartmentName)}</div></> : <span className="text-muted">-</span>}</td>
                            <td><SupplierCell name={r.supplier1Name} rate={r.supplier1Rate} uom={r.supplier1UomCode} /></td>
                            <td><SupplierCell name={r.supplier2Name} rate={r.supplier2Rate} uom={r.supplier2UomCode} /></td>
                            <td><SupplierCell name={r.finalSupplierName} rate={r.finalRate} /></td>
                            <td style={{ maxWidth: 160 }}>
                              {URS_PRIORITIES.filter((p) => r.priorities[p.key]).map((p) => <Badge key={p.key} tone="info" dot={false}>{p.label}</Badge>)}
                              {!URS_PRIORITIES.some((p) => r.priorities[p.key]) && <span className="text-muted">-</span>}
                            </td>
                            <td>{purchaseTypeLabel(r.purchaseType)}</td>
                            <td><HodCell r={r} /></td>
                            <td><SheetCell r={r} /></td>
                            <td>{r.printCount ?? 0}</td>
                            <td className="row" style={{ gap: 6 }}>
                              <Link to={`/urs/${r.id}`} title="View / edit"><ExternalLink size={16} /></Link>
                              <Link to={`/urs/${r.id}?view=print`} title="Print preview / PDF"><Printer size={16} /></Link>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </CardBody>
            </Card>
          )}

          {(filter === 'ALL' || filter === 'PENDING') && (
            <Card>
              <CardHeader title={`Pending: new-item lines without a URS (${pending.length})`} subtitle="Draft / pending indents and draft Direct POs whose item has never been indented, ordered or received. Open the document and fill the line's URS." />
              <CardBody>
                {pending.length === 0 ? (
                  <EmptyState title="Nothing pending" message="Every new-item line on open indents and draft Direct POs has its URS." />
                ) : (
                  <div className="table-wrap" style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)' }}>
                    <table className="table table-compact">
                      <thead>
                        <tr><th>Document</th><th>Status</th><th>Line</th><th>Item</th><th>Qty</th><th>Machine</th><th>Department</th><th>Raised by</th><th /></tr>
                      </thead>
                      <tbody>
                        {pending.map((p) => (
                          <tr key={`${p.linkType}-${p.lineId}`}>
                            <td><Link to={docLink(p.linkType, p.documentId)}>{p.linkType === 'INDENT' ? p.documentNo : `Direct PO ${p.documentNo}`}</Link><div className="text-muted" style={{ fontSize: 12 }}>{formatDate(p.documentDate)}</div></td>
                            <td><Badge tone="warning">Pending URS</Badge> <StatusBadge status={p.documentStatus} /></td>
                            <td>{p.lineNo}</td>
                            <td><div>{p.itemCode}</div><div className="text-muted" style={{ fontSize: 12 }}>{p.itemDescription}</div></td>
                            <td>{p.qty} {p.uomCode ?? ''}</td>
                            <td>{text(p.machineNo)}</td>
                            <td>{text(p.departmentName)}</td>
                            <td>{text(p.createdByName)}</td>
                            <td><Link to={p.linkType === 'INDENT' ? `/indents/${p.documentId}/edit` : `/purchase-orders/${p.documentId}/edit`}>Fill URS</Link></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </CardBody>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
