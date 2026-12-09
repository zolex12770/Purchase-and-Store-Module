/**
 * System Health › Quarantine: inventory sheet rows the stock does not count
 * (backend inventory_quarantine), by category, reason and state. A pending row can
 * be ignored, which the inventory sync respects from its next run, and an ignored
 * row reopened; either needs a note, kept in the audit trail. A row is resolved by
 * correcting it on its sheet, so the list offers no resolve of its own.
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ShieldAlert } from 'lucide-react';
import { api, qs, type PageMeta } from '../../lib/api';
import { useToast } from '../Toast';
import { DataTable, type Column } from '../DataTable';
import { Badge, Button, Card, CardBody, CardHeader, Select, StatusBadge } from '../ui';
import { formatIst, type InventoryCategory, type QuarantineEntry } from './healthModel';
import { NoteDialog } from './NoteDialog';

export type QuarantineState = 'pending' | 'ignored' | 'resolved' | 'all';

export interface QuarantineFilter {
  page: number;
  category: '' | InventoryCategory;
  reason: string;
  state: QuarantineState;
}

export const PENDING_QUARANTINE: QuarantineFilter = { page: 1, category: '', reason: '', state: 'pending' };

const CATEGORIES: InventoryCategory[] = ['RM', 'FG', 'TRADING', 'WIP', 'GENERAL'];
const STATES: { value: QuarantineState; label: string }[] = [
  { value: 'pending', label: 'Waiting' },
  { value: 'ignored', label: 'Ignored' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'all', label: 'Every state' },
];

/** `PENDING_VERIFICATION` → `Pending verification` */
const reasonWords = (code: string) => {
  const s = code.replace(/_/g, ' ').toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
};

type QuarantineMeta = PageMeta & { byReason?: Array<{ reasonCode: string | null; count: number }> };

export function QuarantineList({ filter, onFilterChange }: { filter: QuarantineFilter; onFilterChange: (f: QuarantineFilter) => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [pageSize, setPageSize] = useState(25);
  const [acting, setActing] = useState<{ row: QuarantineEntry; action: 'ignore' | 'reopen' } | null>(null);
  const set = (patch: Partial<Omit<QuarantineFilter, 'page'>>) => onFilterChange({ ...filter, ...patch, page: 1 });

  const params = {
    page: filter.page, pageSize, state: filter.state,
    category: filter.category || undefined, reason: filter.reason || undefined,
  };
  const rows = useQuery({
    queryKey: ['system-health', 'quarantine', params],
    queryFn: () => api.getWithMeta<QuarantineEntry[], QuarantineMeta>(`/system-health/quarantine${qs(params)}`),
  });

  const act = useMutation({
    mutationFn: ({ id, action, note }: { id: number; action: 'ignore' | 'reopen'; note: string }) =>
      api.post<{ message?: string }>(`/system-health/quarantine/${id}/${action}`, { note }),
    onSuccess: (res, { action }) => {
      toast.success(action === 'ignore' ? 'Row ignored' : 'Row reopened', res?.message);
      setActing(null);
      void qc.invalidateQueries({ queryKey: ['system-health'] });
      void qc.invalidateQueries({ queryKey: ['inventory-quarantine'] });
      void qc.invalidateQueries({ queryKey: ['inventory-category-summary'] });
      void qc.invalidateQueries({ queryKey: ['inventory-overview'] });
    },
    onError: (err) => toast.fromError(err),
  });

  // The reasons to filter by: those the server counts, when it does, and those on screen.
  const metaReasons = Array.isArray(rows.data?.meta?.byReason) ? rows.data.meta.byReason : [];
  const dataRows = Array.isArray(rows.data?.data) ? rows.data.data : [];
  const reasons = [...new Set([
    ...metaReasons.map((r) => r?.reasonCode ?? ''),
    ...dataRows.map((r) => r?.reasonCode ?? ''),
    filter.reason,
  ].filter(Boolean))].sort();
  const filtered = Boolean(filter.category || filter.reason) || filter.state !== 'pending';

  const columns: Column<QuarantineEntry>[] = [
    { key: 'category', header: 'Category', width: '90px', render: (r) => <span className="cell-strong">{r.category}</span> },
    {
      key: 'source', header: 'Sheet tab · row',
      render: (r) => (
        <div>
          <div>{r.sourceTab.trim()}</div>
          <Badge tone="neutral" plain>Row {r.sourceRow ?? '—'}</Badge>
        </div>
      ),
    },
    {
      key: 'reason', header: 'Why it is not counted',
      render: (r) => (
        <div className="cell-wrap" style={{ maxWidth: 380, lineHeight: 1.5 }}>
          {r.reason}
          {r.reasonCode && <div className="cell-muted">{reasonWords(r.reasonCode)}</div>}
        </div>
      ),
    },
    { key: 'status', header: 'State', align: 'center', width: '110px', render: (r) => <StatusBadge status={r.status} /> },
    { key: 'first', header: 'First seen', render: (r) => <span className="cell-muted">{formatIst(r.firstSeen)}</span> },
    { key: 'last', header: 'Last seen', render: (r) => <span className="cell-muted">{formatIst(r.lastSeen)}</span> },
    {
      key: 'cells', header: 'Row content',
      render: (r) => {
        const cells = r.cells.filter(Boolean);
        return (
          <span className="cell-muted truncate" style={{ display: 'block', maxWidth: 280, fontFamily: 'var(--font-mono)' }} title={r.cells.join(' | ')}>
            {cells.length > 0 ? cells.slice(0, 8).join(' | ') : '—'}
          </span>
        );
      },
    },
    {
      key: 'actions', header: '', align: 'right', locked: true, width: '96px',
      render: (r) => {
        const status = r.status.toUpperCase();
        if (status === 'PENDING') return <Button variant="ghost" size="sm" onClick={() => setActing({ row: r, action: 'ignore' })}>Ignore</Button>;
        if (status === 'IGNORED') return <Button variant="ghost" size="sm" onClick={() => setActing({ row: r, action: 'reopen' })}>Reopen</Button>;
        return null;
      },
    },
  ];

  return (
    <Card>
      <CardHeader
        icon={<ShieldAlert size={16} />}
        title="Rows not counted (quarantine)"
        subtitle="Inventory sheet rows the stock leaves out until they are corrected on the sheet"
      />
      <CardBody flush>
        <DataTable
          columns={columns}
          rows={rows.data?.data ?? []}
          rowKey={(r) => r.id}
          loading={rows.isLoading}
          error={rows.error}
          onRetry={() => void rows.refetch()}
          meta={rows.data?.meta}
          onPageChange={(page) => onFilterChange({ ...filter, page })}
          onPageSizeChange={(size) => { setPageSize(size); onFilterChange({ ...filter, page: 1 }); }}
          compact
          emptyTitle={filtered ? 'No row matches these filters' : 'No row is waiting'}
          emptyMessage={filtered ? 'Change or clear the filters.' : 'Every inventory sheet row is counted.'}
          toolbar={
            <div className="row" style={{ gap: 'var(--space-2)', flexWrap: 'wrap' }}>
              <Select aria-label="State" value={filter.state} onChange={(e) => set({ state: e.target.value as QuarantineState })} options={STATES} />
              <Select aria-label="Category" value={filter.category} onChange={(e) => set({ category: e.target.value as QuarantineFilter['category'] })}
                      placeholder="Every category" options={CATEGORIES.map((c) => ({ value: c, label: c }))} />
              <Select aria-label="Reason" value={filter.reason} onChange={(e) => set({ reason: e.target.value })}
                      placeholder="Every reason" options={reasons.map((c) => ({ value: c, label: reasonWords(c) }))} />
              {filtered && <Button variant="ghost" size="sm" onClick={() => onFilterChange(PENDING_QUARANTINE)}>Clear filters</Button>}
            </div>
          }
        />
      </CardBody>

      <NoteDialog
        open={acting !== null}
        title={acting?.action === 'reopen' ? 'Reopen this row' : 'Ignore this row'}
        subtitle={acting ? `${acting.row.category} · ${acting.row.sourceTab.trim()} · row ${acting.row.sourceRow ?? '—'}` : undefined}
        label={acting?.action === 'reopen' ? 'Why reopen it?' : 'Why can it be ignored?'}
        placeholder={acting?.action === 'reopen' ? 'e.g. The row still needs correcting on the sheet.' : 'e.g. A test row the store will not use.'}
        confirmLabel={acting?.action === 'reopen' ? 'Reopen' : 'Ignore'}
        busy={act.isPending}
        onClose={() => { if (!act.isPending) setActing(null); }}
        onConfirm={(note) => acting && act.mutate({ id: acting.row.id, action: acting.action, note })}
      >
        {acting && (
          <div className="stack" style={{ gap: 'var(--space-2)', marginBottom: 'var(--space-4)', fontSize: 'var(--fs-14)', color: 'var(--text-2)', lineHeight: 1.55 }}>
            <div className="cell-wrap">{acting.row.reason}</div>
            <div>
              {acting.action === 'ignore'
                ? 'An ignored row stays out of the stock and is no longer reported as waiting. It can be reopened later.'
                : 'A reopened row is reported as waiting again until it is corrected on the sheet or ignored.'}
            </div>
          </div>
        )}
      </NoteDialog>
    </Card>
  );
}
