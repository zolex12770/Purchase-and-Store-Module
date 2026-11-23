import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RotateCcw, Home, ChevronDown, ChevronRight } from 'lucide-react';
import { Button } from './ui';

interface Props {
  children: ReactNode;
  fallbackTitle?: string;
  onReset?: () => void;
}

interface State {
  hasError: boolean;
  error: Error | null;
  errorInfo: ErrorInfo | null;
  showDetails: boolean;
}

export class ErrorBoundary extends Component<Props, State> {
  public override state: State = {
    hasError: false,
    error: null,
    errorInfo: null,
    showDetails: false,
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error, errorInfo: null, showDetails: false };
  }

  public override componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('ErrorBoundary caught error:', error, errorInfo);
    this.setState({ errorInfo });
  }

  private handleReset = () => {
    this.setState({ hasError: false, error: null, errorInfo: null });
    if (this.props.onReset) {
      this.props.onReset();
    }
  };

  public override render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          style={{
            margin: 'var(--space-4)',
            padding: 'var(--space-6)',
            borderRadius: 'var(--radius-lg)',
            background: 'var(--surface-1)',
            border: '1px solid var(--border-strong)',
            boxShadow: 'var(--shadow-2)',
            maxWidth: 720,
          }}
        >
          <div className="row" style={{ gap: 'var(--space-3)', alignItems: 'flex-start', marginBottom: 'var(--space-3)' }}>
            <div
              style={{
                width: 40,
                height: 40,
                borderRadius: 'var(--radius-md)',
                background: 'rgba(194, 65, 12, 0.12)',
                color: '#c2410c',
                display: 'grid',
                placeItems: 'center',
                flexShrink: 0,
              }}
            >
              <AlertTriangle size={22} strokeWidth={2.2} />
            </div>
            <div>
              <h2 style={{ fontSize: 'var(--fs-18)', fontWeight: 'var(--fw-semibold)', color: 'var(--text-1)', margin: 0 }}>
                {this.props.fallbackTitle ?? 'Something went wrong displaying this view'}
              </h2>
              <p style={{ margin: '6px 0 0', fontSize: 'var(--fs-13)', color: 'var(--text-3)' }}>
                An unexpected interface error occurred. The application is running safely, and no business data was lost.
              </p>
            </div>
          </div>

          <div
            style={{
              padding: 'var(--space-3)',
              borderRadius: 'var(--radius-sm)',
              background: 'var(--surface-sunken)',
              border: '1px solid var(--border-subtle)',
              fontFamily: 'var(--font-mono, monospace)',
              fontSize: 'var(--fs-12)',
              color: 'var(--text-2)',
              marginBottom: 'var(--space-4)',
              wordBreak: 'break-word',
            }}
          >
            {this.state.error?.message ?? 'Unknown component error'}
          </div>

          <div className="row" style={{ gap: 'var(--space-2-5)', flexWrap: 'wrap' }}>
            <Button
              variant="primary"
              size="sm"
              icon={<RotateCcw size={14} />}
              onClick={this.handleReset}
            >
              Try again
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => window.location.reload()}
            >
              Reload page
            </Button>
            <Button
              variant="secondary"
              size="sm"
              icon={<Home size={14} />}
              onClick={() => { window.location.href = '/home'; }}
            >
              Go to Home
            </Button>
            <button
              type="button"
              onClick={() => this.setState((s) => ({ showDetails: !s.showDetails }))}
              style={{
                background: 'none',
                border: 'none',
                color: 'var(--text-3)',
                fontSize: 'var(--fs-12)',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                marginLeft: 'auto',
                padding: '4px 8px',
              }}
            >
              {this.state.showDetails ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              {this.state.showDetails ? 'Hide technical details' : 'Show technical details'}
            </button>
          </div>

          {this.state.showDetails && (
            <div
              style={{
                marginTop: 'var(--space-4)',
                padding: 'var(--space-3)',
                background: '#151413',
                color: '#d6cfc4',
                borderRadius: 'var(--radius-sm)',
                fontSize: '11px',
                fontFamily: 'var(--font-mono, monospace)',
                overflowX: 'auto',
                maxHeight: 250,
              }}
            >
              <div style={{ color: '#fb923c', fontWeight: 600, marginBottom: 4 }}>Stack Trace:</div>
              <pre style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
                {this.state.error?.stack}
                {this.state.errorInfo?.componentStack}
              </pre>
            </div>
          )}
        </div>
      );
    }
    return this.props.children;
  }
}
