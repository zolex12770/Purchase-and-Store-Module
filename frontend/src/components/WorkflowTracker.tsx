/**
 * Workflow tracker: where a document stands in its process, step by step (the stages come
 * from lib/workflowStages.ts). One row of steps on a wide screen, a column at 760 px and below.
 *
 * Every step says its state in a word with an icon (a tick, a clock, a cross), never by colour
 * alone. The first current step is the list's aria-current step. A step that opens another
 * document is a link (keyboard focusable), and the whole step is its click target.
 * Presentational only: it fetches nothing and decides nothing a user may do.
 */
import { useId, type CSSProperties, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowUpRight, Boxes, Check, CircleDashed, ClipboardList, Clock3, FileText, Flag, ListTodo, Minus,
  PackageOpen, Route, ShieldCheck, ShoppingCart, Truck, UserCheck, Warehouse, X, type LucideIcon,
} from 'lucide-react';
import type { StageState, WorkflowStage } from '../lib/workflowStages';
import './workflowTracker.css';

export type { StageState, WorkflowStage } from '../lib/workflowStages';

export interface WorkflowTrackerStage extends WorkflowStage {
  /** Replaces the stage's own icon, shown while it is current or pending. */
  icon?: ReactNode;
}

const STAGE_ICON: Record<string, LucideIcon> = {
  indent: FileText,
  hod: UserCheck,
  'pending-po': ListTodo,
  po: ShoppingCart,
  grn: Truck,
  qc: ShieldCheck,
  stock: Warehouse,
  requisition: ClipboardList,
  'store-issue': PackageOpen,
  'stock-updated': Boxes,
  completed: Flag,
};

const STATE_WORD: Record<StageState, string> = {
  done: 'Done',
  current: 'Current',
  pending: 'Pending',
  skipped: 'Not applicable',
  stopped: 'Stopped',
};

const STATE_ICON: Record<StageState, LucideIcon> = {
  done: Check,
  current: Clock3,
  pending: CircleDashed,
  skipped: Minus,
  stopped: X,
};

/** How the line from one step to the next is drawn. */
function connectorOf(from: StageState, to: StageState): 'done' | 'active' | 'stopped' | 'skip' | 'idle' {
  if (to === 'stopped') return 'stopped';
  if (from === 'skipped' || to === 'skipped') return 'skip';
  if (to === 'current') return 'active';
  if (to === 'done') return 'done';
  return 'idle';
}

/** The line under the title: where the process stopped, what is next, or that it is complete. */
function summaryOf(stages: readonly WorkflowStage[]): { tone: 'stopped' | 'current' | 'done'; lead: string; text: string } | null {
  const stopped = stages.find((s) => s.state === 'stopped');
  if (stopped) {
    return { tone: 'stopped', lead: `Stopped at ${stopped.label}`, text: stopped.detail ?? stopped.stateLabel ?? '' };
  }
  const current = stages.filter((s) => s.state === 'current');
  if (current.length > 0) {
    const first = current[0]!;
    const more = current.length - 1;
    return {
      tone: 'current',
      lead: `Next: ${first.label}`,
      text: [first.detail, more > 0 ? `${more} more step${more === 1 ? '' : 's'} in progress` : null].filter(Boolean).join(' · '),
    };
  }
  if (stages.every((s) => s.state === 'done' || s.state === 'skipped')) {
    const all = stages.every((s) => s.state === 'done');
    return { tone: 'done', lead: 'Complete', text: all ? 'every step is done' : 'every step that applies is done' };
  }
  return null;
}

export function WorkflowTracker({
  stages, title = 'Progress', status, className,
}: {
  stages: readonly WorkflowTrackerStage[];
  /** The process's name ("Purchase process"); it also names the region for screen readers. */
  title?: ReactNode;
  /** The document's current status, e.g. its StatusBadge. */
  status?: ReactNode;
  className?: string;
}) {
  const titleId = useId();
  if (stages.length === 0) return null;
  const firstCurrent = stages.findIndex((s) => s.state === 'current');
  const summary = summaryOf(stages);

  return (
    <section className={['wf-tracker', 'no-print', className].filter(Boolean).join(' ')} aria-labelledby={titleId}>
      <div className="wf-head">
        <div className="wf-head-main">
          <span className="wf-head-icon" aria-hidden><Route size={15} strokeWidth={2.25} /></span>
          <div className="wf-head-text">
            <h2 className="wf-title" id={titleId}>{title}</h2>
            {summary && (
              <p className={`wf-summary is-${summary.tone}`}>
                <span className="wf-summary-lead">{summary.lead}</span>
                {summary.text && <> — {summary.text}</>}
              </p>
            )}
          </div>
        </div>
        {status != null && (
          <div className="wf-status">
            <span className="wf-status-key">Status</span>
            {status}
          </div>
        )}
      </div>

      <ol className="wf-steps" role="list">
        {stages.map((stage, i) => (
          <WorkflowStep
            key={stage.key}
            stage={stage}
            index={i}
            next={stages[i + 1]}
            isCurrentStep={i === firstCurrent}
          />
        ))}
      </ol>
    </section>
  );
}

function WorkflowStep({
  stage, index, next, isCurrentStep,
}: { stage: WorkflowTrackerStage; index: number; next?: WorkflowTrackerStage; isCurrentStep: boolean }) {
  const StageIcon = STAGE_ICON[stage.key] ?? CircleDashed;
  const StateIcon = STATE_ICON[stage.state];
  const node = stage.state === 'done' ? <Check size={17} strokeWidth={2.75} />
    : stage.state === 'stopped' ? <X size={17} strokeWidth={2.75} />
    : stage.state === 'skipped' ? <Minus size={16} strokeWidth={2.5} />
    : stage.icon ?? <StageIcon size={16} strokeWidth={2} />;
  const opens = stage.toLabel ?? 'the linked document';
  const cut = stage.label.lastIndexOf(' ');

  return (
    <li
      className={`wf-step is-${stage.state}${stage.to ? ' has-link' : ''}`}
      aria-current={isCurrentStep ? 'step' : undefined}
      style={{ '--wf-i': index } as CSSProperties}
    >
      {next && (
        <span className={`wf-conn is-${connectorOf(stage.state, next.state)}`} aria-hidden>
          <span className="wf-conn-fill" />
        </span>
      )}
      <span className="wf-node" aria-hidden>{node}</span>
      <span className="wf-body">
        {stage.to ? (
          <Link to={stage.to} className="wf-label wf-link" title={`Open ${opens}`}>
            {/* The arrow stays on the line of the label's last word. */}
            {cut > 0 && stage.label.slice(0, cut + 1)}
            <span className="wf-nowrap">
              {stage.label.slice(cut + 1)}
              <ArrowUpRight size={12} strokeWidth={2.25} className="wf-link-icon" aria-hidden />
            </span>
            <span className="sr-only">, open {opens}</span>
          </Link>
        ) : (
          <span className="wf-label">{stage.label}</span>
        )}
        <span className="wf-state">
          <StateIcon size={12} strokeWidth={2.5} aria-hidden />
          {stage.stateLabel ?? STATE_WORD[stage.state]}
        </span>
        {stage.owner && <span className="wf-owner">{stage.owner}</span>}
        {stage.detail && <span className="wf-detail" title={stage.detail}>{stage.detail}</span>}
      </span>
    </li>
  );
}
