/**
 * p9: presentational pieces of the premium screens (styles/premium.css, lux-*).
 * They draw what they are given; every figure comes from the caller's live query,
 * and a figure that failed to load shows "—" with the reason, never a zero.
 */
import type { CSSProperties, ReactNode } from 'react';
import type { UseQueryResult } from '@tanstack/react-query';
import { ArrowRight } from 'lucide-react';
import { Button, Skeleton } from '../ui';

/** Centred section title between two rules, with a metallic icon tile. */
export function LuxSection({ icon, title, sub, action }: { icon: ReactNode; title: ReactNode; sub?: ReactNode; action?: ReactNode }) {
  return (
    <div className="lux-section">
      <span className="lux-section-rule is-left" aria-hidden />
      <span className="lux-section-icon" aria-hidden>{icon}</span>
      <h2 className="lux-section-title">{title}</h2>
      {sub && <span className="lux-section-sub">{sub}</span>}
      <span className="lux-section-rule" aria-hidden />
      {action}
    </div>
  );
}

export type LuxTone = 'rose' | 'warn' | 'danger' | 'ok' | 'info' | 'plum' | 'gold';

export interface LuxKpiProps {
  label: string;
  /** The figure as text (already formatted). `null` while unknown. */
  value: string | null;
  sub?: ReactNode;
  icon?: ReactNode;
  tone?: LuxTone;
  loading?: boolean;
  error?: unknown;
  /** Opens the records behind the figure. Without it the tile is not pressable. */
  onOpen?: () => void;
  action?: string;
  /** 0–100: a progress bar under the figure. */
  progress?: number | null;
  zero?: boolean;
  large?: boolean;
  index?: number;
  title?: string;
}

export function LuxKpi({ label, value, sub, icon, tone = 'rose', loading, error, onOpen, action, progress, zero, large, index = 0, title }: LuxKpiProps) {
  const cls = ['lux-kpi', tone !== 'rose' ? `tone-${tone}` : '', large ? 'is-large' : ''].filter(Boolean).join(' ');
  const body = (
    <>
      <div className="lux-kpi-head">
        <span className="lux-kpi-label">{label}</span>
        {icon && <span className="lux-kpi-icon" aria-hidden>{icon}</span>}
      </div>
      <div className={`lux-kpi-value ${zero && !loading && !error ? 'is-zero' : ''}`}>
        {loading ? <Skeleton w={84} h={26} /> : error ? '—' : value ?? '—'}
      </div>
      {error && !loading ? (
        <div className="lux-kpi-error">Could not load: {error instanceof Error ? error.message : 'try again'}</div>
      ) : (
        sub != null && <div className="lux-kpi-sub">{sub}</div>
      )}
      {progress != null && !loading && !error && (
        <div className="lux-kpi-bar" aria-hidden><span style={{ width: `${Math.max(0, Math.min(100, progress))}%` }} /></div>
      )}
      {onOpen && <div className="lux-kpi-foot">{action ?? 'View records'} <ArrowRight size={14} aria-hidden /></div>}
    </>
  );
  const style = { ['--i' as string]: index } as CSSProperties;
  return onOpen ? (
    <button type="button" className={cls} style={style} onClick={onOpen} title={title} aria-label={`${label}: ${loading ? 'loading' : error ? 'not available' : value ?? ''}. ${action ?? 'View records'}`}>
      {body}
    </button>
  ) : (
    <div className={cls} style={style} title={title}>{body}</div>
  );
}

/** Tiles of at least `min` px. `fit`: one row of tiles that stretch to fill it (no empty track). */
export function LuxGrid({ children, min = 200, fit = false }: { children: ReactNode; min?: number; fit?: boolean }) {
  return <div className={`lux-grid${fit ? ' is-fit' : ''}`} style={{ ['--lux-min' as string]: `${min}px` } as CSSProperties}>{children}</div>;
}

/** One stage of the sequential purchase-to-store flow, with its live count. */
export interface FlowStage {
  key: string;
  label: string;
  owner?: string;
  icon: ReactNode;
  count: number | null;
  loading?: boolean;
  /** Work is waiting here (count > 0 and the stage is a queue). */
  hot?: boolean;
  onOpen?: () => void;
}

export function LuxFlow({ stages, label }: { stages: FlowStage[]; label: string }) {
  return (
    <div className="lux-flow-wrap">
    <ol className="lux-flow" aria-label={label} style={{ listStyle: 'none' }}>
      {stages.map((s, i) => {
        const idle = !s.loading && (s.count ?? 0) === 0;
        const cls = ['lux-flow-step', idle ? 'is-idle' : '', s.hot && !idle ? 'is-hot' : ''].filter(Boolean).join(' ');
        const inner = (
          <>
            <span className="lux-flow-node" aria-hidden>{s.icon}<span className="lux-flow-num">{i + 1}</span></span>
            <span className="lux-flow-count">{s.loading ? '…' : s.count == null ? '—' : s.count.toLocaleString('en-IN')}</span>
            <span className="lux-flow-label">{s.label}</span>
            {s.owner && <span className="lux-flow-owner">{s.owner}</span>}
          </>
        );
        return (
          <li key={s.key} style={{ display: 'contents' }}>
            {s.onOpen ? (
              <button type="button" className={cls} onClick={s.onOpen} aria-label={`Step ${i + 1}, ${s.label}: ${s.count ?? 'not available'}. Open the records.`}>{inner}</button>
            ) : (
              <div className={cls}>{inner}</div>
            )}
          </li>
        );
      })}
    </ol>
    </div>
  );
}

export interface BarDatum { key: string; label: string; parts: { value: number; color: string; name: string }[]; onOpen?: () => void }

/** Horizontal stacked bars, scaled to the largest total. */
export function LuxBars({ data, empty = 'Nothing to show.' }: { data: BarDatum[]; empty?: string }) {
  const max = Math.max(1, ...data.map((d) => d.parts.reduce((s, p) => s + p.value, 0)));
  if (data.length === 0) return <div className="lux-muted" style={{ padding: 12 }}>{empty}</div>;
  return (
    <div className="lux-bars">
      {data.map((d) => {
        const total = d.parts.reduce((s, p) => s + p.value, 0);
        const inner = (
          <>
            <span className="lux-bar-name" title={d.label}>{d.label}</span>
            <span className="lux-bar-track" aria-hidden>
              {d.parts.map((p) => p.value > 0 && (
                <span key={p.name} title={`${p.name}: ${p.value}`} style={{ width: `${(p.value / max) * 100}%`, background: p.color }} />
              ))}
            </span>
            <span className="lux-bar-val">{total.toLocaleString('en-IN')}</span>
          </>
        );
        return d.onOpen ? (
          <button key={d.key} type="button" className="lux-bar-row" onClick={d.onOpen} aria-label={`${d.label}: ${d.parts.map((p) => `${p.name} ${p.value}`).join(', ')}`}>{inner}</button>
        ) : (
          <div key={d.key} className="lux-bar-row">{inner}</div>
        );
      })}
    </div>
  );
}

/** A progress ring (0–100) with a figure in the middle. */
export function LuxRing({ value, label, size = 104, stroke = 10, sub }: { value: number | null; label: string; size?: number; stroke?: number; sub?: string }) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const v = value == null ? 0 : Math.max(0, Math.min(100, value));
  const id = `lux-ring-${label.replace(/\W+/g, '-')}`;
  return (
    <div className="lux-ring" style={{ width: size, height: size }} role="img" aria-label={`${label}: ${value == null ? 'not available' : `${v.toFixed(1)}%`}`}>
      <svg width={size} height={size} aria-hidden>
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#c98a5f" />
            <stop offset="100%" stopColor="#e11d64" />
          </linearGradient>
        </defs>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--surface-sunken)" strokeWidth={stroke} />
        <circle
          cx={size / 2} cy={size / 2} r={r} fill="none" stroke={`url(#${id})`} strokeWidth={stroke} strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={c * (1 - v / 100)} style={{ transition: 'stroke-dashoffset .9s cubic-bezier(.16,1,.3,1)' }}
        />
      </svg>
      <div className="lux-ring-value">
        <span>{value == null ? '—' : `${v.toFixed(v >= 99.95 || v === 0 ? 0 : 1)}%`}<small>{sub ?? label}</small></span>
      </div>
    </div>
  );
}

/** The live ticker of headline figures. */
export function LuxRibbon({ items }: { items: { key: string; icon?: ReactNode; label: string; value: string }[] }) {
  if (items.length === 0) return null;
  const run = (suffix: string) => items.map((it) => (
    <span key={`${it.key}${suffix}`} className="lux-ribbon-item">{it.icon}{it.label} <b>{it.value}</b> <span aria-hidden>◆</span></span>
  ));
  return (
    <div className="lux-ribbon" role="marquee" aria-label="Live figures">
      <span className="lux-ribbon-live">LIVE</span>
      <div className="lux-ribbon-track">
        <div className="lux-ribbon-run">{run('')}{run('-2')}</div>
      </div>
    </div>
  );
}

/** A panel's query: skeleton lines while loading, the reason and a retry on error, else the content. */
export function LuxPanelState({ q, children }: { q: Pick<UseQueryResult<unknown>, 'isLoading' | 'isError' | 'data' | 'error' | 'refetch'>; children: ReactNode }) {
  if (q.isLoading) {
    return (
      <div className="stack" style={{ gap: 8 }} aria-busy="true">
        {Array.from({ length: 4 }).map((_, i) => <div key={i} className="skeleton" style={{ height: 14, width: `${90 - i * 12}%` }} />)}
      </div>
    );
  }
  if (q.isError && q.data == null) {
    return (
      <div className="lux-note is-warn" style={{ justifyContent: 'space-between' }}>
        <span>Could not load: {q.error instanceof Error ? q.error.message : 'try again'}</span>
        <Button variant="secondary" size="sm" onClick={() => void q.refetch()}>Try again</Button>
      </div>
    );
  }
  return <>{children}</>;
}
