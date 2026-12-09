import { describe, it, expect } from 'vitest';
import { editLoadStep, recordVersion, isStaleEdit } from './editForm';
import { ApiError } from './api';

/**
 * Owner P0 (2026-12-01, lines F5/F6): an edit form filled itself from a cached, possibly stale copy
 * of its record, or refilled itself on every refetch and wiped what the user typed.
 */
describe('editLoadStep', () => {
  it('fills once, and only from a copy fetched after the form opened', () => {
    expect(editLoadStep({ filled: false, filledVersion: null, version: 'v1', fresh: false })).toBe('wait');
    expect(editLoadStep({ filled: false, filledVersion: null, version: 'v1', fresh: true })).toBe('fill');
  });

  it('never refills: the same version is kept, another one is announced as changed elsewhere', () => {
    expect(editLoadStep({ filled: true, filledVersion: 'v1', version: 'v1', fresh: true })).toBe('keep');
    expect(editLoadStep({ filled: true, filledVersion: 'v1', version: 'v2', fresh: true })).toBe('changed');
    expect(editLoadStep({ filled: true, filledVersion: 'v1', version: 'v2', fresh: false })).toBe('changed');
  });
});

describe('the record version and the stale-save refusal', () => {
  it('reads updated_at as the version', () => {
    expect(recordVersion({ updated_at: '2026-12-01T12:30:45.123Z' })).toBe('2026-12-01T12:30:45.123Z');
    expect(recordVersion({})).toBeNull();
    expect(recordVersion(undefined)).toBeNull();
  });

  it('recognises the server\'s 409 for a save over someone else\'s, and only that', () => {
    expect(isStaleEdit(new ApiError(409, 'CONFLICT', 'changed by someone else', [], { rule: 'STALE_EDIT' }))).toBe(true);
    expect(isStaleEdit(new ApiError(409, 'CONFLICT', 'still being saved', [], { idempotency: 'IN_PROGRESS' }))).toBe(false);
    expect(isStaleEdit(new ApiError(422, 'VALIDATION_ERROR', 'bad'))).toBe(false);
    expect(isStaleEdit(new Error('x'))).toBe(false);
  });
});
