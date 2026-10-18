/**
 * Building blocks for the simple, guided screens (Home, Create PO, Receive
 * Material).
 *
 * These exist so every guided screen answers the same three questions the same
 * way — what is waiting, what do I do now, what happens next — with large
 * targets and plain words. They carry no business logic: selection rules,
 * quantities and validation stay in the pages (and on the server).
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowRight, Check, Info, AlertTriangle, CircleCheck } from 'lucide-react';
import { Badge, Skeleton } from './ui';
import { statusMeta } from '../lib/status';

/** A value that only settles once typing pauses — keeps a search from firing per keystroke. */
export function useDebounced<T>(value: T, ms = 300): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}

/** A checkbox that can also show "some, not all" — which a plain `checked` cannot. */
export function TriCheck({
  state, onChange, disabled, label,
}: { state: 'none' | 'some' | 'all'; onChange: () => void; disabled?: boolean; label: string }) {
  return (
    <input
      type="checkbox" className="pick-check" aria-label={label}
      checked={state === 'all'} disabled={disabled}
      ref={(el) => { if (el) el.indeterminate = state === 'some'; }}
      onChange={onChange}
      onClick={(e) => e.stopPropagation()}
    />
  );
}

/* ── Home work card ──────────────────────────────────────────────────────── */

export function WorkCard({
  title, hint, count, loading, failed, action, accent, onClick,
}: {
  title: string;
  /** One short sentence: what this number means. */
  hint: string;
  count: number | null;
  loading?: boolean;
  /** The count could not be loaded — say so rather than show a misleading 0. */
  failed?: boolean;
  /** The verb on the card, e.g. "Approve", "Receive Material". */
  action: string;
  accent?: string;
  onClick: () => void;
}) {
  // A skeleton while loading and "—" when it failed: never a number that is not real.
  const unknown = failed || count === null;
  return (
    <button
      type="button" className="work-card" onClick={onClick}
      style={accent ? ({ '--work-accent': accent } as CSSProperties) : undefined}
      aria-busy={loading || undefined}
    >
      <span className={`work-card-count ${!loading && !unknown && count === 0 ? 'is-zero' : ''}`}>
        {loading ? <Skeleton w={56} h={28} /> : unknown ? '—' : String(count)}
      </span>
      <span className="work-card-title">{title}</span>
      <span className="work-card-hint">{!loading && unknown ? 'Could not load this number. Open the list to see the work.' : hint}</span>
      <span className="work-card-action">{action} <ArrowRight size={16} aria-hidden /></span>
    </button>
  );
}

/* ── Choice cards ────────────────────────────────────────────────────────── */

export interface Choice {
  key: string;
  title: string;
  /** One short sentence that says when to use this choice. */
  text: string;
  icon: ReactNode;
  go?: string;
  /** Optional small note under the text, e.g. "3 items are waiting". */
  note?: ReactNode;
}

export function ChoiceCards({ choices, onChoose }: { choices: Choice[]; onChoose: (key: string) => void }) {
  return (
    <div className="choice-grid">
      {choices.map((c) => (
        <button key={c.key} type="button" className="choice-card" onClick={() => onChoose(c.key)}>
          <span className="choice-card-icon">{c.icon}</span>
          <span>
            <span className="choice-card-title" style={{ display: 'block' }}>{c.title}</span>
            <span className="choice-card-text" style={{ display: 'block' }}>{c.text}</span>
            {c.note && <span className="choice-card-text" style={{ display: 'block', marginTop: 6, fontWeight: 600 }}>{c.note}</span>}
            <span className="choice-card-go">{c.go ?? 'Start'} <ArrowRight size={16} /></span>
          </span>
        </button>
      ))}
    </div>
  );
}

/* ── Step bar ────────────────────────────────────────────────────────────── */

/** The owner's four steps for every pick-and-save flow: Indent → PO, PO → GRN, Requisition → Issue. */
export const WORKFLOW_STEPS = ['Select Items', 'Check Quantity', 'Confirm', 'Print/View'] as const;

/**
 * Numbered steps with the current one marked: 1. Select Items → 2. Check Quantity →
 * 3. Confirm → 4. Print/View.
 *
 *   <StepBar current={1} />                                   the owner's four steps
 *   <StepBar steps={['Fill PO details', 'Check and save']} current={0} />   a screen's own words
 *
 * `current` is the 0-based step the user is on; steps before it show as done, and
 * `current = steps.length` shows every step done. Every step keeps its number (a done
 * one is green with a tick), so the user can say "I am on step 2".
 *
 * An ordered list in a navigation landmark named by `label`: a screen reader hears
 * the position ("2 of 4"), "current step" on the current one and "done" on the ones
 * before it. Below 640 px the steps share one row as numbered columns, the name under
 * its number, rather than wrapping into rows of pills with arrows at line starts.
 */
export function StepBar({
  steps = WORKFLOW_STEPS, current, label = 'Steps',
}: { steps?: readonly string[]; current: number; label?: string }) {
  return (
    <nav className="step-bar" aria-label={label}>
      <ol className="step-bar-list">
        {steps.map((name, i) => {
          const done = i < current;
          const state = done ? 'is-done' : i === current ? 'is-current' : '';
          return (
            <li key={i} className="step-bar-step" aria-current={i === current ? 'step' : undefined}>
              {i > 0 && <ArrowRight size={14} className="step-bar-sep" aria-hidden />}
              <span className={`step-bar-item ${state}`}>
                <span className="step-no">{i + 1}</span>
                <span className="step-name">{name}</span>
                {done && <Check size={14} className="step-done" aria-hidden />}
                {done && <span className="sr-only"> (done)</span>}
              </span>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/* ── Help strip ──────────────────────────────────────────────────────────── */

export function HelpStrip({
  children, tone = 'info',
}: { children: ReactNode; tone?: 'info' | 'warning' | 'danger' | 'success' }) {
  const Icon = tone === 'info' ? Info : tone === 'success' ? CircleCheck : AlertTriangle;
  return (
    <div className={`help-strip ${tone === 'info' ? '' : `is-${tone}`}`} role={tone === 'danger' ? 'alert' : undefined}>
      <Icon size={18} style={{ flexShrink: 0, marginTop: 2 }} />
      <div>{children}</div>
    </div>
  );
}

/* ── Selection bar ───────────────────────────────────────────────────────── */

export function SelectionBar({
  text, sub, empty, children,
}: { text: ReactNode; sub?: ReactNode; empty?: boolean; children: ReactNode }) {
  return (
    <div className={`select-bar ${empty ? 'is-empty' : ''}`}>
      <div className="grow">
        <div className="select-bar-text">{text}</div>
        {sub && <div className="select-bar-sub">{sub}</div>}
      </div>
      {children}
    </div>
  );
}

/* ── Plain-word receipt status ───────────────────────────────────────────── */

/** A status word is only useful to the reader if it is one they would say. */
export function receiptStatusLabel(lineStatus: string): string {
  if (lineStatus === 'AWAITING_RECEIPT') return 'Nothing received yet';
  if (lineStatus === 'PARTIALLY_RECEIVED') return 'Partly Received'; // the owner's word, as in lib/status.ts
  if (lineStatus === 'COMPLETED') return 'Fully received';
  if (lineStatus === 'CLOSED') return 'Closed';
  return lineStatus.replace(/_/g, ' ').toLowerCase();
}

/**
 * A PO line's receipt state, in the same words on every screen that shows it.
 * The tone comes from the shared status map, so "Nothing received yet" is the
 * info tone of AWAITING_RECEIPT everywhere (v2 showed it neutral here, info
 * elsewhere).
 */
export function ReceiptBadge({ status }: { status: string }) {
  return <Badge tone={statusMeta(status).tone} plain>{receiptStatusLabel(status)}</Badge>;
}

/* ── Review cells ────────────────────────────────────────────────────────── */

export function ReviewGrid({ cells }: { cells: { label: string; value: ReactNode }[] }) {
  return (
    <div className="review-grid">
      {cells.map((c) => (
        <div key={c.label} className="review-cell">
          <div className="review-cell-label">{c.label}</div>
          <div className="review-cell-value">{c.value}</div>
        </div>
      ))}
    </div>
  );
}
