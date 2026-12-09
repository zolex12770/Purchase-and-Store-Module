import { describe, it, expect } from 'vitest';
import { retriesAfterRefresh } from './api';
import { isTwoFactorChallenge } from './auth';

describe('which 401s are renewed through /auth/refresh (p2-auth)', () => {
  it('retries every API call, /auth/me and change-password, but not the sign-in calls themselves', () => {
    expect(retriesAfterRefresh('/indents?page=1')).toBe(true);
    expect(retriesAfterRefresh('/me/2fa/status')).toBe(true);
    expect(retriesAfterRefresh('/auth/me')).toBe(true);
    expect(retriesAfterRefresh('/auth/change-password')).toBe(true);
    for (const p of ['/auth/login', '/auth/login/2fa', '/auth/refresh', '/auth/logout', '/auth/reset-password', '/auth/reset-password/validate']) {
      expect(retriesAfterRefresh(p), p).toBe(false);
    }
  });

  it('recognises the second sign-in step', () => {
    expect(isTwoFactorChallenge({ twoFactorRequired: true, challengeToken: 'x', methods: ['TOTP'], expiresAt: '' })).toBe(true);
    expect(isTwoFactorChallenge({ accessToken: 'x', user: {} })).toBe(false);
    expect(isTwoFactorChallenge(null)).toBe(false);
  });
});
