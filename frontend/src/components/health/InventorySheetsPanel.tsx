/**
 * System Health › Inventory sheets: the five category stock sheets (backend
 * inventory/sync-engine.ts). Per category, the last attempt and the last success,
 * the tabs the safety check blocked with its reason, and the rows waiting in
 * quarantine; a refresh of one category or all, or a dry run, through the inventory
 * sync endpoints, whose result is shown as the server gave it, blocked tabs included.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Boxes, Play, RefreshCw } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../Toast';
import { Badge, Banner, Button, Card, CardBody, CardHeader, DetailGrid, DetailItem, EmptyState, StatusBadge } from '../ui';
import { count, text } from '../../lib/format';
import { describeSync } from '../../lib/describeSync';
import {
  blockedTabsOf, everyMinutes, formatIst, inventoryRunHeadline,
  type Diagnostics, type InventoryCategory, type InventoryRunResult,
} from './healthModel';

type Inventory = Diagnostics['inventorySync'];
type Scope = InventoryCategory | 'ALL';

interface LastRun { scope: Scope; dryRun: boolean; results: InventoryRunResult[]; at: string }

export function InventorySheetsPanel({ data, onShowQuarantine }: {
  data: Inventory;
  /** Opens the quarantine list below on one category's pending rows. */
  onShowQuarantine: (category: InventoryCategory) => void;
}) {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const [lastRun, setLastRun] = useState<LastRun | null>(null);
  // The inventory sync endpoints ask for inventory.adjust, which an administrator may not hold.
  const canRefresh = can('inventory.adjust');

  const refresh = useMutation({
    mutationFn: ({ scope, dryRun }: { scope: Scope; dryRun: boolean }) => (scope === 'ALL'
      ? api.post<InventoryRunResult[]>('/inventory/sync-all', { dryRun })
      : api.post<InventoryRunResult>(`/inventory/sync/${scope}`, { dryRun }).then((r) => [r])),
    onSuccess: (results, { scope, dryRun }) => {
      setLastRun({ scope, dryRun, results, at: new Date().toISOString() });
      const head = inventoryRunHeadline(results, dryRun);
      if (head.tone === 'success') toast.success(head.title);
      else if (head.tone === 'attention') toast.warning(head.title, 'The result is shown under Inventory sheets.');
      else toast.error(head.title, 'The result is shown under Inventory sheets.');
      void qc.invalidateQueries({ queryKey: ['system-health'] });
      if (!dryRun) {
        void qc.invalidateQueries({ queryKey: ['inventory-overview'] });
        void qc.invalidateQueries({ queryKey: ['inventory-stock'] });
        void qc.invalidateQueries({ queryKey: ['inventory-category-summary'] });
        void qc.invalidateQueries({ queryKey: ['inventory-category-items'] });
        void qc.invalidateQueries({ queryKey: ['inventory-category-txns'] });
        void qc.invalidateQueries({ queryKey: ['inventory-quarantine'] });
      }
    },
    onError: (err) => toast.fromError(err, 'The inventory sheets were not refreshed'),
  });

  const busy = data.running || refresh.isPending;
  const pendingFor = (scope: Scope, dryRun: boolean) =>
    refresh.isPending && refresh.variables?.scope === scope && refresh.variables?.dryRun === dryRun;
  const go = (scope: Scope, dryRun: boolean) => refresh.mutate({ scope, dryRun });

  return (
    <Card>
      <CardHeader
        icon={<Boxes size={16} />}
        title="Inventory sheets"
        subtitle="The stock sheets of raw material, finished goods, trading, work in progress and general stores"
        actions={canRefresh ? (
          <>
            <Button variant="secondary" size="sm" icon={<Play size={13} />} disabled={busy} loading={pendingFor('ALL', true)}
                    title={data.running ? 'A refresh is in progress.' : 'Read every category without changing anything'} onClick={() => go('ALL', true)}>
              Dry run
            </Button>
            <Button variant="primary" size="sm" icon={<RefreshCw size={13} />} disabled={busy} loading={pendingFor('ALL', false)}
                    title={data.running ? 'A refresh is in progress.' : undefined} onClick={() => go('ALL', false)}>
              Refresh all
            </Button>
          </>
        ) : undefined}
      />
      <CardBody>
        <div className="stack" style={{ gap: 'var(--space-5)' }}>
          <DetailGrid cols={4}>
            <DetailItem label="Automatic refresh">
              <Badge tone={data.automatic ? 'success' : 'neutral'}>{data.automatic ? 'On' : 'Off'}</Badge>
              {can('system.admin') && <div className="cell-muted">Changed in <Link to="/admin/settings">Admin › Settings</Link>.</div>}
            </DetailItem>
            <DetailItem label="Interval">{everyMinutes(data.intervalMinutes)}</DetailItem>
            <DetailItem label="Running now">{data.running ? <Badge tone="info">Running</Badge> : 'No'}</DetailItem>
            <DetailItem label="Next automatic refresh">
              {data.automatic ? (data.nextRunAt ? formatIst(data.nextRunAt) : 'Not scheduled yet') : 'Automatic refresh is off'}
            </DetailItem>
          </DetailGrid>

          {!canRefresh && (
            <div className="cell-muted">Refreshing the inventory sheets from here needs the inventory adjustment right.</div>
          )}

          {lastRun && <LastRunResult run={lastRun} />}

          {data.categories.length === 0 ? (
            <EmptyState title="No inventory category reported" message="No inventory sheet has been read on this server yet." />
          ) : (
            <div className="table-wrap">
              <table className="table table-compact">
                <thead>
                  <tr>
                    <th>Category</th><th>Last attempt</th><th>Last success</th><th>Blocked tabs</th>
                    <th className="right">Rows waiting</th><th>Note</th>{canRefresh && <th />}
                  </tr>
                </thead>
                <tbody>
                  {data.categories.map((c) => (
                    <tr key={c.category}>
                      <td className="cell-strong">{c.category}</td>
                      <td>
                        {c.lastAttemptAt ? (
                          <>
                            <span className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                              {c.lastAttemptStatus && <StatusBadge status={c.lastAttemptStatus} />}
                              <span>{formatIst(c.lastAttemptAt)}</span>
                            </span>
                            {c.lastAttemptMode && <div className="cell-muted">{c.lastAttemptMode.toLowerCase().replace(/_/g, ' ')}</div>}
                          </>
                        ) : <span className="cell-muted">Never</span>}
                      </td>
                      <td>{c.lastSuccessAt ? formatIst(c.lastSuccessAt) : <span className="cell-muted">Never</span>}</td>
                      <td className="cell-wrap" style={{ minWidth: 220 }}>
                        {c.blockedTabs.length === 0 ? <span className="cell-muted">None</span> : (
                          <ul style={{ margin: 0, paddingLeft: 16 }}>
                            {c.blockedTabs.map((b) => (
                              <li key={b.tab}><Badge tone="danger">Blocked</Badge> <strong>{b.tab}</strong>: {b.message}</li>
                            ))}
                          </ul>
                        )}
                      </td>
                      <td className="right num">
                        {c.quarantinePending > 0 ? (
                          <Button variant="link" size="sm" onClick={() => onShowQuarantine(c.category)} title="Show these rows in the quarantine list">
                            {count(c.quarantinePending)}
                          </Button>
                        ) : count(c.quarantinePending)}
                      </td>
                      <td className="cell-wrap" style={{ minWidth: 180 }}>{text(c.message)}</td>
                      {canRefresh && (
                        <td className="right" style={{ whiteSpace: 'nowrap' }}>
                          <Button variant="ghost" size="sm" disabled={busy} loading={pendingFor(c.category, true)} onClick={() => go(c.category, true)}>
                            Dry run
                          </Button>
                          <Button variant="ghost" size="sm" disabled={busy} loading={pendingFor(c.category, false)} onClick={() => go(c.category, false)}>
                            Refresh
                          </Button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </CardBody>
    </Card>
  );
}

/** What the refresh started here reported, category by category, blocked tabs and failures included. */
function LastRunResult({ run }: { run: LastRun }) {
  const head = inventoryRunHeadline(run.results, run.dryRun);
  return (
    <Banner tone={head.tone === 'success' ? 'info' : head.tone} block>
      <div className="banner-title">{head.title}</div>
      <div className="banner-text">Started here at {formatIst(run.at)}.</div>
      <ul style={{ margin: 'var(--space-2) 0 0', paddingLeft: 18 }}>
        {run.results.map((r) => {
          const blocked = blockedTabsOf(r);
          return (
            <li key={r.category} style={{ marginBottom: 4 }}>
              <span className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                <strong>{r.category}</strong>
                <StatusBadge status={r.status} />
                {r.status !== 'FAILED' && <span>{describeSync(r)}</span>}
              </span>
              {/* A blocked run's error message is its blocked tabs' messages: listed once, below. */}
              {r.errorMessage && blocked.length === 0 && <div className="cell-wrap">{r.errorMessage}</div>}
              {blocked.length > 0 && (
                <ul style={{ margin: '2px 0 0', paddingLeft: 18 }}>
                  {blocked.map((b) => (
                    <li key={b.tab}><strong>{b.tab}</strong> {run.dryRun ? 'would not be applied' : 'was not applied'}: {b.message}</li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </Banner>
  );
}
