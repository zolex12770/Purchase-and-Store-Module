/**
 * Item history (Release 1, WP-UI1), by the screen that opens it.
 *
 * The owner: "indent me sirf indent rkhna h or PO me sab kuchh". The context the caller
 * passes goes to `GET /items/:id/history?context=...`, and the SERVER picks the sections:
 *   indent        -> indent records only;
 *   po            -> everything: indent, PO, GRN, QC, requisition, issue, stock lots, movement;
 *   grn           -> PO (open lines first), previous receipts, QC, receipt lots;
 *   requisition   -> requisitions (requested / approved / issued / pending), issues;
 *   direct_issue  -> the lots the store can issue from, issues.
 * A section the user may not see is not sent, so it is not drawn (never zeros).
 *
 * It opens as a side drawer, so the document being worked on stays where it was.
 * `GET /items/:id` (the Item Master's detail call) is left as it was.
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { History } from 'lucide-react';
import { api, qs } from '../lib/api';
import { Button, Drawer, Select, LoadingBlock, ErrorState, EmptyState, StatusBadge, MovementChip, Checkbox, Banner } from './ui';
import { StatStrip } from './KpiCard';
import { formatDate, money, qty } from '../lib/format';
import {
  CONTEXT_TITLES, HISTORY_SECTIONS, MISSING, cellText, cellValue, isKnownSection, isNumericKind,
  sectionCountLabel,
  type HistoryColumn, type HistoryContext, type HistoryRow, type HistorySection, type HistorySummaryItem,
  type ItemHistoryResponse,
} from './historySections';

export type { HistoryContext } from './historySections';

const LIMIT_OPTIONS = [
  { value: 5, label: 'Latest 5' },
  { value: 10, label: 'Latest 10' },
  { value: 20, label: 'Latest 20' },
  { value: 50, label: 'Latest 50' },
  { value: 500, label: 'All' },
];

/** Pending quantities read amber; zero reads quiet, never coloured. */
const pendingStyle = (v: unknown) => ({ color: Number(v) > 0 ? 'var(--value-pending)' : 'var(--value-zero)' });

function summaryValue(s: HistorySummaryItem): string {
  if (s.value === null || s.value === undefined || s.value === '') return MISSING;
  switch (s.unit) {
    case 'money': return money(s.value);
    case 'date': return formatDate(s.value);
    default: return qty(s.value);
  }
}

function Cell({ col, row }: { col: HistoryColumn; row: HistoryRow }) {
  const v = cellValue(col, row);
  const numeric = isNumericKind(col.kind);
  if (col.kind === 'status') {
    return <td>{v === null || v === undefined || v === '' ? <span className="cell-muted">{MISSING}</span> : <StatusBadge status={String(v)} plain />}</td>;
  }
  if (col.kind === 'movement') {
    return <td><MovementChip type={v === null || v === undefined ? null : String(v)} /></td>;
  }
  const className = [
    numeric ? 'right num' : '',
    col.kind === 'code' ? 'cell-code' : '',
    col.kind === 'wrap' ? 'cell-wrap' : '',
  ].filter(Boolean).join(' ') || undefined;
  return (
    <td
      className={className}
      style={col.kind === 'pending' ? pendingStyle(v) : col.kind === 'wrap' ? { minWidth: 160, maxWidth: 240 } : undefined}
    >
      {cellText(col.kind, v)}
    </td>
  );
}

function SectionTable({ section, anchorId }: { section: HistorySection; anchorId: string }) {
  const known = isKnownSection(section.key);
  return (
    <section id={anchorId} style={{ marginBottom: 'var(--space-5)', scrollMarginTop: 'var(--space-12)' }}>
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6, gap: 8, flexWrap: 'wrap' }}>
        <h3 style={{ fontSize: 'var(--fs-14)', fontWeight: 600, color: 'var(--text-1)', letterSpacing: 0 }}>{section.title}</h3>
        <span className="cell-muted">{sectionCountLabel(section.rows.length, section.total)}</span>
      </div>
      {section.note && <div className="cell-muted" style={{ marginBottom: 6 }}>{section.note}</div>}
      {!known ? (
        // Never silently dropped: a section this version of the screen cannot draw is named.
        <Banner tone="warning">This screen cannot show the section "{section.title}" yet. Reload the page to get the latest version.</Banner>
      ) : section.rows.length === 0 ? (
        <div className="cell-muted" style={{ padding: 'var(--space-2) 0' }}>None.</div>
      ) : (
        <div className="table-wrap" style={{ border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-md)' }}>
          <table className="table table-compact">
            <thead>
              <tr>
                {HISTORY_SECTIONS[section.key as keyof typeof HISTORY_SECTIONS].columns.map((c) => (
                  <th key={c.key} className={isNumericKind(c.kind) ? 'right' : undefined}>{c.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {section.rows.map((row) => {
                const r = HISTORY_SECTIONS[section.key as keyof typeof HISTORY_SECTIONS];
                return (
                  <tr key={r.rowKey(row)}>
                    {r.columns.map((c) => <Cell key={c.key} col={c} row={row} />)}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function ItemHistoryModal({
  itemId, context, onClose,
}: {
  itemId: number | null;
  /** The screen that opened it: decides which history is shown. */
  context: HistoryContext;
  onClose: () => void;
}) {
  const [limit, setLimit] = useState(10);
  const [showAlignment, setShowAlignment] = useState(false);

  const detail = useQuery({
    queryKey: ['item-history', itemId, context, limit, showAlignment],
    queryFn: () => api.get<ItemHistoryResponse>(
      `/items/${itemId}/history${qs({ context, limit, hideAlignment: showAlignment ? 'false' : 'true' })}`,
    ),
    enabled: itemId !== null,
    // Changing the range or the alignment switch keeps the same item's history on screen
    // while the new one loads; another item never shows the previous item's rows.
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[1] === itemId && prevQuery?.queryKey[2] === context ? prev : undefined),
  });

  const d = detail.data;
  const title = CONTEXT_TITLES[context] ?? 'Item history';
  const anchor = (key: string) => `item-history-${key}`;
  const hasMovement = d?.sections.some((s) => s.key === 'movement') ?? false;
  const empty = d ? d.sections.every((s) => s.total === 0) : false;

  return (
    <Drawer
      open={itemId !== null}
      onClose={onClose}
      wide
      title={
        <span className="row" style={{ gap: 8 }}>
          <History size={18} aria-hidden style={{ color: 'var(--text-3)' }} />
          {d ? `${d.item.item_code} — ${title.toLowerCase()}` : title}
        </span>
      }
      subtitle={d ? d.item.item_description : undefined}
    >
      {detail.isLoading ? (
        <LoadingBlock label="Loading item history…" />
      ) : detail.error ? (
        <ErrorState error={detail.error} onRetry={() => void detail.refetch()} title="Could not load this item's history" />
      ) : !d ? null : (
        <div>
          {d.summary.length > 0 && (
            <StatStrip
              label="Item summary"
              items={d.summary.map((s) => ({
                label: s.label,
                value: summaryValue(s),
                tone: s.key === 'live_stock' && Number(s.value) < 0 ? 'danger'
                  : /pending/.test(s.key) && Number(s.value) > 0 ? 'warning' : 'default',
              }))}
            />
          )}

          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 'var(--space-4)', flexWrap: 'wrap', gap: 8 }}>
            <span className="cell-muted">
              {d.sections.length > 1
                ? `Showing the ${LIMIT_OPTIONS.find((o) => o.value === limit)?.label.toLowerCase() ?? `latest ${limit}`} of each record type`
                : `Showing the ${LIMIT_OPTIONS.find((o) => o.value === limit)?.label.toLowerCase() ?? `latest ${limit}`} records`}
            </span>
            <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
              {hasMovement && (
                <Checkbox
                  checked={showAlignment}
                  onChange={setShowAlignment}
                  label="Show stock alignment entries"
                />
              )}
              <Select
                className="input-sm" style={{ width: 150 }}
                value={limit}
                onChange={(e) => setLimit(Number(e.target.value))}
                aria-label="History range"
              >
                {LIMIT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            </div>
          </div>

          {/* The complete history is long: one chip per section jumps to it. */}
          {d.sections.length > 2 && (
            <nav
              aria-label="History sections"
              className="row"
              style={{
                position: 'sticky', top: 'calc(-1 * var(--space-5))', zIndex: 1, gap: 6, flexWrap: 'wrap',
                padding: 'var(--space-2) 0', marginBottom: 'var(--space-3)', background: 'var(--surface-1)',
                borderBottom: '1px solid var(--border-subtle)',
              }}
            >
              {d.sections.map((s) => (
                <button
                  key={s.key}
                  type="button"
                  className="chip-toggle"
                  onClick={() => document.getElementById(anchor(s.key))?.scrollIntoView({ block: 'start', behavior: 'smooth' })}
                >
                  {s.title.replace(/ \(.*\)$/, '')} · {s.total}
                </button>
              ))}
            </nav>
          )}

          {d.sections.map((s) => <SectionTable key={s.key} section={s} anchorId={anchor(s.key)} />)}

          {empty && (
            <EmptyState
              title="No history yet"
              message={context === 'indent'
                ? 'This item has not appeared on any indent.'
                : 'This item has no records of the kinds shown here.'}
            />
          )}
        </div>
      )}
    </Drawer>
  );
}

/**
 * The History button of a document's line. It stops the click, so a line that opens the
 * Item Master on click (Indent and GRN detail) does not navigate away as well.
 */
export function ItemHistoryButton({ onOpen }: { onOpen: () => void }) {
  return (
    <Button
      variant="ghost" size="sm" title="Item history" aria-label="Item history" icon={<History size={13} />}
      onClick={(e) => { e.stopPropagation(); onOpen(); }}
    />
  );
}
