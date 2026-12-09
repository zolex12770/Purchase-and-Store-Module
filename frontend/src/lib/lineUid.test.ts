import { describe, it, expect } from 'vitest';
import { newLineUid } from './lineUid';

/**
 * Owner P0 (2026-12-01): a quantity typed into one indent line appeared in other lines. The forms
 * built line ids from the clock, and lines made in one loop (multi-item picker) shared an id.
 */
describe('newLineUid', () => {
  it('never repeats, even for thousands of lines made in one synchronous loop', () => {
    const ids = Array.from({ length: 10_000 }, () => newLineUid());
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('keeps an edit to one line out of every other line made in the same loop', () => {
    type Line = { uid: string; qty: string };
    let lines: Line[] = Array.from({ length: 20 }, () => ({ uid: newLineUid(), qty: '' }));
    const update = (uid: string, qty: string) => { lines = lines.map((l) => (l.uid === uid ? { ...l, qty } : l)); };
    lines.forEach((l, i) => update(l.uid, String(i + 1)));
    update(lines[1]!.uid, '100001');
    expect(lines.map((l) => l.qty)).toEqual(['1', '100001', ...Array.from({ length: 18 }, (_, i) => String(i + 3))]);
  });

  it('keeps prefixes apart', () => {
    expect(newLineUid('D').startsWith('D')).toBe(true);
    expect(newLineUid()).toMatch(/^L/);
  });
});
