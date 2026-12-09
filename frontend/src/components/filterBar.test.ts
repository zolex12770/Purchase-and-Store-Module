import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DATE_PRESETS, datePresetFor } from './FilterBar';

// Wednesday 2 Dec 2026, 11:00 local time.
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 2, 11, 0, 0));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('FilterBar date presets (owner, 2-Dec)', () => {
  it('lists Today, Yesterday, This week and This month first', () => {
    expect(DATE_PRESETS.slice(0, 4).map((p) => p.label)).toEqual(['Today', 'Yesterday', 'This week', 'This month']);
  });

  it('gives each preset the dates the server filters on', () => {
    const at = (key: string) => {
      const p = DATE_PRESETS.find((x) => x.key === key)!;
      return [p.from(), p.to()];
    };
    expect(at('today')).toEqual(['2026-12-02', '2026-12-02']);
    expect(at('yesterday')).toEqual(['2026-12-01', '2026-12-01']);
    expect(at('week')).toEqual(['2026-11-30', '2026-12-02']); // Monday 30 Nov
    expect(at('mtd')).toEqual(['2026-12-01', '2026-12-02']);
  });

  it('names the preset a from/to pair is, and nothing for a custom range or an open end', () => {
    expect(datePresetFor('2026-11-30', '2026-12-02')?.label).toBe('This week');
    expect(datePresetFor('2026-12-01', '2026-12-01')?.label).toBe('Yesterday');
    expect(datePresetFor('2026-11-03', '2026-11-20')).toBeUndefined();
    expect(datePresetFor('2026-12-02', undefined)).toBeUndefined();
  });
});
