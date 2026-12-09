/**
 * Admin › System Health (sync.admin or system.admin; backend system-health routes).
 *
 * The one screen behind the top bar's data status: whether the business sheets and
 * the inventory sheets are current, what needs attention and what to do about it,
 * and the replica and backups. Everything technical the other screens leave out
 * for their users is here, for the administrator who acts on it.
 */
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Archive, Copy, RefreshCw, ShieldCheck } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { PageHeader } from '../../layout/AppShell';
import {
  Badge, Banner, Button, Card, CardBody, CardHeader, DetailGrid, DetailItem, ErrorState, LoadingBlock, StatusBadge,
} from '../../components/ui';
import { LiveDataVerifyModal } from '../../components/LiveDataVerifyModal';
import { BusinessSheetsPanel } from '../../components/health/BusinessSheetsPanel';
import { InventorySheetsPanel } from '../../components/health/InventorySheetsPanel';
// p3-invsheet: the ERP-owned Inventory Database spreadsheet (status sync.view, actions sync.admin)
import { InventoryDbPanel } from '../../components/health/InventoryDbPanel';
import { QuarantineList, PENDING_QUARANTINE, type QuarantineFilter } from '../../components/health/QuarantineList';
import { dataStatusLook, formatIst, type Diagnostics } from '../../components/health/healthModel';
import { count, text } from '../../lib/format';

const QUARANTINE_ID = 'system-health-quarantine';

/** What each overall state asks of the administrator. */
const STATE_HINT: Record<string, string> = {
  UP_TO_DATE: 'Both kinds of sheet were read on time. Refused rows, open issues and quarantined rows below are for review.',
  UPDATING: 'A refresh is running now. This screen updates itself every minute.',
  DELAYED: 'A sheet has not been read on time: the business sheet within two sync intervals, or an inventory category (late or with a blocked tab). Open issues and quarantined rows below are for review and do not change this state.',
  ERROR: 'The last refresh failed, or a sheet tab could not be read from Google (quota or network). The next scheduled check retries.',
  // Servers before p7/live.
  ATTENTION: 'Something below needs an administrator: a failed or late run, an open sheet issue, a blocked inventory tab or a row waiting in quarantine.',
  NOT_CONFIGURED: 'Live Sync is switched off, or no Google connection is configured, so the sheets are not read automatically.',
};

export default function SystemHealth() {
  const { can } = useAuth();
  const navigate = useNavigate();
  const [verifyOpen, setVerifyOpen] = useState(false);
  const [quarantine, setQuarantine] = useState<QuarantineFilter>(PENDING_QUARANTINE);

  const diag = useQuery({
    queryKey: ['system-health', 'diagnostics'],
    queryFn: () => api.get<Diagnostics>('/system-health/diagnostics'),
    refetchInterval: 60_000,
  });
  const d = diag.data;

  const showQuarantine = (category: QuarantineFilter['category']) => {
    setQuarantine({ ...PENDING_QUARANTINE, category });
    document.getElementById(QUARANTINE_ID)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <>
      <PageHeader
        title="System Health"
        subtitle="Whether the business and inventory sheets are current, and what needs an administrator"
        breadcrumbs={[{ label: 'Admin' }, { label: 'System Health' }]}
        actions={
          <>
            <Button variant="ghost" size="sm" icon={<RefreshCw size={13} />} loading={diag.isFetching && !diag.isLoading} onClick={() => void diag.refetch()}>
              Check again
            </Button>
            {can('sync.view') && (
              <Button variant="secondary" size="sm" onClick={() => navigate('/admin/sync')}>Google Sheets sync</Button>
            )}
            {can('sync.admin') && (
              <Button variant="secondary" size="sm" icon={<ShieldCheck size={13} />} onClick={() => setVerifyOpen(true)}>Verify against the sheets</Button>
            )}
          </>
        }
      />

      {diag.isLoading ? (
        <LoadingBlock label="Checking every data feed…" />
      ) : !d ? (
        <Card><ErrorState error={diag.error} onRetry={() => void diag.refetch()} title="Could not check the system's health" /></Card>
      ) : (
        <div className="stack" style={{ gap: 'var(--space-4)' }}>
          {diag.isError && (
            <Banner tone="danger">
              The latest check did not get through ({diag.error instanceof Error ? diag.error.message : 'no answer'}). The figures below are from {formatIst(d.checkedAt)}.
            </Banner>
          )}

          <OverallCard data={d} />

          <BusinessSheetsPanel data={d.businessSync} canRun={can('sync.admin')} />

          <InventorySheetsPanel data={d.inventorySync} onShowQuarantine={showQuarantine} />

          <div id={QUARANTINE_ID}>
            <QuarantineList filter={quarantine} onFilterChange={setQuarantine} />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(380px, 100%), 1fr))', gap: 'var(--space-4)' }}>
            <ReplicaCard replica={d.replica} />
            <BackupsCard backups={d.backups} canOpen={can('backup.view')} />
          </div>

          {can('sync.view') && <InventoryDbPanel canRun={can('sync.admin')} />}
        </div>
      )}

      {can('sync.admin') && <LiveDataVerifyModal open={verifyOpen} onClose={() => setVerifyOpen(false)} />}
    </>
  );
}

function OverallCard({ data }: { data: Diagnostics }) {
  const look = dataStatusLook(data.overall, false);
  return (
    <Card>
      <CardBody>
        <div className="row" style={{ gap: 'var(--space-3)', alignItems: 'flex-start', flexWrap: 'wrap' }}>
          <span className="sync-dot" style={{ ...look.dot, marginTop: 7 }} aria-hidden />
          <div className="grow" style={{ minWidth: 240 }}>
            <div style={{ fontSize: 'var(--fs-18)', fontWeight: 600, color: 'var(--text-1)' }}>{look.label}</div>
            <div style={{ fontSize: 'var(--fs-13)', color: 'var(--text-2)', marginTop: 2, lineHeight: 1.55 }}>
              {STATE_HINT[data.overall.state] ?? ''}
            </div>
          </div>
          <DetailGrid cols={2}>
            <DetailItem label="Data last updated">{data.overall.lastUpdatedAt ? formatIst(data.overall.lastUpdatedAt) : 'No update has finished yet'}</DetailItem>
            <DetailItem label="Checked">{formatIst(data.checkedAt)}</DetailItem>
          </DetailGrid>
        </div>
      </CardBody>
    </Card>
  );
}

function ReplicaCard({ replica }: { replica: Diagnostics['replica'] }) {
  return (
    <Card>
      <CardHeader icon={<Copy size={16} />} title="Replica" subtitle="The standby copy of the database" />
      <CardBody>
        {!replica ? (
          <div className="cell-muted">This server reports no replica.</div>
        ) : (
          <DetailGrid cols={2}>
            <DetailItem label="Replica">
              <Badge tone={replica.enabled ? 'success' : 'neutral'}>{replica.enabled ? 'On' : 'Off'}</Badge>
            </DetailItem>
            <DetailItem label="State">{replica.state ? <StatusBadge status={replica.state} /> : '—'}</DetailItem>
            <DetailItem label="Last success">{replica.lastSuccessAt ? formatIst(replica.lastSuccessAt) : 'Never'}</DetailItem>
            <DetailItem label="Failures in a row">
              <span style={{ color: replica.consecutiveFailures > 0 ? 'var(--tone-danger-fg)' : undefined }}>{count(replica.consecutiveFailures)}</span>
            </DetailItem>
            <DetailItem label="Next attempt">{replica.nextAttemptAt ? formatIst(replica.nextAttemptAt) : '—'}</DetailItem>
            <DetailItem label="Note">{text(replica.message)}</DetailItem>
          </DetailGrid>
        )}
      </CardBody>
    </Card>
  );
}

function BackupsCard({ backups, canOpen }: { backups: Diagnostics['backups']; canOpen: boolean }) {
  const navigate = useNavigate();
  return (
    <Card>
      <CardHeader
        icon={<Archive size={16} />}
        title="Backups"
        subtitle="The database backups and their last check"
        actions={canOpen ? <Button variant="ghost" size="sm" onClick={() => navigate('/admin/backup')}>Backup &amp; restore</Button> : undefined}
      />
      <CardBody>
        <DetailGrid cols={2}>
          <DetailItem label="Last verified backup">{backups.lastVerifiedAt ? formatIst(backups.lastVerifiedAt) : 'None verified yet'}</DetailItem>
          <DetailItem label="Last attempt">{backups.lastAttemptAt ? formatIst(backups.lastAttemptAt) : 'Never'}</DetailItem>
          <DetailItem label="Last result">{backups.lastStatus ? <StatusBadge status={backups.lastStatus} /> : '—'}</DetailItem>
        </DetailGrid>
      </CardBody>
    </Card>
  );
}
