/**
 * p9: the popup behind every premium card, chart segment and workflow stage.
 *
 * It lists the exact records the card counted — from the same list endpoint, with the
 * same filters — with search, a quick filter, sorting and paging. Pressing a row (or
 * Enter on it) opens that record's own screen, where the permitted actions are.
 *
 * Any screen opens it through `useDrill().open(source)`; the provider sits in the app
 * shell, so one dialog serves every page.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, keepPreviousData } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, ArrowUpRight, ChevronLeft, ChevronRight, ExternalLink, Inbox, Search, X } from 'lucide-react';
import { api, qs, type PageMeta } from '../../lib/api';
import { count } from '../../lib/format';
import type { DrillSource } from '../../lib/drillSources';
import { Button, ErrorState, Modal, Select } from '../ui';
import { useDebounced } from '../simple';

interface DrillApi { open: (source: DrillSource) => void; close: () => void }
const DrillContext = createContext<DrillApi | null>(null);

/** Opens the records behind a card. Outside the provider it falls back to a no-op. */
export function useDrill(): DrillApi {
  return useContext(DrillContext) ?? { open: () => {}, close: () => {} };
}

export function DrillProvider({ children }: { children: ReactNode }) {
  const [source, setSource] = useState<DrillSource | null>(null);
  const open = useCallback((s: DrillSource) => setSource(s), []);
  const close = useCallback(() => setSource(null), []);
  const value = useMemo(() => ({ open, close }), [open, close]);
  return (
    <DrillContext.Provider value={value}>
      {children}
      {source && <DrillDialog key={source.key} source={source} onClose={close} />}
    </DrillContext.Provider>
  );
}

const PAGE_SIZES = [10, 25, 50, 100];

export function DrillDialog({ source, onClose }: { source: DrillSource; onClose: () => void }) {
  const navigate = useNavigate();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [term, setTerm] = useState('');
  const search = useDebounced(term.trim(), 300);
  const [quick, setQuick] = useState<string>('');
  const [sort, setSort] = useState<{ key: string; dir: 'asc' | 'desc' } | null>(source.defaultSort ?? null);

  useEffect(() => { setPage(1); }, [search, quick, pageSize, sort?.key, sort?.dir]);

  const paged = source.kind === 'paged';
  const sizeParam = source.pageSizeParam ?? 'pageSize';
  const params: Record<string, unknown> = { ...source.params };
  if (source.quickFilter && quick) params[source.quickFilter.param] = quick;
  if (paged) {
    params.page = page;
    params[sizeParam] = Math.min(pageSize, source.maxPageSize ?? 200);
    if (search && source.serverSearch !== false) params.search = search;
    const sortCol = sort && source.columns.find((c) => c.key === sort.key || c.sortKey === sort.key);
    if (sort && sortCol?.sortKey) { params.sortBy = sortCol.sortKey; params.sortDir = sort.dir; }
  }
  const path = `${source.path}${qs(params)}`;

  // A fetch-all source caches the bare row array, under the key of the screen that lists the
  // same rows when it names one (source.queryKey), so the card, this popup and that screen
  // share one request; a quick filter changes the rows, so it gets a key of its own.
  const q = useQuery({
    queryKey: paged ? ['drill', path] : (!quick && source.queryKey ? source.queryKey : ['drill-all', path]),
    queryFn: async (): Promise<unknown> => {
      if (paged) {
        const r = await api.getWithMeta<unknown[], PageMeta>(path);
        return { rows: r.data ?? [], total: Number(r.meta?.total ?? (r.data ?? []).length) };
      }
      return (await api.get<unknown[]>(path)) ?? [];
    },
    select: (d: unknown): { rows: unknown[]; total: number } =>
      (Array.isArray(d) ? { rows: d, total: d.length } : (d as { rows: unknown[]; total: number })),
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });

  // Fetch-all sources: search, sort and page here, over every row the endpoint returned.
  const view = useMemo(() => {
    const all = (q.data?.rows ?? []) as Record<string, unknown>[];
    if (paged) return { rows: all, total: q.data?.total ?? 0 };
    let rows = all;
    if (search) {
      const needle = search.toLowerCase();
      rows = rows.filter((r) => source.columns.some((c) => (c.text ? c.text(r as never) : '').toLowerCase().includes(needle)));
    }
    const col = sort && source.columns.find((c) => c.key === sort.key);
    if (col?.sortValue) {
      const dir = sort!.dir === 'asc' ? 1 : -1;
      rows = [...rows].sort((a, b) => {
        const x = col.sortValue!(a as never); const y = col.sortValue!(b as never);
        return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))) * dir;
      });
    }
    const total = rows.length;
    return { rows: rows.slice((page - 1) * pageSize, page * pageSize), total };
  }, [q.data, paged, search, sort, page, pageSize, source.columns]);

  const totalPages = Math.max(1, Math.ceil(view.total / pageSize));
  const from = view.total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(view.total, page * pageSize);

  const openRow = (r: unknown) => {
    const target = source.to(r as never);
    if (!target) return;
    onClose();
    navigate(target);
  };

  const sortable = (c: DrillSource['columns'][number]) => (paged ? Boolean(c.sortKey) : Boolean(c.sortValue));
  const toggleSort = (key: string) => setSort((s) => (s?.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' }));
  const sortedBy = (c: DrillSource['columns'][number]) => sort && (sort.key === c.key || sort.key === c.sortKey);

  const subtitle = (
    <>
      {q.isLoading ? 'Loading records…'
        : q.isError && !q.data ? 'The records could not be loaded'
          : `${count(view.total)} record${view.total === 1 ? '' : 's'}`}
      {source.cap && (q.data?.total ?? 0) >= source.cap ? ` (the first ${count(source.cap)} the list returns)` : ''}
      {source.subtitle ? ` · ${source.subtitle}` : ' · press a row to open it'}
    </>
  );

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      title={source.title}
      subtitle={subtitle}
      footer={
        <>
          {source.listLink && (
            <Button variant="ghost" icon={<ExternalLink size={14} />} onClick={() => { onClose(); navigate(source.listLink!); }}>
              Open the full list
            </Button>
          )}
          <span className="spacer" />
          <Button variant="secondary" onClick={onClose}>Close</Button>
        </>
      }
    >
      <div className="lux-drill-toolbar">
        <label className="search">
          <Search size={15} aria-hidden />
          <input
            className="input"
            placeholder={paged ? 'Search number, name, item…' : 'Search in these records…'}
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            aria-label="Search the records"
            autoFocus
          />
        </label>
        {term && <Button variant="ghost" size="sm" icon={<X size={13} />} onClick={() => setTerm('')}>Clear</Button>}
        {source.quickFilter && (
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }} role="group" aria-label={source.quickFilter.label}>
            <button type="button" className={`lux-chip ${quick === '' ? 'is-on' : ''}`} aria-pressed={quick === ''} onClick={() => setQuick('')}>All</button>
            {source.quickFilter.options.map((o) => (
              <button key={o.value} type="button" className={`lux-chip ${quick === o.value ? 'is-on' : ''}`} aria-pressed={quick === o.value} onClick={() => setQuick(o.value)}>
                {o.label}
              </button>
            ))}
          </div>
        )}
        <span className="spacer" />
        <label className="row lux-muted" style={{ gap: 6 }}>
          Rows
          <Select value={String(pageSize)} onChange={(e) => setPageSize(Number(e.target.value))} style={{ width: 76, height: 30 }} aria-label="Rows per page">
            {PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
          </Select>
        </label>
      </div>

      {q.isError && !q.data ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Could not load these records" />
      ) : (
        <div className="lux-drill-table" aria-busy={q.isFetching || undefined}>
          <table className="table">
            <thead>
              <tr>
                {source.columns.map((c) => (
                  <th
                    key={c.key}
                    className={[c.align ?? '', sortable(c) ? 'sortable' : ''].join(' ')}
                    aria-sort={sortedBy(c) ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : undefined}
                  >
                    <div className="th-inner">
                      {sortable(c) ? (
                        <button type="button" className="th-sort" onClick={() => toggleSort(paged ? (c.sortKey ?? c.key) : c.key)}>
                          {c.label}
                          {sortedBy(c) && (sort!.dir === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />)}
                        </button>
                      ) : c.label}
                    </div>
                  </th>
                ))}
                <th aria-label="Open" />
              </tr>
            </thead>
            <tbody>
              {q.isLoading && Array.from({ length: 6 }).map((_, i) => (
                <tr key={`sk-${i}`}>
                  {source.columns.map((c) => <td key={c.key}><div className="skeleton" style={{ height: 12, width: '70%' }} /></td>)}
                  <td />
                </tr>
              ))}
              {!q.isLoading && view.rows.length === 0 && (
                <tr>
                  <td colSpan={source.columns.length + 1} style={{ padding: 36, textAlign: 'center', color: 'var(--text-3)' }}>
                    <Inbox size={22} style={{ margin: '0 auto 8px', color: 'var(--accent)' }} aria-hidden />
                    {search || quick ? 'No records match this search.' : 'Nothing here right now.'}
                  </td>
                </tr>
              )}
              {view.rows.map((r) => {
                const target = source.to(r as never);
                return (
                  <tr
                    key={String(source.rowKey(r as never))}
                    tabIndex={target ? 0 : -1}
                    onClick={() => openRow(r)}
                    onKeyDown={(e) => { if (e.key === 'Enter') openRow(r); }}
                    title={target ? 'Open this record' : undefined}
                  >
                    {source.columns.map((c) => (
                      <td key={c.key} className={c.align ?? ''}>{c.render(r as never)}</td>
                    ))}
                    <td className="right">{target && <span className="lux-drill-open">Open <ArrowUpRight size={12} /></span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="lux-drill-pager">
        <span>{view.total > 0 ? `${count(from)}–${count(to)} of ${count(view.total)}` : ''}</span>
        <span className="spacer" />
        <Button variant="secondary" size="sm" icon={<ChevronLeft size={14} />} disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>Previous</Button>
        <span>Page {page} of {totalPages}</span>
        <Button variant="secondary" size="sm" iconRight={<ChevronRight size={14} />} disabled={page >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>Next</Button>
      </div>
    </Modal>
  );
}
