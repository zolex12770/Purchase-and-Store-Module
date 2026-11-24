import { describe, it, expect } from 'vitest';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ErrorBoundary, clearedState, isChunkLoadError, type ErrorBoundaryState } from './ErrorBoundary';

/** React's own order: getDerivedStateFromError, then getDerivedStateFromProps before each render. */
function crash(state: ErrorBoundaryState, error: Error): ErrorBoundaryState {
  return { ...state, ...ErrorBoundary.getDerivedStateFromError(error) };
}
function nextProps(state: ErrorBoundaryState, resetKey: string): ErrorBoundaryState {
  const patch = ErrorBoundary.getDerivedStateFromProps({ children: null, resetKey }, state);
  return patch ? { ...state, ...patch } : state;
}

/** Draws the boundary in a given state, the way React would after a crash. */
function drawn(state: ErrorBoundaryState, props: { showDetails?: boolean; resetKey?: string } = {}): string {
  const b = new ErrorBoundary({ children: createElement('p', null, 'the page'), ...props });
  b.state = state;
  return renderToStaticMarkup(b.render() as ReactElement);
}

describe('ErrorBoundary', () => {
  it('resets when the route changes', () => {
    let s = clearedState('/purchase-orders');
    s = crash(s, new Error('boom'));
    expect(s.hasError).toBe(true);
    // A re-render on the same route keeps the error card.
    s = nextProps(s, '/purchase-orders');
    expect(s.hasError).toBe(true);
    expect(drawn(s)).toContain('This screen could not be shown');
    // Following a sidebar link clears it and draws the new page.
    s = nextProps(s, '/grn');
    expect(s).toEqual(clearedState('/grn'));
    expect(drawn(s)).toBe('<p>the page</p>');
  });

  it('shows technical details only to system.admin holders', () => {
    const err = new Error('Cannot read properties of undefined (reading "po_no")');
    const s = { ...crash(clearedState('/x'), err), detailsOpen: true };
    const plain = drawn(s, { showDetails: false });
    expect(plain).not.toContain('po_no');
    expect(plain).not.toContain('Stack Trace');
    expect(plain).not.toContain('technical details');
    expect(plain).toContain('Reload');
    const admin = drawn(s, { showDetails: true });
    expect(admin).toContain('po_no');
    expect(admin).toContain('Stack Trace');
    expect(admin).toContain('Hide technical details');
  });

  it('never claims that no data was lost', () => {
    const s = crash(clearedState('/x'), new Error('boom'));
    const html = drawn(s);
    expect(html).not.toMatch(/no business data was lost/i);
    expect(html).toMatch(/not saved may need to be entered again/);
  });

  it('offers only Reload when the page code could not be downloaded', () => {
    const chunk = new TypeError('Failed to fetch dynamically imported module: http://x/assets/PoList-abc.js');
    expect(isChunkLoadError(chunk)).toBe(true);
    expect(isChunkLoadError(Object.assign(new Error('x'), { name: 'ChunkLoadError' }))).toBe(true);
    expect(isChunkLoadError(new Error('boom'))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
    const html = drawn(crash(clearedState('/x'), chunk));
    expect(html).toContain('This screen could not be loaded');
    expect(html).toContain('Reload');
    expect(html).not.toContain('Try again');
    expect(drawn(crash(clearedState('/x'), new Error('boom')))).toContain('Try again');
  });
});
