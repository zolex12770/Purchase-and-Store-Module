/**
 * Document Management (p2-docs): find a Purchase Indent, Purchase Order, GRN,
 * Requisition Slip or Material Issue Slip by its number and preview, print,
 * download as PDF or Excel the same soft copy its detail page shows.
 *
 * It reads GET /documents/search and opens the shared DocumentSoftCopyModal,
 * which uses each module's own print-view, pdf and xlsx endpoints and rights.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Eye, FileSearch, Search } from 'lucide-react';
import { api, qs } from '../../lib/api';
import { formatDate, formatDateTime, text } from '../../lib/format';
import { PageHeader } from '../../layout/AppShell';
import { useDebounced } from '../../components/simple';
import { DOC_KINDS, DocumentSoftCopyModal, type DocKind } from '../../components/DocumentSoftCopyModal';
import { Badge, Button, Card, CardBody, EmptyState, ErrorState, Input, Segmented, SkeletonTable } from '../../components/ui';

export type DocumentsPageKind = 'indent' | 'po' | 'grn' | 'requisition';

interface Hit {
  id: number;
  docNo: string;
  docDate: string | null;
  status: string | null;
  party: string | null;
  printCount: number;
  lastPrintedAt: string | null;
}

const PAGE: Record<DocumentsPageKind, { title: string; subtitle: string; party: string; detail: (id: number) => string }> = {
  indent: {
    title: 'Indent Soft Copy', subtitle: 'Find a purchase indent by its number to preview, print or download it',
    party: 'Department', detail: (id) => `/indents/${id}`,
  },
  po: {
    title: 'PO Soft Copy', subtitle: 'Find a purchase order by its number to preview, print or download it',
    party: 'Vendor', detail: (id) => `/purchase-orders/${id}`,
  },
  grn: {
    title: 'GRN Soft Copy', subtitle: 'Find a goods receipt note by its number to preview, print or download it',
    party: 'Vendor', detail: (id) => `/grn/${id}`,
  },
  requisition: {
    title: 'Requisition Slip Soft Copy', subtitle: 'Find a requisition or a material issue slip by its number to preview, print or download it',
    party: 'Department · requested by', detail: (id) => `/requisitions/${id}`,
  },
};

export default function DocumentsPage({ kind }: { kind: DocumentsPageKind }) {
  const page = PAGE[kind];
  // The requisition page also finds issue slips, which open on their requisition.
  const [slipMode, setSlipMode] = useState<'requisition' | 'issue-slip'>('requisition');
  const searchKind: DocKind = kind === 'requisition' ? slipMode : kind;
  const [term, setTerm] = useState('');
  const q = useDebounced(term.trim(), 300);
  const [open, setOpen] = useState<Hit | null>(null);

  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: ['documents-search', searchKind, q],
    queryFn: ({ signal }) => api.get<Hit[]>(`/documents/search${qs({ kind: searchKind, q, limit: 25 })}`, signal),
  });

  return (
    <>
      <PageHeader
        title={page.title}
        subtitle={page.subtitle}
        breadcrumbs={[{ label: 'Document Management' }, { label: page.title }]}
      />

      <Card>
        <CardBody>
          <div className="row" style={{ gap: 'var(--space-3)', flexWrap: 'wrap', alignItems: 'center', marginBottom: 'var(--space-3)' }}>
            {kind === 'requisition' && (
              <Segmented
                ariaLabel="Document type"
                value={slipMode}
                onChange={(v) => { setSlipMode(v as 'requisition' | 'issue-slip'); setOpen(null); }}
                options={[{ value: 'requisition', label: 'Requisition slip' }, { value: 'issue-slip', label: 'Material issue slip' }]}
              />
            )}
            <div style={{ position: 'relative', flex: '1 1 260px', maxWidth: 420 }}>
              <Search size={14} aria-hidden style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-faint)' }} />
              <Input
                aria-label={`${DOC_KINDS[searchKind].label} number`}
                placeholder={`Search ${DOC_KINDS[searchKind].label.toLowerCase()} number`}
                value={term}
                onChange={(e) => setTerm(e.target.value)}
                style={{ paddingLeft: 30 }}
                autoFocus
              />
            </div>
            <span style={{ color: 'var(--text-faint)', fontSize: 'var(--text-xs)' }}>
              {q ? 'Exact number first, then the latest matches' : 'Latest documents'}{isFetching && !isLoading ? ' · refreshing…' : ''}
            </span>
          </div>

          {isLoading ? (
            <SkeletonTable rows={6} cols={6} />
          ) : error ? (
            <ErrorState error={error} onRetry={() => void refetch()} title="Could not search the documents" />
          ) : !data || data.length === 0 ? (
            <EmptyState
              icon={<FileSearch />}
              title={q ? `No ${DOC_KINDS[searchKind].label.toLowerCase()} matches "${q}"` : 'No documents yet'}
              message={q ? 'Check the number, or type part of it.' : undefined}
            />
          ) : (
            <div className="table-wrap" style={{ overflowX: 'auto' }}>
              <table className="table">
                <thead>
                  <tr>
                    <th>Document no.</th>
                    <th>Date</th>
                    <th>{searchKind === 'issue-slip' ? 'Requisition · department' : page.party}</th>
                    <th>Status</th>
                    <th>Printed</th>
                    <th className="right">Soft copy</th>
                  </tr>
                </thead>
                <tbody>
                  {data.map((d) => (
                    <tr key={d.id}>
                      <td className="mono">
                        {searchKind === 'issue-slip' ? d.docNo : <Link to={page.detail(d.id)}>{d.docNo}</Link>}
                      </td>
                      <td>{formatDate(d.docDate)}</td>
                      <td className="cell-wrap">{text(d.party)}</td>
                      <td>{d.status ? <Badge tone="neutral">{d.status.replace(/_/g, ' ')}</Badge> : '—'}</td>
                      <td>
                        {d.printCount > 0
                          ? <span title={d.lastPrintedAt ? `Last printed ${formatDateTime(d.lastPrintedAt)}` : undefined}>{d.printCount} {d.printCount === 1 ? 'copy' : 'copies'}</span>
                          : <span style={{ color: 'var(--text-faint)' }}>Not printed</span>}
                      </td>
                      <td className="right">
                        <Button variant="secondary" size="sm" icon={<Eye size={13} />} onClick={() => setOpen(d)}>Open</Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardBody>
      </Card>

      <DocumentSoftCopyModal
        kind={searchKind}
        id={open?.id ?? null}
        docNo={open?.docNo ?? ''}
        open={open !== null}
        onClose={() => { setOpen(null); void refetch(); }}
      />
    </>
  );
}
