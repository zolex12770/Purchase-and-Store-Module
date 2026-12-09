import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// p7-del: the button every document tab shows renders nothing for anyone without system.admin.
const auth = vi.hoisted(() => ({ held: [] as string[] }));
vi.mock('../lib/auth', () => ({
  useAuth: () => ({ can: (...asked: string[]) => asked.every((p) => auth.held.includes(p)) }),
}));

const { PermanentDeleteButton } = await import('./PermanentDeleteButton');

const render = () => renderToStaticMarkup(createElement(PermanentDeleteButton, { type: 'po', id: 5, docNo: 'Z/SS/01247' }));

describe('PermanentDeleteButton', () => {
  beforeEach(() => { auth.held = []; });

  it('renders nothing for a Purchase User, a Purchase Head or a Store User', () => {
    for (const held of [
      ['po.view', 'po.create', 'po.edit', 'po.delete', 'indent.delete'],
      ['indent.approve', 'po.approve', 'indent.reject'],
      ['grn.create', 'grn.cancel', 'direct_issue.cancel'],
    ]) {
      auth.held = held;
      expect(render()).toBe('');
    }
  });

  it('renders the delete button, closed, for an Admin (system.admin)', () => {
    auth.held = ['system.admin'];
    const html = render();
    expect(html).toContain('<button');
    expect(html).toContain('Delete Z/SS/01247 permanently (Admin only)');
    // The dialog (and its confirmation) opens only on click: nothing is deleted by rendering.
    expect(html).not.toContain('to confirm');
  });
});
