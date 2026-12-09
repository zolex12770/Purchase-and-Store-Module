/**
 * The user-directory sheet's column G (owner request 2026-11-28): it must state each account's
 * real password STATE, never a password, a hash or a reset token, and never the old misleading
 * placeholder 'RESTRICTED (HASHED IN ERP)' under an "Actual Password" header.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { passwordStatusText, PASSWORD_STATUS_HEADER } from '../modules/google-sync/user-sync.js';

const now = new Date('2026-11-28T10:00:00Z');

describe('user directory sheet: password status column', () => {
  it('says the password was set by the user, with the IST date, and that it is not retrievable', () => {
    const t = passwordStatusText({ must_change_password: false, password_changed_at: '2026-11-12T05:00:00Z', locked_until: null, reset_link_expires_at: null }, now);
    expect(t).toContain('Set by the user on 12-Nov-2026');
    expect(t).toContain('not retrievable');
    expect(t).toContain('Password Management');
  });

  it('flags a temporary password that must be changed at the next sign-in', () => {
    const t = passwordStatusText({ must_change_password: true, password_changed_at: '2026-11-28T09:00:00Z', locked_until: null, reset_link_expires_at: null }, now);
    expect(t).toMatch(/^Temporary password issued 28-Nov-2026 - must be changed at next sign-in/);
  });

  it('handles an initial password and an account with no recorded change', () => {
    expect(passwordStatusText({ must_change_password: true, password_changed_at: null, locked_until: null, reset_link_expires_at: null }, now))
      .toMatch(/^Initial password - must be changed at first sign-in/);
    expect(passwordStatusText({ must_change_password: false, password_changed_at: null, locked_until: null, reset_link_expires_at: null }, now))
      .toMatch(/^No password change recorded - not retrievable/);
  });

  it('adds an open reset link and a lock only while they are still in force', () => {
    const open = passwordStatusText({ must_change_password: false, password_changed_at: '2026-11-01T00:00:00Z', locked_until: '2026-11-28T10:30:00Z', reset_link_expires_at: '2026-11-28T10:20:00Z' }, now);
    expect(open).toContain('reset link open until 28-Nov-2026 15:50');
    expect(open).toContain('ACCOUNT LOCKED until 28-Nov-2026 16:00');
    const past = passwordStatusText({ must_change_password: false, password_changed_at: '2026-11-01T00:00:00Z', locked_until: '2026-11-27T10:30:00Z', reset_link_expires_at: '2026-11-27T10:20:00Z' }, now);
    expect(past).not.toContain('reset link');
    expect(past).not.toContain('LOCKED');
  });

  it('never carries anything that looks like a secret, and the old placeholder and header are gone', () => {
    const t = passwordStatusText({ must_change_password: false, password_changed_at: '2026-11-12T05:00:00Z', locked_until: null, reset_link_expires_at: null }, now);
    expect(t).not.toMatch(/\$2[aby]\$/); // bcrypt hash prefix
    expect(PASSWORD_STATUS_HEADER).toMatch(/never stored or exported/);
    const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../modules/google-sync/user-sync.ts'), 'utf8');
    expect(src).not.toContain("'RESTRICTED (HASHED IN ERP)'");
    expect(src).not.toMatch(/'Actual Password',/);
    expect(src).not.toMatch(/password_hash/);
  });
});
