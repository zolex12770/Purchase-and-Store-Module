import { useState, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Bell, CheckCircle2, AlertTriangle, AlertCircle, Info, ExternalLink,
  Check, RefreshCw, Search,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { api, qs, type PageMeta } from '../../lib/api';
import { useToast } from '../../components/Toast';
import { PageHeader } from '../../layout/AppShell';
import { DateRangeFilter } from '../../components/FilterBar';
import {
  Card, CardBody, Badge, Button, Input, Select, LoadingBlock, EmptyState,
} from '../../components/ui';
import { formatDateTime, relativeTime, count } from '../../lib/format';

interface NotificationItem {
  id: number;
  category: string;
  severity: 'CRITICAL' | 'URGENT' | 'WARNING' | 'INFO';
  title: string;
  message: string;
  link: string | null;
  entity_type: string | null;
  entity_id: string | null;
  is_read: boolean;
  read_at: string | null;
  created_at: string;
}

interface UnreadCountData {
  unreadCount: number;
  categories: Record<string, number>;
}

export default function NotificationsPage() {
  const toast = useToast();
  const qc = useQueryClient();

  const [categoryFilter, setCategoryFilter] = useState('');
  const [severityFilter, setSeverityFilter] = useState('');
  const [readFilter, setReadFilter] = useState<string>('false'); // default unread
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState('createdAt');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState(1);
  const pageSize = 25;

  const queryParams = useMemo(() => ({
    page,
    pageSize,
    category: categoryFilter || undefined,
    severity: severityFilter || undefined,
    isRead: readFilter !== '' ? readFilter : undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
    search: search.trim() || undefined,
    sortBy: sortBy !== 'createdAt' ? sortBy : undefined,
    sortDir: sortDir !== 'desc' || sortBy !== 'createdAt' ? sortDir : undefined,
  }), [page, pageSize, categoryFilter, severityFilter, readFilter, dateFrom, dateTo, search, sortBy, sortDir]);

  const hasNotifFilters = Boolean(categoryFilter || severityFilter || readFilter !== 'false' || dateFrom || dateTo || search.trim());
  const clearNotifFilters = () => {
    setCategoryFilter('');
    setSeverityFilter('');
    setReadFilter('false');
    setDateFrom('');
    setDateTo('');
    setSearch('');
    setSortBy('createdAt');
    setSortDir('desc');
    setPage(1);
  };

  const { data: listRes, isLoading, refetch } = useQuery({
    queryKey: ['admin-notifications', queryParams],
    queryFn: () => api.getWithMeta<NotificationItem[], PageMeta>(`/notifications${qs(queryParams)}`),
    staleTime: 15_000,
  });

  const { data: countsRes } = useQuery({
    queryKey: ['notifications-unread-count'],
    queryFn: () => api.get<UnreadCountData>('/notifications/unread-count'),
    staleTime: 15_000,
  });

  const notifications: NotificationItem[] = Array.isArray(listRes?.data) ? listRes.data : [];
  const unreadTotal = countsRes?.unreadCount || 0;

  const markRead = useMutation({
    mutationFn: (id: number) => api.post(`/notifications/${id}/read`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-notifications'] });
      void qc.invalidateQueries({ queryKey: ['notifications-unread-count'] });
      void qc.invalidateQueries({ queryKey: ['notifications'] });
    },
    onError: (err) => toast.fromError(err),
  });

  const markAllRead = useMutation({
    mutationFn: () => api.post('/notifications/read-all', { category: categoryFilter || undefined }),
    onSuccess: () => {
      toast.success('Marked notifications as read');
      void qc.invalidateQueries({ queryKey: ['admin-notifications'] });
      void qc.invalidateQueries({ queryKey: ['notifications-unread-count'] });
      void qc.invalidateQueries({ queryKey: ['notifications'] });
    },
    onError: (err) => toast.fromError(err),
  });

  const getSeverityBadge = (severity: string) => {
    switch (severity) {
      case 'CRITICAL':
      case 'URGENT':
        return <Badge tone="danger"><AlertCircle size={11} /> {severity}</Badge>;
      case 'WARNING':
        return <Badge tone="warning"><AlertTriangle size={11} /> Warning</Badge>;
      default:
        return <Badge tone="info"><Info size={11} /> Info</Badge>;
    }
  };

  return (
    <>
      <PageHeader
        title="Operations Notifications & Alert Center"
        subtitle="Live automated notifications across Purchase, Stores, Job Work, QC, and Statutory compliance"
        breadcrumbs={[{ label: 'Admin' }, { label: 'Notifications' }]}
        actions={
          <div className="row" style={{ gap: 8 }}>
            <Button
              variant="secondary"
              size="sm"
              icon={<RefreshCw size={13} />}
              onClick={() => void refetch()}
            >
              Refresh
            </Button>
            {unreadTotal > 0 && (
              <Button
                variant="primary"
                size="sm"
                icon={<CheckCircle2 size={13} />}
                loading={markAllRead.isPending}
                onClick={() => markAllRead.mutate()}
              >
                Mark All as Read
              </Button>
            )}
          </div>
        }
      />

      {/* KPI Cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12, marginBottom: 16 }}>
        <Card>
          <CardBody style={{ padding: '14px 18px' }}>
            <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)', fontWeight: 500 }}>Active Unread Alerts</div>
            <div style={{ fontSize: 'var(--fs-24)', fontWeight: 700, color: unreadTotal > 0 ? 'var(--danger-600, #dc2626)' : 'var(--text-1)', marginTop: 4 }}>
              {count(unreadTotal)}
            </div>
          </CardBody>
        </Card>
        <Card>
          <CardBody style={{ padding: '14px 18px' }}>
            <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)', fontWeight: 500 }}>Purchase Alerts</div>
            <div style={{ fontSize: 'var(--fs-24)', fontWeight: 700, color: 'var(--text-1)', marginTop: 4 }}>
              {count(countsRes?.categories?.PURCHASE || 0)}
            </div>
          </CardBody>
        </Card>
        <Card>
          <CardBody style={{ padding: '14px 18px' }}>
            <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)', fontWeight: 500 }}>Store & Stock Alerts</div>
            <div style={{ fontSize: 'var(--fs-24)', fontWeight: 700, color: 'var(--text-1)', marginTop: 4 }}>
              {count(countsRes?.categories?.STORE || 0)}
            </div>
          </CardBody>
        </Card>
        <Card>
          <CardBody style={{ padding: '14px 18px' }}>
            <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)', fontWeight: 500 }}>Job Work & Statutory Alerts</div>
            <div style={{ fontSize: 'var(--fs-24)', fontWeight: 700, color: 'var(--text-1)', marginTop: 4 }}>
              {count(countsRes?.categories?.JOB_WORK || 0)}
            </div>
          </CardBody>
        </Card>
      </div>

      {/* Filter Toolbar */}
      <Card style={{ marginBottom: 16 }}>
        <CardBody style={{ padding: 12 }}>
          <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
            <div style={{ position: 'relative', width: 220 }}>
              <Input
                placeholder="Search alerts…"
                value={search}
                onChange={(e) => { setSearch(e.target.value); setPage(1); }}
                style={{ paddingLeft: 28 }}
              />
              <Search size={14} style={{ position: 'absolute', left: 9, top: 10, color: 'var(--text-muted)' }} />
            </div>

            <Select
              style={{ width: 150 }}
              value={categoryFilter}
              onChange={(e) => { setCategoryFilter(e.target.value); setPage(1); }}
            >
              <option value="">All Categories</option>
              <option value="PURCHASE">Purchase</option>
              <option value="STORE">Store & Inventory</option>
              <option value="JOB_WORK">Job Work</option>
              <option value="QC">QC & Inspection</option>
              <option value="SYSTEM">System & Sync</option>
            </Select>

            <Select
              style={{ width: 135 }}
              value={severityFilter}
              onChange={(e) => { setSeverityFilter(e.target.value); setPage(1); }}
              aria-label="Severity filter"
            >
              <option value="">All Severities</option>
              <option value="CRITICAL">Critical</option>
              <option value="URGENT">Urgent</option>
              <option value="WARNING">Warning</option>
              <option value="INFO">Info</option>
            </Select>

            <Select
              style={{ width: 140 }}
              value={readFilter}
              onChange={(e) => { setReadFilter(e.target.value); setPage(1); }}
            >
              <option value="">All States</option>
              <option value="false">Unread Only</option>
              <option value="true">Read / History</option>
            </Select>

            <DateRangeFilter
              dateFrom={dateFrom || undefined}
              dateTo={dateTo || undefined}
              onApply={(from, to) => { setDateFrom(from ?? ''); setDateTo(to ?? ''); setPage(1); }}
            />

            <Select
              style={{ width: 140 }}
              value={sortBy}
              onChange={(e) => { setSortBy(e.target.value); setPage(1); }}
              aria-label="Sort notifications"
            >
              <option value="createdAt">Sort: Date</option>
              <option value="severity">Sort: Severity</option>
              <option value="category">Sort: Category</option>
              <option value="isRead">Sort: Read State</option>
            </Select>

            <Button variant="secondary" size="sm" onClick={() => { setSortDir((d) => (d === 'asc' ? 'desc' : 'asc')); setPage(1); }}>
              {sortDir === 'asc' ? 'Asc' : 'Desc'}
            </Button>

            {hasNotifFilters && (
              <Button variant="ghost" size="sm" onClick={clearNotifFilters}>
                Clear all
              </Button>
            )}
          </div>
        </CardBody>
      </Card>

      {/* Notifications List */}
      <Card>
        <CardBody flush>
          {isLoading ? (
            <LoadingBlock />
          ) : notifications.length === 0 ? (
            <div style={{ padding: 40, textAlign: 'center' }}>
              <EmptyState
                icon={<Bell size={36} />}
                title="No notifications found"
                message={readFilter === 'false' ? 'All operational items are cleared and up to date.' : 'No alerts match the selected criteria.'}
              />
            </div>
          ) : (
            <div className="table-wrap">
              <table className="table" style={{ width: '100%', fontSize: 'var(--fs-13)' }}>
                <thead>
                  <tr style={{ background: 'var(--surface-sunken)', borderBottom: '1px solid var(--border-subtle)' }}>
                    <th style={{ width: 110, padding: '10px 14px' }}>Category</th>
                    <th style={{ width: 100, padding: '10px 14px' }}>Severity</th>
                    <th style={{ padding: '10px 14px' }}>Notification</th>
                    <th style={{ width: 160, padding: '10px 14px' }}>When</th>
                    <th style={{ width: 140, padding: '10px 14px', textAlign: 'right' }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {notifications.map((n) => (
                    <tr
                      key={n.id}
                      style={{
                        background: n.is_read ? 'transparent' : 'var(--brand-50, rgba(59, 130, 246, 0.04))',
                        borderBottom: '1px solid var(--border-subtle)',
                        fontWeight: n.is_read ? 400 : 500,
                      }}
                    >
                      <td style={{ padding: '10px 14px' }}>
                        <span style={{ fontSize: 'var(--fs-11)', fontFamily: 'var(--font-mono)', fontWeight: 600, color: 'var(--text-2)' }}>
                          {n.category}
                        </span>
                      </td>
                      <td style={{ padding: '10px 14px' }}>
                        {getSeverityBadge(n.severity)}
                      </td>
                      <td style={{ padding: '10px 14px' }}>
                        <div>
                          <div style={{ color: 'var(--text-1)', fontWeight: n.is_read ? 500 : 600 }}>{n.title}</div>
                          <div style={{ color: 'var(--text-2)', fontSize: 'var(--fs-12)', marginTop: 2 }}>{n.message}</div>
                        </div>
                      </td>
                      <td style={{ padding: '10px 14px', color: 'var(--text-3)', fontSize: 'var(--fs-12)' }}>
                        <div>{formatDateTime(n.created_at)}</div>
                        <div style={{ fontSize: 'var(--fs-11)', color: 'var(--text-muted)' }}>{relativeTime(n.created_at)}</div>
                      </td>
                      <td style={{ padding: '10px 14px', textAlign: 'right' }}>
                        <div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                          {n.link && (
                            <Link to={n.link} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 'var(--fs-12)', color: 'var(--primary-600)' }}>
                              <ExternalLink size={12} /> View
                            </Link>
                          )}
                          {!n.is_read && (
                            <Button
                              variant="ghost"
                              size="sm"
                              icon={<Check size={12} />}
                              title="Mark as read"
                              onClick={() => markRead.mutate(n.id)}
                            />
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardBody>
      </Card>
    </>
  );
}
