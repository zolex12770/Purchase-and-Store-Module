import { CheckCircle2, Clock, AlertCircle, HelpCircle } from 'lucide-react';
import { Card } from '../../components/ui';

export type StepState = 'completed' | 'in_progress' | 'pending' | 'blocked';

export interface WorkflowStep {
  id: string;
  number: number;
  label: string;
  description: string;
  state: StepState;
  stateLabel?: string;
}

interface WorkflowTrackerProps {
  steps: WorkflowStep[];
  title?: string;
}

const STATE_STYLES: Record<StepState, { bg: string; border: string; text: string; iconColor: string; badgeTone: 'success' | 'warning' | 'danger' | 'neutral' | 'info' }> = {
  completed: {
    bg: 'var(--success-bg, rgba(16, 185, 129, 0.08))',
    border: 'var(--success-border, #10b981)',
    text: 'var(--success-text, #065f46)',
    iconColor: '#10b981',
    badgeTone: 'success',
  },
  in_progress: {
    bg: 'var(--info-bg, rgba(59, 130, 246, 0.08))',
    border: 'var(--info-border, #3b82f6)',
    text: 'var(--info-text, #1e40af)',
    iconColor: '#3b82f6',
    badgeTone: 'info',
  },
  blocked: {
    bg: 'var(--danger-bg, rgba(239, 68, 68, 0.08))',
    border: 'var(--danger-border, #ef4444)',
    text: 'var(--danger-text, #991b1b)',
    iconColor: '#ef4444',
    badgeTone: 'danger',
  },
  pending: {
    bg: 'var(--bg-inset, #f3f4f6)',
    border: 'var(--border-subtle, #e5e7eb)',
    text: 'var(--text-muted, #6b7280)',
    iconColor: '#9ca3af',
    badgeTone: 'neutral',
  },
};

export function WorkflowTracker({ steps, title = 'GSTIN Verification & Database Workflow' }: WorkflowTrackerProps) {
  return (
    <Card style={{ marginBottom: 'var(--sp-4)', overflow: 'hidden' }}>
      <div style={{ padding: 'var(--sp-3) var(--sp-4)', background: 'var(--bg-surface)', borderBottom: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span style={{ fontSize: 'var(--text-xs)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)' }}>
          {title}
        </span>
        <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
          Step {steps.filter((s) => s.state === 'completed').length} of {steps.length} completed
        </span>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: `repeat(${steps.length}, minmax(130px, 1fr))`,
          gap: 1,
          background: 'var(--border-subtle, #e5e7eb)',
          overflowX: 'auto',
        }}
      >
        {steps.map((step) => {
          const style = STATE_STYLES[step.state];
          return (
            <div
              key={step.id}
              style={{
                background: style.bg,
                padding: 'var(--sp-3)',
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
                position: 'relative',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: 20,
                    height: 20,
                    borderRadius: '50%',
                    fontSize: 11,
                    fontWeight: 700,
                    background: step.state === 'completed' ? '#10b981' : step.state === 'in_progress' ? '#3b82f6' : step.state === 'blocked' ? '#ef4444' : 'var(--border)',
                    color: '#fff',
                  }}
                >
                  {step.number}
                </span>

                {step.state === 'completed' && <CheckCircle2 size={16} style={{ color: style.iconColor }} />}
                {step.state === 'in_progress' && <Clock size={16} style={{ color: style.iconColor }} />}
                {step.state === 'blocked' && <AlertCircle size={16} style={{ color: style.iconColor }} />}
                {step.state === 'pending' && <HelpCircle size={16} style={{ color: style.iconColor }} />}
              </div>

              <div style={{ fontWeight: 600, fontSize: 'var(--text-sm)', color: 'var(--text-primary)', marginTop: 2 }}>
                {step.label}
              </div>

              <div style={{ fontSize: 'var(--text-xs)', color: style.text, overflowWrap: 'anywhere' }}>
                {step.stateLabel || step.description}
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
