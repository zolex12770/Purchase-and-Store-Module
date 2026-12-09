/**
 * ERP stock movements -> the five inventory workbooks (migration 080).
 *
 * Owner, 2-Dec-2026: whatever is issued or received must reach every sheet. Each ERP movement is appended
 * as a marked row ("ERP-<doc no>/<line>") to the register its workbook's live-stock formula sums, read
 * back, then confirmed by the inventory sync. This panel shows the switches (changed in Settings by a
 * system administrator once the owner confirms), the count of entries per state and workbook, the entries
 * waiting for a person (with Retry, and "retry in workbook X" for an item listed in several), and the
 * reconciliation: per item, the ERP's live stock against each workbook's live figure.
 *
 * "Possible copy in the register" (review of 2-Dec): a store-typed register row that only coincides with an
 * ERP movement (same item, direction, quantity, nearby date) is never taken as that movement automatically —
 * the movement stays counted and a person decides here: "It is on the sheet" (pick the row) or "Not on the
 * sheet" (those rows are other movements; never suggested again). Both need a reason and are audited.
 *
 * Migration 130: the financial year the workbooks hold. A movement dated in another FY is never written (it
 * waits as "Needs a decision", OTHER_FY); a system administrator changes the year at the rollover here.
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, RotateCcw, Upload, Boxes } from 'lucide-react';
import { api, ApiError, qs } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { Badge, Button, Card, CardBody, CardHeader, Input, LoadingBlock, Select, Tabs } from '../../components/ui';
import { formatDateTime, qty } from '../../lib/format';
import type { Tone } from '../../lib/status';

type Category = 'GENERAL' | 'RM' | 'TRADING' | 'FG' | 'WIP';
type EntryStatus = 'PENDING' | 'SYNCING' | 'CONFIRMED' | 'FAILED' | 'NEEDS_DECISION' | 'COVERED_BY_STORE_GRN';
interface Counts { pending: number; written: number; confirmed: number; failed: number; needsDecision: number; coveredByStoreGrn?: number }
interface Workbook {
  category: Category;
  switchedOn: boolean;
  spreadsheetId: string | null;
  registers: Array<{ tab: string; writable: boolean; why: string | null }>;
  counts: Counts;
  lastWrittenAt: string | null;
  lastConfirmedAt: string | null;
}
interface Status {
  enabled: boolean;
  liveSync: boolean;
  targetSource: 'INVENTORY_SHEET_IDS' | 'PRODUCTION' | null;
  targetProblem: string | null;
  blockedBecause: string | null;
  totals: Counts;
  oldestWaitingAt: string | null;
  decisions: Array<{ decision_code: string; n: number }>;
  workbooks: Workbook[];
  financialYear?: string | null;
  financialYearProblem?: string | null;
}
interface Entry {
  id: number; movement_type: string; item_code: string; item_name: string; uom: string | null; signed_qty: number;
  doc_no: string; doc_date: string; marker: string; category: Category | null; tab: string | null; sheet_row: number | null;
  status: EntryStatus; decision_code: string | null; attempts: number; last_error: string | null; next_attempt_at: string;
  enqueued_at: string; written_at: string | null; confirmed_at: string | null; confirmed_via: string | null;
  verify: { candidates?: Array<{ txnId: number; txnNo: string; sheetRef: string | null; sheetDate: string; category: Category }> } | null;
}
type ReconStatus = 'MATCHED' | 'WAITING_FOR_SHEET' | 'DIFFERENT' | 'NOT_IN_SHEETS' | 'UNIT_MISMATCH';
interface ReconRow {
  itemId: number; itemCode: string; itemName: string; uom: string | null; erpLive: number;
  workbooks: Array<{ category: Category; uom: string | null; live: number; counted: boolean }>;
  sheetTotal: number; erpPending: number; pendingDocuments: string; expected: number; difference: number;
  outbox: { pending: number; written: number; failed: number; needsDecision: number };
  status: ReconStatus;
}
interface Recon { rows: ReconRow[]; total: number; summary: Record<ReconStatus, number>; sheetsReadAt: Record<string, string | null> }

const BASE = '/google-sync/inventory-writeback';
const WORKBOOK: Record<Category, string> = { GENERAL: 'General Store', RM: 'Raw Material', TRADING: 'Trading', FG: 'Finished Goods', WIP: 'WIP' };
const STATUS_LABEL: Record<EntryStatus, string> = {
  PENDING: 'Waiting to be written', SYNCING: 'Written, waiting for the sync', CONFIRMED: 'On the sheet (confirmed)',
  FAILED: 'Failed (retried)', NEEDS_DECISION: 'Needs a decision',
  // Migration 112: an ERP GRN of General / RM reaches the sheet through the Store GRN master.
  COVERED_BY_STORE_GRN: 'Via the Store GRN master',
};
const STATUS_TONE: Record<EntryStatus, Tone> = {
  PENDING: 'pending', SYNCING: 'info', CONFIRMED: 'success', FAILED: 'danger', NEEDS_DECISION: 'warning', COVERED_BY_STORE_GRN: 'info',
};
const RECON_LABEL: Record<ReconStatus, string> = {
  MATCHED: 'In step', WAITING_FOR_SHEET: 'ERP movements not on the sheet yet', DIFFERENT: 'Differs', NOT_IN_SHEETS: 'In no workbook',
  UNIT_MISMATCH: 'Workbook counts another unit',
};
const RECON_TONE: Record<ReconStatus, Tone> = { MATCHED: 'success', WAITING_FOR_SHEET: 'info', DIFFERENT: 'danger', NOT_IN_SHEETS: 'neutral', UNIT_MISMATCH: 'warning' };
const entryStatus = (e: Entry): EntryStatus => (e.status === 'SYNCING' && !e.written_at ? 'PENDING' : e.status);

export function InventoryWritebackPanel() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const admin = can('sync.admin');
  const systemAdmin = can('system.admin');
  const [fyDraft, setFyDraft] = useState<string | null>(null);
  const [filter, setFilter] = useState<'NEEDS_DECISION' | 'FAILED' | 'PENDING' | 'SYNCING' | 'CONFIRMED' | 'COVERED_BY_STORE_GRN' | 'ALL'>('NEEDS_DECISION');
  const [search, setSearch] = useState('');
  const [reconSearch, setReconSearch] = useState('');
  const [onlyDifferences, setOnlyDifferences] = useState(true);
  const [chosen, setChosen] = useState<Record<number, Category | ''>>({});
  const [pickedRow, setPickedRow] = useState<Record<number, string>>({});
  const [reasons, setReasons] = useState<Record<number, string>>({});

  const status = useQuery({
    queryKey: ['sync', 'inventory-writeback', 'status'],
    queryFn: () => api.get<Status>(`${BASE}/status`),
    refetchInterval: 30_000,
  });
  const entries = useQuery({
    queryKey: ['sync', 'inventory-writeback', 'entries', filter, search],
    queryFn: () => api.get<Entry[]>(`${BASE}/entries${qs({ status: filter === 'ALL' ? undefined : filter, search: search.trim() || undefined, limit: 100 })}`),
    refetchInterval: 30_000,
  });
  const recon = useQuery({
    queryKey: ['sync', 'inventory-writeback', 'recon', reconSearch, onlyDifferences],
    queryFn: () => api.get<Recon>(`${BASE}/reconciliation${qs({ search: reconSearch.trim() || undefined, onlyDifferences, limit: 100 })}`),
  });
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['sync', 'inventory-writeback'] }); };
  const fail = (title: string) => (e: unknown) => toast.error(title, e instanceof ApiError ? e.message : String(e));

  const run = useMutation({
    mutationFn: () => api.post<{ written: number; failed: number; decisions: number }>(`${BASE}/run`),
    onSuccess: (r) => {
      (r.failed || r.decisions ? toast.error : toast.success)(
        'Inventory sheets',
        `${r.written} movement(s) written and read back${r.failed ? `, ${r.failed} failed (retried)` : ''}${r.decisions ? `, ${r.decisions} need a decision` : ''}.`,
      );
      refresh();
    },
    onError: fail('Nothing written'),
  });
  const retry = useMutation({
    mutationFn: (v: { ids: number[]; category?: Category }) => api.post<{ retried: number; rerouted: number }>(`${BASE}/retry`, v),
    onSuccess: (r) => { toast.success('Queued again', `${r.retried + r.rerouted} entr${r.retried + r.rerouted === 1 ? 'y' : 'ies'} will be written at the next pass.`); refresh(); },
    onError: fail('Not queued'),
  });

  const saveFy = useMutation({
    mutationFn: (financialYear: string) => api.put<{ financialYear: string; setAside: number }>(`${BASE}/financial-year`, { financialYear }),
    onSuccess: (r) => {
      toast.success('Financial year saved', `The workbooks hold FY ${r.financialYear}; ${r.setAside} waiting movement(s) of another year set aside.`);
      setFyDraft(null);
      refresh();
    },
    onError: fail('Financial year not saved'),
  });

  const onSheet = useMutation({
    mutationFn: (v: { id: number; sheetTxnId: number; reason: string }) =>
      api.post(`${BASE}/entries/${v.id}/on-sheet`, { sheetTxnId: v.sheetTxnId, reason: v.reason }),
    onSuccess: () => { toast.success('Confirmed', 'The movement is counted once, through the sheet.'); refresh(); },
    onError: fail('Not confirmed'),
  });
  const notOnSheet = useMutation({
    mutationFn: (v: { id: number; reason: string }) => api.post(`${BASE}/entries/${v.id}/not-on-sheet`, { reason: v.reason }),
    onSuccess: () => { toast.success('Kept as an ERP movement', 'Those register rows will not be suggested again.'); refresh(); },
    onError: fail('Not saved'),
  });

  const s = status.data;
  const t = s?.totals;
  return (
    <Card style={{ marginTop: 'var(--sp-4)' }}>
      <CardHeader
        icon={<Boxes size={16} />}
        title="ERP stock movements → inventory workbooks"
        subtitle="Issues, reversals, physical counts and ERP GRN receipts are added as marked rows to the register each workbook's live-stock formula sums, read back, and confirmed by the next inventory sync"
        actions={(
          <>
            <Button variant="ghost" size="xs" icon={<RefreshCw size={12} />} onClick={refresh}>Refresh</Button>{' '}
            <Button size="xs" variant="secondary" icon={<Upload size={12} />} disabled={!admin || run.isPending || Boolean(s?.blockedBecause)}
                    onClick={() => run.mutate()} title="Write the waiting movements now">Write now</Button>
          </>
        )}
      />
      <CardBody flush>
        {status.isLoading ? <LoadingBlock /> : status.isError || !s || !t ? (
          <div style={{ padding: 'var(--sp-4)', color: 'var(--danger-600)' }}>
            Could not load the inventory write-back status. <Button variant="ghost" size="xs" onClick={() => void status.refetch()}>Retry</Button>
          </div>
        ) : (
          <>
            <div style={{ padding: 'var(--sp-3) var(--sp-4)', display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', fontSize: 'var(--text-sm)' }}>
              <Badge tone={s.enabled ? 'success' : 'neutral'}>Write-back {s.enabled ? 'ON' : 'OFF'}</Badge>
              <Badge tone={s.liveSync ? 'success' : 'neutral'} plain>Live Sync {s.liveSync ? 'ON' : 'OFF'}</Badge>
              {s.targetSource === 'INVENTORY_SHEET_IDS' && <Badge tone="info" plain title="INVENTORY_SHEET_IDS names the workbooks written (test copies)">Writing to copies</Badge>}
              <Badge tone="pending" plain>{t.pending} waiting</Badge>
              <Badge tone="info" plain>{t.written} written, awaiting sync</Badge>
              <Badge tone="success" plain>{t.confirmed} confirmed</Badge>
              <Badge tone={t.failed ? 'danger' : 'neutral'} plain>{t.failed} failed</Badge>
              <Badge tone={t.needsDecision ? 'warning' : 'neutral'} plain>{t.needsDecision} need a decision</Badge>
              <Badge tone={s.financialYearProblem ? 'danger' : 'neutral'} plain
                     title="Movements dated in another financial year are never written (they wait as OTHER_FY)">
                FY {s.financialYear ?? '?'}
              </Badge>
              {systemAdmin && fyDraft === null && (
                <Button size="xs" variant="ghost" onClick={() => setFyDraft(s.financialYear ?? '')}>Change year</Button>
              )}
              {systemAdmin && fyDraft !== null && (
                <>
                  <Input value={fyDraft} onChange={(e) => setFyDraft(e.target.value)} placeholder="2026-27" aria-label="Financial year" style={{ width: 90 }} />
                  <Button size="xs" disabled={saveFy.isPending} onClick={() => saveFy.mutate(fyDraft.trim())}>Save</Button>
                  <Button size="xs" variant="ghost" onClick={() => setFyDraft(null)}>Cancel</Button>
                </>
              )}
            </div>
            {s.blockedBecause && (
              <div style={{ padding: '0 var(--sp-4) var(--sp-3)', color: 'var(--warning-700)', fontSize: 'var(--text-xs)' }}>
                Nothing is written now: {s.blockedBecause} The switches are inventory_sheet_writeback.enabled and inventory_sheet_writeback.categories (Settings, system administrator).
              </div>
            )}
            <div className="table-wrap">
              <table className="table table-compact">
                <thead>
                  <tr>
                    <th>Workbook</th><th className="center">Write-back</th><th>Registers written</th>
                    <th className="num">Waiting</th><th className="num">Written</th><th className="num">Confirmed</th>
                    <th className="num">Failed</th><th className="num">Decision</th><th>Last written</th>
                  </tr>
                </thead>
                <tbody>
                  {s.workbooks.map((w) => (
                    <tr key={w.category}>
                      <td className="cell-strong" title={w.spreadsheetId ?? 'No target spreadsheet on this server'}>{WORKBOOK[w.category]}</td>
                      <td className="center"><Badge tone={w.switchedOn ? 'success' : 'neutral'} plain>{w.switchedOn ? 'ON' : 'OFF'}</Badge></td>
                      <td style={{ fontSize: 'var(--text-xs)', maxWidth: 360 }}>
                        {w.registers.map((r) => (
                          <span key={r.tab} title={r.why ?? undefined} style={{ marginRight: 8, color: r.writable ? undefined : 'var(--text-tertiary)', textDecoration: r.writable ? undefined : 'line-through' }}>
                            {r.tab.trim()}
                          </span>
                        ))}
                      </td>
                      <td className="num">{w.counts.pending}</td>
                      <td className="num">{w.counts.written}</td>
                      <td className="num">{w.counts.confirmed}</td>
                      <td className="num" style={w.counts.failed ? { color: 'var(--danger-600)', fontWeight: 600 } : undefined}>{w.counts.failed}</td>
                      <td className="num" style={w.counts.needsDecision ? { color: 'var(--warning-700)', fontWeight: 600 } : undefined}>{w.counts.needsDecision}</td>
                      <td className="cell-muted">{w.lastWrittenAt ? formatDateTime(w.lastWrittenAt) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}

        <div style={{ borderTop: '1px solid var(--border-subtle)', padding: 'var(--sp-3) var(--sp-4) 0' }}>
          <Tabs
            ariaLabel="Inventory sheet entries"
            tabs={[
              { key: 'NEEDS_DECISION', label: 'Needs a decision', count: t?.needsDecision },
              { key: 'FAILED', label: 'Failed', count: t?.failed },
              { key: 'PENDING', label: 'Waiting', count: t?.pending },
              { key: 'SYNCING', label: 'Written', count: t?.written },
              { key: 'COVERED_BY_STORE_GRN', label: 'Via Store GRN', count: t?.coveredByStoreGrn },
              { key: 'CONFIRMED', label: 'Confirmed', count: t?.confirmed },
              { key: 'ALL', label: 'All' },
            ]}
            active={filter}
            onChange={(k) => setFilter(k as typeof filter)}
          />
          <div style={{ margin: 'var(--sp-2) 0', maxWidth: 320 }}>
            <Input placeholder="Item code, document or marker" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search entries" />
          </div>
        </div>
        {entries.isLoading ? <LoadingBlock /> : entries.isError ? (
          <div style={{ padding: 'var(--sp-3) var(--sp-4)', color: 'var(--danger-600)' }}>Could not load the entries.</div>
        ) : (
          <div className="table-wrap">
            <table className="table table-compact">
              <thead>
                <tr><th>Document</th><th>Item</th><th className="num">Qty</th><th>Workbook / tab / row</th><th>Status</th><th>Detail</th><th className="center">Action</th></tr>
              </thead>
              <tbody>
                {(entries.data ?? []).length === 0 && (
                  <tr><td colSpan={7} className="cell-muted" style={{ padding: 'var(--sp-3) var(--sp-4)' }}>No entries.</td></tr>
                )}
                {(entries.data ?? []).map((e) => {
                  const st = entryStatus(e);
                  const several = e.decision_code === 'SEVERAL_WORKBOOKS';
                  const possible = e.decision_code === 'POSSIBLE_DUPLICATE';
                  const candidates = e.verify?.candidates ?? [];
                  const reason = (reasons[e.id] ?? '').trim();
                  return (
                    <tr key={e.id}>
                      <td>
                        <div className="cell-code">{e.doc_no}</div>
                        <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>{e.movement_type.replace(/_/g, ' ').toLowerCase()} · {e.marker}</div>
                      </td>
                      <td><span className="cell-code">{e.item_code}</span> <span className="cell-muted">{e.item_name}</span></td>
                      <td className="num">{qty(e.signed_qty)} {e.uom ?? ''}</td>
                      <td className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>
                        {e.category ? WORKBOOK[e.category] : '—'}{e.tab ? ` · ${e.tab.trim()}` : ''}{e.sheet_row ? ` · row ${e.sheet_row}` : ''}
                      </td>
                      <td>
                        <Badge tone={STATUS_TONE[st]}>{STATUS_LABEL[st]}</Badge>
                        {e.attempts > 0 && <span className="cell-muted"> ×{e.attempts}</span>}
                        {e.confirmed_via === 'GRN_NO' && <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>by the store GRN number</div>}
                        {e.confirmed_via === 'STORE_TYPED_REF' && <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>typed by the store with the ERP number</div>}
                        {e.confirmed_via === 'MANUAL' && <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>confirmed by a person</div>}
                      </td>
                      <td style={{ fontSize: 'var(--text-xs)', maxWidth: 380, color: st === 'FAILED' ? 'var(--danger-600)' : undefined }}>
                        {e.last_error ?? (e.written_at ? `Written ${formatDateTime(e.written_at)}` : '')}
                      </td>
                      <td className="center" style={{ whiteSpace: 'nowrap' }}>
                        {possible && (
                          <div style={{ display: 'grid', gap: 4, minWidth: 260 }}>
                            <Select
                              aria-label="Register row that is this movement"
                              value={pickedRow[e.id] ?? ''}
                              onChange={(ev) => setPickedRow((p) => ({ ...p, [e.id]: ev.target.value }))}
                              placeholder="Register row…"
                              options={candidates.map((c) => ({ value: String(c.txnId), label: `${c.sheetRef ?? c.txnNo} · ${WORKBOOK[c.category] ?? c.category} · ${c.sheetDate}` }))}
                            />
                            <Input
                              placeholder="Reason (optional)"
                              value={reasons[e.id] ?? ''}
                              onChange={(ev) => setReasons((r) => ({ ...r, [e.id]: ev.target.value }))}
                              aria-label="Reason for the decision"
                            />
                            <div className="row" style={{ gap: 4, justifyContent: 'center' }}>
                              <Button
                                size="xs" variant="secondary"
                                disabled={!admin || onSheet.isPending || !pickedRow[e.id]}
                                title="The chosen register row is the store's copy of this ERP movement: count it once, through the sheet"
                                onClick={() => onSheet.mutate({ id: e.id, sheetTxnId: Number(pickedRow[e.id]), reason })}
                              >
                                It is on the sheet
                              </Button>
                              <Button
                                size="xs" variant="ghost"
                                disabled={!admin || notOnSheet.isPending}
                                title="The suggested rows are other movements: keep this ERP movement counted"
                                onClick={() => notOnSheet.mutate({ id: e.id, reason })}
                              >
                                Not on the sheet
                              </Button>
                            </div>
                          </div>
                        )}
                        {!possible && (st === 'FAILED' || st === 'NEEDS_DECISION') && (
                          <>
                            {several && (
                              <Select
                                aria-label="Workbook for this movement"
                                value={chosen[e.id] ?? ''}
                                onChange={(ev) => setChosen((c) => ({ ...c, [e.id]: ev.target.value as Category | '' }))}
                                placeholder="Workbook…"
                                options={(Object.keys(WORKBOOK) as Category[]).map((c) => ({ value: c, label: WORKBOOK[c] }))}
                              />
                            )}{' '}
                            <Button
                              size="xs" variant="ghost" icon={<RotateCcw size={12} />}
                              disabled={!admin || retry.isPending || (several && !chosen[e.id])}
                              title={several ? 'Write it to the workbook chosen' : 'Route and write again (a row already on the sheet is checked, never written twice)'}
                              onClick={() => retry.mutate({ ids: [e.id], category: several ? (chosen[e.id] || undefined) as Category | undefined : undefined })}
                            >
                              Retry
                            </Button>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div style={{ borderTop: '1px solid var(--border-subtle)', padding: 'var(--sp-3) var(--sp-4)' }}>
          <div style={{ fontWeight: 600, fontSize: 'var(--text-sm)', marginBottom: 6 }}>Reconciliation: ERP live stock against each workbook</div>
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', marginBottom: 8, lineHeight: 1.6 }}>
            Expected = the workbooks that count the item in its unit (as last read by the inventory sync) + the ERP movements not confirmed on a sheet yet.
            A difference is what the next inventory sync would change.
            {recon.data && ` In step ${recon.data.summary.MATCHED} · not on the sheet yet ${recon.data.summary.WAITING_FOR_SHEET} · differs ${recon.data.summary.DIFFERENT} · other unit ${recon.data.summary.UNIT_MISMATCH} · in no workbook ${recon.data.summary.NOT_IN_SHEETS}.`}
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <div style={{ maxWidth: 280, flex: '1 1 200px' }}>
              <Input placeholder="Item code or name" value={reconSearch} onChange={(e) => setReconSearch(e.target.value)} aria-label="Search items" />
            </div>
            <Button size="xs" variant={onlyDifferences ? 'primary' : 'secondary'} onClick={() => setOnlyDifferences((v) => !v)}>
              {onlyDifferences ? 'Showing items not in step' : 'Showing every item'}
            </Button>
          </div>
        </div>
        {recon.isLoading ? <LoadingBlock /> : recon.isError ? (
          <div style={{ padding: '0 var(--sp-4) var(--sp-3)', color: 'var(--danger-600)' }}>Could not load the reconciliation.</div>
        ) : (
          <div className="table-wrap">
            <table className="table table-compact">
              <thead>
                <tr><th>Item</th><th className="num">ERP live</th><th>Workbooks (live)</th><th className="num">ERP not on sheet</th><th className="num">Expected</th><th className="num">Difference</th><th>Status</th></tr>
              </thead>
              <tbody>
                {(recon.data?.rows ?? []).length === 0 && (
                  <tr><td colSpan={7} className="cell-muted" style={{ padding: 'var(--sp-3) var(--sp-4)' }}>{onlyDifferences ? 'Every item is in step.' : 'No items.'}</td></tr>
                )}
                {(recon.data?.rows ?? []).map((r) => (
                  <tr key={r.itemId}>
                    <td><span className="cell-code">{r.itemCode}</span> <span className="cell-muted">{r.itemName}</span></td>
                    <td className="num">{qty(r.erpLive)} {r.uom ?? ''}</td>
                    <td style={{ fontSize: 'var(--text-xs)' }}>
                      {r.workbooks.length === 0 ? '—' : r.workbooks.map((w) => (
                        <span key={w.category} style={{ marginRight: 8, textDecoration: w.counted ? undefined : 'line-through' }}
                              title={w.counted ? undefined : 'Counted in another unit: not added to the ERP figure'}>
                          {WORKBOOK[w.category]} {qty(w.live)} {w.uom ?? ''}
                        </span>
                      ))}
                    </td>
                    <td className="num" title={r.pendingDocuments || undefined}>{r.erpPending ? qty(r.erpPending) : '—'}</td>
                    <td className="num">{qty(r.expected)}</td>
                    <td className="num" style={r.difference ? { color: 'var(--danger-600)', fontWeight: 600 } : undefined}>{r.difference ? qty(r.difference) : '0'}</td>
                    <td><Badge tone={RECON_TONE[r.status]} plain>{RECON_LABEL[r.status]}</Badge></td>
                  </tr>
                ))}
              </tbody>
            </table>
            {recon.data && recon.data.total > recon.data.rows.length && (
              <div className="cell-muted" style={{ padding: 'var(--sp-2) var(--sp-4)', fontSize: 'var(--text-xs)' }}>
                Showing {recon.data.rows.length} of {recon.data.total}; search to narrow.
              </div>
            )}
          </div>
        )}
      </CardBody>
    </Card>
  );
}
