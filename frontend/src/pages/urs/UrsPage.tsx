/**
 * One URS: /urs/:id (owner directive 5-Dec-2026 "URS SYSTEM IMPLEMENTATION", migration 148).
 *
 * The page the Purchase FMS sheet's column L links to (urs_forms.pdf_url), and the one an indent / purchase
 * order line's URS number opens. It shows every section as printed (A suppliers, B specifications, C purpose,
 * D purchase type and machine), links back to its indent or purchase order, prints it (document kind 'urs':
 * preview, print, PDF, Excel) and, for those the server lets change it (view.mayEdit), edits it.
 *
 * View and print rights are those of the document it belongs to: indent.view / indent.print for an indent
 * line's URS, po.view / po.print for a Direct-PO line's. HOD, G.M and M.D sign the printed URS by hand:
 * nothing here approves a URS.
 */
import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, FileSearch, Pencil, Square, SquareCheck } from 'lucide-react';
import { ApiError, api } from '../../lib/api';
import { PageHeader } from '../../layout/AppShell';
import { DocumentActionBar, EmbeddedDocumentPreview } from '../../components/DocumentActionBar';
import { DocumentSoftCopyModal } from '../../components/DocumentSoftCopyModal';
import { UrsDialog } from '../../components/UrsDialog';
import { HelpStrip } from '../../components/simple';
import { useToast } from '../../components/Toast';
import {
  Badge, Button, Card, CardBody, CardHeader, DetailGrid, DetailItem, EmptyState, ErrorState, LoadingBlock, Segmented, StatusBadge,
} from '../../components/ui';
import { formatDate, formatDateTime, qty, text } from '../../lib/format';
import {
  URS_PRIORITIES, purchaseTypeLabel, updateUrs, ursDocRights, ursFromView, ursLabelsFromView, ursQuery, ursRateText,
  type UrsInput, type UrsView,
} from '../../lib/urs';

/** The line of the URS's document as its page query returns it: only the machine is read here. */
interface DocLine {
  indent_line_id?: number | string;
  po_line_id?: number | string;
  machine_id?: number | string | null;
  machine_no?: string | null;
}

/** Long text as typed (its line breaks kept); blank: '—'. */
const Long = ({ value }: { value: string | null | undefined }): ReactNode => (
  <span style={{ whiteSpace: 'pre-wrap' }}>{text(value?.trim() ? value : null)}</span>
);

const CARD_GAP = { marginBottom: 'var(--sp-4)' } as const;

export default function UrsPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  // Only a URS number's id is asked for: anything else is a broken link, said so without a request.
  const validId = id != null && /^\d+$/.test(id) && Number(id) > 0;

  const { data: view, isLoading, error, refetch } = useQuery({ ...ursQuery(id ?? ''), enabled: validId });

  const [docView, setDocView] = useState<'details' | 'print'>('details');
  const [previewOpen, setPreviewOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  // The version the edit form was opened on. A save after someone else's is refused (409) and stays refused
  // until the form is opened again on their version: the server says "reload it to see the changes", and a
  // retry must not overwrite what they saved unseen.
  const [editBase, setEditBase] = useState<string | null>(null);
  const [editError, setEditError] = useState<Error | null>(null);

  // The machine of the URS's line. While the line has one, every save of its document gives the URS that
  // machine again (the server's refreshUrsFromLines), so the edit form shows it fixed instead of taking a change
  // that would not last. Read through the document page's own query (shared with it when arriving from there);
  // asked only of those who may edit.
  const docKey = view?.linkType === 'PO' ? ['purchase-order', String(view.poId)] : ['indent', String(view?.indentId)];
  const doc = useQuery({
    queryKey: docKey,
    queryFn: ({ signal }) => api.get<{ lines?: DocLine[] }>(
      view?.linkType === 'PO' ? `/purchase-orders/${view.poId}` : `/indents/${view?.indentId}`, signal,
    ),
    enabled: view != null && view.mayEdit && (view.linkType === 'PO' ? view.poId != null : view.indentId != null),
    staleTime: 30_000,
  });

  const save = useMutation({
    mutationFn: (input: UrsInput) => updateUrs(view!.id, input, editBase),
    onSuccess: (next) => {
      qc.setQueryData(ursQuery(next.id).queryKey, next);
      toast.success('URS saved', `${next.ursNo} · ${next.itemCode}`);
      setEditing(false);
      setEditError(null);
    },
    onError: (err) => {
      setEditError(err instanceof Error ? err : new Error('The URS could not be saved.'));
      // Saved by someone else meanwhile: the page behind the form shows theirs; the form keeps what was typed.
      if (err instanceof ApiError && err.status === 409) void qc.invalidateQueries({ queryKey: ursQuery(id ?? '').queryKey });
    },
  });

  const notFound = (
    <div className="card" style={{ padding: 'var(--space-6)' }}>
      <EmptyState
        icon={<FileSearch />}
        title="That URS does not exist"
        message="The link may be out of date, or the URS was removed with its indent or purchase order line."
        action={<Button variant="secondary" icon={<ArrowLeft size={15} />} onClick={() => navigate(-1)}>Back</Button>}
      />
    </div>
  );

  if (!validId) return notFound;
  if (isLoading) return <LoadingBlock label="Loading URS…" />;
  if (error instanceof ApiError && error.status === 404) return notFound;
  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;
  if (!view) return null;

  const v: UrsView = view;
  const isIndent = v.linkType === 'INDENT';
  const rights = ursDocRights(v.linkType);
  const docPath = isIndent ? `/indents/${v.indentId}` : `/purchase-orders/${v.poId}`;
  const docNo = (isIndent ? v.indentNo : v.poNo) ?? '';
  const docLabel = isIndent ? `Indent ${docNo}` : `Direct PO ${docNo}`;

  const lineId = isIndent ? v.indentLineId : v.poLineId;
  const docLine = doc.data?.lines?.find((l) => Number(isIndent ? l.indent_line_id : l.po_line_id) === Number(lineId));
  const lineMachine = docLine?.machine_id != null ? { id: Number(docLine.machine_id), no: docLine.machine_no ?? null } : null;

  // Purchase FMS columns L (link to this page) and M (status): only an ERP indent's row gets them.
  const sheetNote = v.sheet.applicable && v.sheet.written === true
    ? { tone: 'success' as const, body: 'Written to the Purchase FMS sheet: column L holds the link to this URS, column M its status.' }
    : {
        tone: 'info' as const,
        body: v.sheet.reason
          ?? (v.sheet.applicable ? 'Queued for the Purchase FMS sheet (column L URS link, M status).' : 'Not written to the Purchase FMS sheet.'),
      };

  const openEdit = () => {
    setEditError(null);
    setEditBase(String(v.updatedAt));
    setEditing(true);
  };

  return (
    <>
      <PageHeader
        title={
          <span className="row" style={{ gap: 'var(--sp-3)', flexWrap: 'wrap' }}>
            {v.ursNo}
            <Badge tone={isIndent ? 'info' : 'neutral'}>{isIndent ? 'Indent' : 'Direct PO'}</Badge>
            {v.documentStatus && <StatusBadge status={v.documentStatus} />}
          </span>
        }
        subtitle={`${v.itemCode} · ${v.itemDescription}${v.lineNo != null ? ` · ${docLabel}, line ${v.lineNo}` : ''}`}
        breadcrumbs={isIndent
          ? [{ label: 'Indent', to: '/indents' }, { label: docNo || 'Indent', to: docPath }, { label: v.ursNo }]
          : [{ label: 'Purchase Order', to: '/purchase-orders' }, { label: docNo || 'Purchase order', to: docPath }, { label: v.ursNo }]}
        actions={
          <>
            <Button variant="ghost" size="sm" icon={<ArrowLeft size={13} />} onClick={() => navigate(docPath)}>
              {isIndent ? 'Open the indent' : 'Open the order'}
            </Button>
            <DocumentActionBar kind="urs" id={v.id} docNo={v.ursNo} rights={rights} onOpenPreview={() => setPreviewOpen(true)} />
            {v.mayEdit && (
              <Button variant="secondary" size="sm" icon={<Pencil size={13} />} onClick={openEdit}>Edit URS</Button>
            )}
          </>
        }
      />

      <div style={CARD_GAP}>
        <HelpStrip tone={sheetNote.tone}>{sheetNote.body}</HelpStrip>
      </div>

      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 'var(--sp-3)', gap: 'var(--sp-2)', flexWrap: 'wrap' }}>
        <Segmented
          ariaLabel="URS view mode"
          size="sm"
          value={docView}
          onChange={(next) => setDocView(next as 'details' | 'print')}
          options={[
            { value: 'details', label: 'ERP Details' },
            { value: 'print', label: 'Official Print Format' },
          ]}
        />
      </div>

      {docView === 'print' ? (
        <EmbeddedDocumentPreview kind="urs" id={v.id} docNo={v.ursNo} rights={rights} refreshKey={String(v.updatedAt)} />
      ) : (
        <>
          <Card style={CARD_GAP}>
            <CardHeader title="Reference" subtitle="The line this URS belongs to" />
            <CardBody>
              <DetailGrid cols={4}>
                <DetailItem label={isIndent ? 'Indent No.' : 'Purchase order (Direct PO)'} mono>
                  {docNo ? <Link to={docPath}>{docNo}</Link> : '—'}
                </DetailItem>
                <DetailItem label="Date">{formatDate(isIndent ? v.indentDate : v.poDate)}</DetailItem>
                <DetailItem label="Line">{v.lineNo ?? '—'}</DetailItem>
                <DetailItem label="Department">{text(v.departmentName)}</DetailItem>
                <DetailItem label="Item code" mono>{v.itemCode}</DetailItem>
                <DetailItem label="Item description">{v.itemDescription}</DetailItem>
                <DetailItem label="Required quantity">
                  {v.requiredQty != null ? `${qty(v.requiredQty)}${v.uomCode ? ` ${v.uomCode}` : ''}` : '—'}
                </DetailItem>
                <DetailItem label="Document status">{v.documentStatus ? <StatusBadge status={v.documentStatus} /> : '—'}</DetailItem>
              </DetailGrid>
            </CardBody>
          </Card>

          <Card style={CARD_GAP}>
            <CardHeader title="A. Supplier quotations" subtitle="Two quotations as received, and the final supplier with the negotiated rate" />
            <CardBody flush>
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th style={{ width: 170 }} />
                      <th>Supplier</th>
                      <th className="right">Rate</th>
                      <th>Per unit</th>
                      <th>Quotation details</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td className="cell-strong">Supplier 1</td>
                      <td>{text(v.supplier1Name)}</td>
                      <td className="right num">{ursRateText(v.supplier1Rate)}</td>
                      <td>{text(v.supplier1UomCode)}</td>
                      <td className="cell-wrap"><Long value={v.supplier1Quotation} /></td>
                    </tr>
                    <tr>
                      <td className="cell-strong">Supplier 2</td>
                      <td>{text(v.supplier2Name)}</td>
                      <td className="right num">{ursRateText(v.supplier2Rate)}</td>
                      <td>{text(v.supplier2UomCode)}</td>
                      <td className="cell-wrap"><Long value={v.supplier2Quotation} /></td>
                    </tr>
                    <tr>
                      <td className="cell-strong">Final (negotiated)</td>
                      <td className="cell-strong">{text(v.finalSupplierName)}</td>
                      <td className="right num cell-strong">{ursRateText(v.finalRate)}</td>
                      <td className="cell-muted">—</td>
                      <td className="cell-muted">The quotations above keep their quoted rates.</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </CardBody>
          </Card>

          <Card style={CARD_GAP}>
            <CardHeader title="B. Technical specifications" />
            <CardBody>
              <DetailGrid cols={2}>
                <DetailItem label="Technical specification / description"><Long value={v.technicalSpecification} /></DetailItem>
                <DetailItem label="Required specifications"><Long value={v.requiredSpecification} /></DetailItem>
                <DetailItem label="Technical remarks"><Long value={v.technicalRemarks} /></DetailItem>
                <DetailItem label="Additional details"><Long value={v.additionalDetails} /></DetailItem>
              </DetailGrid>
            </CardBody>
          </Card>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(400px, 100%), 1fr))', gap: 'var(--sp-4)', ...CARD_GAP }}>
            <Card>
              <CardHeader title="C. Purpose / priority" subtitle="Every purpose that applies is ticked" />
              <CardBody>
                <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 'var(--sp-2)' }}>
                  {URS_PRIORITIES.map((p) => {
                    const ticked = v.priorities?.[p.key] === true;
                    return (
                      <li
                        key={p.key}
                        className="row"
                        style={{ gap: 6, color: ticked ? 'var(--text-1)' : 'var(--text-3)', fontWeight: ticked ? 600 : 400 }}
                      >
                        {ticked ? <SquareCheck size={16} aria-hidden /> : <Square size={16} aria-hidden />}
                        <span>{p.label}</span>
                        <span className="sr-only">{ticked ? ': ticked' : ': not ticked'}</span>
                      </li>
                    );
                  })}
                </ul>
              </CardBody>
            </Card>

            <Card>
              <CardHeader title="D. Purchase type, machine and remarks" />
              <CardBody>
                <DetailGrid cols={2}>
                  <DetailItem label="Purchase type">{purchaseTypeLabel(v.purchaseType)}</DetailItem>
                  <DetailItem label="Machine No.">
                    {v.machineNo ? `${v.machineNo}${v.machineDepartmentName ? ` · ${v.machineDepartmentName}` : ''}` : '—'}
                  </DetailItem>
                  <div style={{ gridColumn: '1 / -1' }}>
                    <DetailItem label="Remarks"><Long value={v.remarks} /></DetailItem>
                  </div>
                </DetailGrid>
              </CardBody>
            </Card>
          </div>

          <Card style={CARD_GAP}>
            <CardHeader title="Signatures" subtitle="HOD, G.M and M.D sign the printed URS by hand" />
            <CardBody>
              <DetailGrid cols={4}>
                <DetailItem label="Prepared by">{text(v.createdByName)}</DetailItem>
                <DetailItem label="Prepared on">{formatDateTime(v.createdAt)}</DetailItem>
                <DetailItem label="Last changed by">{text(v.updatedByName ?? v.createdByName)}</DetailItem>
                <DetailItem label="Last changed on">{formatDateTime(v.updatedAt)}</DetailItem>
              </DetailGrid>
              <div style={{ marginTop: 'var(--sp-3)', fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                Print the URS (Print or PDF above): it has spaces for the HOD, G.M and M.D signatures and dates.
              </div>
            </CardBody>
          </Card>
        </>
      )}

      <DocumentSoftCopyModal kind="urs" id={v.id} docNo={v.ursNo} rights={rights} open={previewOpen} onClose={() => setPreviewOpen(false)} />

      <UrsDialog
        key={`edit-${v.id}`}
        open={editing}
        onClose={() => { if (!save.isPending) { setEditing(false); setEditError(null); } }}
        value={lineMachine ? { ...ursFromView(v), machineId: lineMachine.id } : ursFromView(v)}
        labels={lineMachine ? { ...ursLabelsFromView(v), machineNo: lineMachine.no } : ursLabelsFromView(v)}
        machineLocked={lineMachine
          ? (isIndent
            ? 'The machine of the indent line. To change it, edit the indent.'
            : 'The machine of the order line. To change it, edit or amend the order.')
          : null}
        title={`Edit ${v.ursNo}`}
        itemLabel={`${docLabel}${v.lineNo != null ? `, line ${v.lineNo}` : ''}: ${v.itemCode} · ${v.itemDescription}`}
        saving={save.isPending}
        error={editError?.message ?? null}
        fieldErrors={editError instanceof ApiError ? editError.fieldErrors : null}
        onSave={(input) => save.mutate(input)}
      />
    </>
  );
}
