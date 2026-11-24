/**
 * The screen shown when a page fails to draw (Release 1, WP-UI1).
 *
 * - It resets when the route changes (`resetKey`): one boundary wraps every route, and
 *   before this a single crash kept the error card on screen for every sidebar link
 *   until "Try again" or a reload.
 * - Technical details (message, stack) are shown only to system.admin holders
 *   (`showDetails`); everyone else gets a plain message and Reload.
 * - It does not claim that no data was lost: an unsaved form on the failed screen is.
 * - A page whose code could not be downloaded (a new release, a dropped connection)
 *   cannot be recovered by drawing it again, so only Reload is offered.
 *
 * `RouteErrorBoundary` is the wrapper App.tsx uses: it passes the path and the right.
 */
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { AlertTriangle, RotateCcw, Home, ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import { Button } from './ui';
import { useAuth } from '../lib/auth';

interface Props {
  children: ReactNode;
  fallbackTitle?: string;
  onReset?: () => void;
  /** When this changes (the route), a shown error is cleared and the children drawn again. */
  resetKey?: string;
  /** Show the error message and stack (system.admin only). */
  showDetails?: boolean;
}

export interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  errorInfo: ErrorInfo | null;
  detailsOpen: boolean;
  /** The resetKey the current state belongs to. */
  resetKey: string | undefined;
}

/** A lazily loaded page whose code could not be fetched. */
export function isChunkLoadError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { name?: unknown; message?: unknown };
  if (e.name === 'ChunkLoadError') return true;
  const message = typeof e.message === 'string' ? e.message : '';
  return /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Loading chunk [\w-]+ failed|Unable to preload CSS/i
    .test(message);
}

/** The cleared state for a key. */
export const clearedState = (resetKey: string | undefined): ErrorBoundaryState => ({
  hasError: false, error: null, errorInfo: null, detailsOpen: false, resetKey,
});

export class ErrorBoundary extends Component<Props, ErrorBoundaryState> {
  public override state: ErrorBoundaryState = clearedState(this.props.resetKey);

  public static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { hasError: true, error, errorInfo: null, detailsOpen: false };
  }

  /**
   * A new route clears the error: the user who follows a sidebar link after a crash gets
   * that page, not the old error card.
   */
  public static getDerivedStateFromProps(props: Props, state: ErrorBoundaryState): Partial<ErrorBoundaryState> | null {
    if (props.resetKey !== state.resetKey) return clearedState(props.resetKey);
    return null;
  }

  public override componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('ErrorBoundary caught error:', error, errorInfo);
    this.setState({ errorInfo });
  }

  private handleReset = () => {
    this.setState(clearedState(this.props.resetKey));
    if (this.props.onReset) {
      this.props.onReset();
    }
  };

  public override render() {
    if (!this.state.hasError) return this.props.children;
    const chunk = isChunkLoadError(this.state.error);
    const details = Boolean(this.props.showDetails);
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
              {this.props.fallbackTitle ?? (chunk ? 'This screen could not be loaded' : 'This screen could not be shown')}
            </h2>
            <p style={{ margin: '6px 0 0', fontSize: 'var(--fs-13)', color: 'var(--text-3)' }}>
              {chunk
                ? 'Part of the application could not be downloaded, usually because a new version was installed or the network dropped. Reload the page to continue.'
                : 'Something went wrong while drawing this screen. Reload the page to continue. Anything you had typed on this screen and not saved may need to be entered again. If it happens again, tell your administrator what you were doing.'}
            </p>
          </div>
        </div>

        {details && (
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
        )}

        <div className="row" style={{ gap: 'var(--space-2-5)', flexWrap: 'wrap', marginTop: details ? 0 : 'var(--space-4)' }}>
          <Button
            variant="primary"
            size="sm"
            icon={<RefreshCw size={14} />}
            onClick={() => window.location.reload()}
          >
            Reload
          </Button>
          {!chunk && (
            <Button
              variant="secondary"
              size="sm"
              icon={<RotateCcw size={14} />}
              onClick={this.handleReset}
            >
              Try again
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            icon={<Home size={14} />}
            onClick={() => { window.location.href = '/home'; }}
          >
            Go to Home
          </Button>
          {details && (
            <button
              type="button"
              onClick={() => this.setState((s) => ({ detailsOpen: !s.detailsOpen }))}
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
              {this.state.detailsOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              {this.state.detailsOpen ? 'Hide technical details' : 'Show technical details'}
            </button>
          )}
        </div>

        {details && this.state.detailsOpen && (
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
}

/**
 * The boundary around the routes: cleared whenever the path changes, details for
 * system.admin holders only.
 */
export function RouteErrorBoundary({ children }: { children: ReactNode }) {
  const location = useLocation();
  const { can } = useAuth();
  return (
    <ErrorBoundary resetKey={location.pathname} showDetails={can('system.admin')}>
      {children}
    </ErrorBoundary>
  );
}
