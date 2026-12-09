/**
 * Admin > Data Management: AI / Test-Record Cleanup & Document Sequence Repair.
 *
 * Identifies AI/test/E2E records (preserving genuine Google Sheet and employee records),
 * lets a Super Admin preview, multi-select / select-all filtered, cancel, permanently
 * delete with mandatory confirmation & audit logging, and realign occupied document sequences.
 */
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Sparkles, Trash2, XCircle, Wrench, Search, RefreshCw, ShieldAlert } from 'lucide-react';
import { api } from '../../lib/api';
import { useToast } from '../../components/Toast';
import {
  Badge, Banner, Button, Card, CardBody, CardHeader, EmptyState, Field, Input, LoadingBlock, Modal, Select,
} from '../../components/ui';
import { SelectionBar, TriCheck } from '../../components/simple';
import { formatDate, count } from '../../lib/format';

type CleanupEntity = 'indents' | 'purchase_orders' | 'grn' | 'requisitions' | 'direct_issues' | 'items' | 'suppliers';

interface TestCandidate {
  key: string;
  entity: CleanupEntity;
  id: number;
  docNo: string;
  docDate: string | null;
  status: string;
  summary: string;
  matchedReason: string;
  createdByName: string | null;
  alreadyCancelled: boolean;
  dependenciesCount: number;
  canHardDelete: boolean;
  blockingReasons: string[];
}

interface SequenceHealthRow {
  docType: string;
  periodKey: string;
  prefix: string;
  padding: number;
  currentNext: number;
  maxExisting: number;
  recommendedNext: number;
  gapCount: number;
}

interface CleanupResponse {
  records: TestCandidate[];
  sequences: SequenceHealthRow[];
  counts: { total: number; activeOrOpen: number; cancelled: number; deletable: number };
}

const ENTITY_LABELS: Record<'all' | CleanupEntity, string> = {
  all: 'All types',
  indents: 'Purchase Indents',
  purchase_orders: 'Purchase Orders',
  grn: 'GRNs',
  requisitions: 'Requisitions',
  direct_issues: 'Direct Issues',
  items: 'Item Master',
  suppliers: 'Suppliers',
};

export function TestCleanupPanel() {
  const toast = useToast();
  const qc = useQueryClient();

  const [entity, setEntity] = useState<'all' | CleanupEntity>('all');
  const [status, setStatus] = useState<'all' | 'open' | 'cancelled'>('all');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Map<string, TestCandidate>>(new Map());

  const [cancelOpen, setCancelOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [repairOpen, setRepairOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [confirmText, setConfirmText] = useState('');

  const list = useQuery<CleanupResponse>({
    queryKey: ['admin', 'test-records', entity, status, search],
    queryFn: () =>
      api.get<CleanupResponse>(
        `/admin/data-management/test-records?entity=${entity}&status=${status}&search=${encodeURIComponent(search.trim())}`,
      ),
  });

  const rows = list.data?.records ?? [];
  const sequences = list.data?.sequences ?? [];
  const seqWithGap = sequences.filter((s) => s.currentNext !== s.recommendedNext);

  const allSelectedState: 'none' | 'some' | 'all' = useMemo(() => {
    if (rows.length === 0 || selected.size === 0) return 'none';
    return rows.every((r) => selected.has(r.key)) ? 'all' : 'some';
  }, [rows, selected]);

  const toggleOne = (r: TestCandidate) => {
    setSelected((prev) => {
      const next = new Map(prev);
      if (next.has(r.key)) next.delete(r.key);
      else next.set(r.key, r);
      return next;
    });
  };

  const selectAllFiltered = () => {
    if (allSelectedState === 'all') {
      setSelected(new Map());
    } else {
      setSelected(new Map(rows.map((r) => [r.key, r])));
    }
  };

  const invalidate = () => {
    setSelected(new Map());
    void qc.invalidateQueries({ queryKey: ['admin', 'test-records'] });
    void qc.invalidateQueries({ queryKey: ['admin', 'data-management'] });
  };

  const cancelMut = useMutation({
    mutationFn: () =>
      api.post<{ cancelled: number; message: string }>('/admin/data-management/test-records/bulk-cancel', {
        items: [...selected.values()].map((r) => ({ entity: r.entity, id: r.id })),
        reason: reason.trim(),
      }),
    onSuccess: (res) => {
      toast.success('Test records cancelled', res.message);
      setCancelOpen(false);
      setReason('');
      invalidate();
    },
    onError: (err) => toast.fromError(err),
  });

  const deleteMut = useMutation({
    mutationFn: () =>
      api.post<{ deleted: number; message: string }>('/admin/data-management/test-records/bulk-delete', {
        items: [...selected.values()].map((r) => ({ entity: r.entity, id: r.id })),
        reason: reason.trim(),
        confirm: confirmText.trim(),
      }),
    onSuccess: (res) => {
      toast.success('Test records permanently deleted', res.message);
      setDeleteOpen(false);
      setReason('');
      setConfirmText('');
      invalidate();
    },
    onError: (err) => toast.fromError(err),
  });

  const repairSeqMut = useMutation({
    mutationFn: () =>
      api.post<{ repaired: number; message: string }>('/admin/data-management/test-records/repair-sequences', {
        dryRun: false,
        confirm: confirmText.trim(),
        reason: reason.trim() || 'Realigned occupied sequence numbers after test-record cleanup',
      }),
    onSuccess: (res) => {
      toast.success('Sequences repaired', res.message);
      setRepairOpen(false);
      setReason('');
      setConfirmText('');
      invalidate();
    },
    onError: (err) => toast.fromError(err),
  });

  const selectedList = [...selected.values()];
  const cancellableSelected = selectedList.filter((r) => !r.alreadyCancelled);

  return (
    <Card style={{ marginTop: 'var(--sp-4)' }}>
      <CardHeader
        icon={<Sparkles size={16} />}
        title="AI / Test-Record Cleanup & Sequence Repair"
        subtitle="Detects test/E2E/demo records while protecting genuine Google Sheet and employee entries. Preview, bulk-cancel, purge with audit trail, and realign occupied numbering sequences."
        actions={
          <div className="row" style={{ gap: 'var(--sp-2)' }}>
            {seqWithGap.length > 0 && (
              <Button
                variant="secondary"
                size="sm"
                icon={<Wrench size={13} />}
                onClick={() => {
                  setReason('Realign occupied sequence numbers after test-record cleanup');
                  setConfirmText('');
                  setRepairOpen(true);
                }}
              >
                Repair {seqWithGap.length} Sequence(s)
              </Button>
            )}
            <Button variant="ghost" size="sm" icon={<RefreshCw size={13} />} onClick={() => void list.refetch()}>
              Refresh
            </Button>
          </div>
        }
      />
      <CardBody>
        <div className="form-grid" style={{ marginBottom: 'var(--sp-3)' }}>
          <Field label="Entity type">
            <Select
              value={entity}
              options={Object.entries(ENTITY_LABELS).map(([value, label]) => ({ value, label }))}
              onChange={(e) => {
                setEntity(e.target.value as 'all' | CleanupEntity);
                setSelected(new Map());
              }}
            />
          </Field>
          <Field label="Status">
            <Select
              value={status}
              options={[
                { value: 'all', label: 'All flagged records' },
                { value: 'open', label: 'Active / Not cancelled' },
                { value: 'cancelled', label: 'Already cancelled / inactive' },
              ]}
              onChange={(e) => {
                setStatus(e.target.value as 'all' | 'open' | 'cancelled');
                setSelected(new Map());
              }}
            />
          </Field>
          <Field label="Search">
            <div style={{ position: 'relative' }}>
              <Search size={14} style={{ position: 'absolute', left: 10, top: 10, color: 'var(--text-faint)' }} />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Doc no, remarks, item…"
                style={{ paddingLeft: 30 }}
              />
            </div>
          </Field>
        </div>

        <SelectionBar
          empty={selected.size === 0}
          text={selected.size === 0
            ? `${count(rows.length)} flagged test record(s) found (${count(list.data?.counts.activeOrOpen ?? 0)} open, ${count(list.data?.counts.cancelled ?? 0)} cancelled)`
            : `${count(selected.size)} test record(s) selected`}
          sub="Sheet-imported rows without seed_tag are never flagged here."
        >
          {rows.length > 0 && (
            <Button variant="secondary" size="sm" onClick={selectAllFiltered}>
              {allSelectedState === 'all' ? 'Clear selection' : `Select all ${count(rows.length)} filtered`}
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            icon={<XCircle size={13} />}
            disabled={cancellableSelected.length === 0}
            onClick={() => {
              setReason('');
              setCancelOpen(true);
            }}
          >
            Cancel selected ({cancellableSelected.length})…
          </Button>
          <Button
            variant="danger"
            size="sm"
            icon={<Trash2 size={13} />}
            disabled={selected.size === 0}
            onClick={() => {
              setReason('');
              setConfirmText('');
              setDeleteOpen(true);
            }}
          >
            Permanently delete ({selected.size})…
          </Button>
        </SelectionBar>

        <div style={{ marginTop: 'var(--sp-3)' }}>
          {list.isLoading ? (
            <LoadingBlock label="Scanning database for test records and sequence gaps…" />
          ) : rows.length === 0 ? (
            <EmptyState
              title="No AI / test records found"
              message="No test, demo, or E2E records matched the current filter."
            />
          ) : (
            <div className="table-wrap" style={{ maxHeight: 420, overflowY: 'auto' }}>
              <table className="table table-compact">
                <thead>
                  <tr>
                    <th style={{ width: 38 }}>
                      <TriCheck state={allSelectedState} onChange={selectAllFiltered} label="Select all filtered test records" />
                    </th>
                    <th>Type</th>
                    <th>Document / Code</th>
                    <th>Date</th>
                    <th>Status</th>
                    <th>Detection basis &amp; details</th>
                    <th>Dependencies</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => {
                    const checked = selected.has(r.key);
                    return (
                      <tr key={r.key} onClick={() => toggleOne(r)} style={{ cursor: 'pointer' }}>
                        <td onClick={(e) => e.stopPropagation()}>
                          <TriCheck state={checked ? 'all' : 'none'} onChange={() => toggleOne(r)} label={`Select ${r.docNo}`} />
                        </td>
                        <td><Badge tone="neutral" plain>{ENTITY_LABELS[r.entity]}</Badge></td>
                        <td className="cell-code">{r.docNo}</td>
                        <td style={{ whiteSpace: 'nowrap' }}>{r.docDate ? formatDate(r.docDate) : '—'}</td>
                        <td><Badge tone={r.alreadyCancelled ? 'closed' : 'warning'}>{r.status}</Badge></td>
                        <td>
                          <div style={{ fontWeight: 500 }}>{r.summary}</div>
                          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>
                            {r.matchedReason}{r.createdByName ? ` · Created by ${r.createdByName}` : ''}
                          </div>
                        </td>
                        <td style={{ fontSize: 'var(--text-xs)' }}>
                          {r.canHardDelete ? (
                            <Badge tone="success" plain>Safe to delete</Badge>
                          ) : (
                            <span style={{ color: 'var(--warning-700)' }}>{r.blockingReasons.join(' ')}</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {sequences.length > 0 && (
          <div style={{ marginTop: 'var(--sp-4)' }}>
            <div style={{ fontWeight: 600, fontSize: 'var(--text-sm)', marginBottom: 'var(--sp-2)' }}>
              Occupied Number &amp; Document Sequence Check ({seqWithGap.length} with occupied gap)
            </div>
            <div className="table-wrap" style={{ maxHeight: 220, overflowY: 'auto' }}>
              <table className="table table-compact">
                <thead>
                  <tr>
                    <th>Doc Type</th>
                    <th>Prefix</th>
                    <th className="right">Highest Existing</th>
                    <th className="right">Current Next Counter</th>
                    <th className="right">Recommended Next</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {sequences.map((s) => {
                    const hasGap = s.currentNext !== s.recommendedNext;
                    return (
                      <tr key={`${s.docType}:${s.periodKey}`}>
                        <td>{s.docType}</td>
                        <td className="cell-code">{s.prefix}</td>
                        <td className="right num">{s.maxExisting}</td>
                        <td className="right num">{s.currentNext}</td>
                        <td className="right num">{s.recommendedNext}</td>
                        <td>
                          {/* p7-del: counters only go up; numbers issued and then deleted are never reissued. */}
                          {hasGap
                            ? <Badge tone="warning">Below the highest number: raise by {s.recommendedNext - s.currentNext}</Badge>
                            : s.gapCount > 0
                              ? <Badge tone="info" plain title="Issued, then deleted: never issued again">{s.gapCount} issued number(s) not reused</Badge>
                              : <Badge tone="success" plain>Aligned</Badge>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </CardBody>

      <Modal
        open={cancelOpen}
        onClose={() => setCancelOpen(false)}
        title={`Cancel ${cancellableSelected.length} test record(s)?`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setCancelOpen(false)} disabled={cancelMut.isPending}>Close</Button>
            <Button variant="danger" loading={cancelMut.isPending} onClick={() => cancelMut.mutate()}>
              Confirm Cancel
            </Button>
          </>
        }
      >
        <Banner tone="warning">
          This marks {cancellableSelected.length} uncancelled test record(s) as CANCELLED / INACTIVE and writes each act to the audit trail.
        </Banner>
        <div style={{ marginTop: 'var(--sp-3)' }}>
          <Field label="Reason (optional)">
            <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Optional — e.g. Cleaning E2E test documents" />
          </Field>
        </div>
      </Modal>

      <Modal
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title={`Permanently delete ${selected.size} test record(s)?`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteOpen(false)} disabled={deleteMut.isPending}>Cancel</Button>
            <Button
              variant="danger"
              loading={deleteMut.isPending}
              disabled={confirmText.trim() !== 'DELETE TEST RECORDS'}
              onClick={() => deleteMut.mutate()}
            >
              Permanently Delete
            </Button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
          <div className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
            <ShieldAlert size={24} color="var(--danger-600)" style={{ flexShrink: 0 }} />
            <div style={{ fontSize: 'var(--text-xs)', lineHeight: 1.5 }}>
              Deletes {selected.size} flagged test record(s) in dependency order (GRN → PO → Indent → Direct Issue / Requisition) inside one transaction. Any record still referenced by un-selected or real documents is refused safely. Full deleted snapshots are preserved in the audit log.
            </div>
          </div>
          <Field label="Reason (optional)">
            <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Optional — e.g. Removing E2E test documents" />
          </Field>
          <Field label='Type "DELETE TEST RECORDS" to confirm' required>
            <Input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} placeholder="DELETE TEST RECORDS" />
          </Field>
        </div>
      </Modal>

      <Modal
        open={repairOpen}
        onClose={() => setRepairOpen(false)}
        title="Repair occupied document sequences"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRepairOpen(false)} disabled={repairSeqMut.isPending}>Cancel</Button>
            <Button
              variant="primary"
              loading={repairSeqMut.isPending}
              disabled={confirmText.trim() !== 'REPAIR SEQUENCES'}
              onClick={() => repairSeqMut.mutate()}
            >
              Align Sequences
            </Button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
          <Banner tone="info">
            Raises each counter that is not above the highest existing document number to (that number + 1). A counter is never lowered: a number once issued, even if its document was deleted, is not issued again.
          </Banner>
          <Field label="Reason">
            <Input value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <Field label='Type "REPAIR SEQUENCES" to confirm' required>
            <Input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} placeholder="REPAIR SEQUENCES" />
          </Field>
        </div>
      </Modal>
    </Card>
  );
}
