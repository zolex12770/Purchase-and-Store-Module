/**
 * p9: a panel of horizontal bars from one analytics breakdown, with chips to switch between
 * breakdowns (department comparison, employee-wise work). A bar opens the records it counts:
 * each option names the list whose filter is the breakdown's own drill parameter
 * (backend analytics/routes.ts `drill`), so the popup lists exactly the bar's documents.
 */
import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../../lib/api';
import { LIVE_REFRESH_MS } from '../../lib/liveCounts';
import type { DrillSource } from '../../lib/drillSources';
import { useDrill } from './DrillDialog';
import { LuxBars, LuxPanelState, type BarDatum } from './Lux';

export interface BreakdownRowLike { key: string | null; label: string; [k: string]: unknown }

export interface BreakdownOption {
  key: string;
  label: string;
  /** The user's rights can load it (the endpoint's own guard). */
  show: boolean;
  path: string;
  params: Record<string, unknown>;
  /** The figure a bar shows, from the row. */
  value: (row: BreakdownRowLike) => number;
  name: string;
  color: string;
  /** The records a bar counts; null opens nothing (the 'Unassigned' group has no filter). */
  source: (row: BreakdownRowLike & { key: string }) => DrillSource | null;
  /**
   * Leave the group without a key out of the bars and name it in a note instead: documents
   * synced from the Google Sheets carry no ERP user, and their one huge bar hid everyone else.
   */
  unassignedNote?: (count: number) => string;
}

export function BreakdownPanel({ title, sub, options, empty, icon }: {
  title: string; sub: ReactNode; options: BreakdownOption[]; empty: string; icon?: ReactNode;
}) {
  const drill = useDrill();
  const visible = options.filter((o) => o.show);
  const [pick, setPick] = useState<string | null>(null);
  const opt = visible.find((o) => o.key === pick) ?? visible[0];
  const url = opt ? `${opt.path}${qs(opt.params)}` : '';
  const q = useQuery({
    queryKey: ['live-dash', 'breakdown', url],
    queryFn: () => api.get<BreakdownRowLike[]>(url),
    enabled: Boolean(opt),
    staleTime: 30_000,
    refetchInterval: LIVE_REFRESH_MS,
  });
  if (!opt) return null;

  const unassigned = opt.unassignedNote
    ? (q.data ?? []).filter((r) => r.key == null || r.key === '').reduce((n, r) => n + opt.value(r), 0)
    : 0;
  const data: BarDatum[] = (q.data ?? [])
    .filter((r) => !opt.unassignedNote || (r.key != null && r.key !== ''))
    .map((r) => {
      const value = opt.value(r);
      const key = r.key == null || r.key === '' ? null : String(r.key);
      return {
        key: key ?? `none-${r.label}`,
        label: String(r.label ?? '—'),
        parts: [{ value, color: opt.color, name: opt.name }],
        onOpen: key ? () => { const s = opt.source({ ...r, key }); if (s) drill.open(s); } : undefined,
      };
    })
    .filter((d) => d.parts[0]!.value > 0)
    .sort((a, b) => b.parts[0]!.value - a.parts[0]!.value);

  return (
    <div className="card lux-panel">
      <div className="lux-panel-head">
        {icon && <span className="lux-section-icon" aria-hidden style={{ width: 30, height: 30 }}>{icon}</span>}
        <div className="grow">
          <div className="lux-panel-title">{title}</div>
          <div className="lux-panel-sub">{sub}</div>
        </div>
        {visible.length > 1 && (
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }} role="group" aria-label={`${title}: what is shown`}>
            {visible.map((o) => (
              <button key={o.key} type="button" className={`lux-chip ${o.key === opt.key ? 'is-on' : ''}`} aria-pressed={o.key === opt.key} onClick={() => setPick(o.key)}>
                {o.label}
              </button>
            ))}
          </div>
        )}
      </div>
      <LuxPanelState q={q}>
        <LuxBars data={data} empty={empty} />
        {unassigned > 0 && opt.unassignedNote && (
          <div className="lux-muted" style={{ fontSize: 12, marginTop: 10 }}>{opt.unassignedNote(unassigned)}</div>
        )}
      </LuxPanelState>
    </div>
  );
}
