import { describe, it, expect } from 'vitest';
import { distributeQty } from '../lib/format';

describe('distributeQty helper', () => {
  it('splits whole quantity evenly when count divides cleanly', () => {
    expect(distributeQty(100, 4)).toEqual([
      '25.0000',
      '25.0000',
      '25.0000',
      '25.0000',
    ]);
  });

  it('distributes remainder to earlier labels when count does not divide evenly', () => {
    expect(distributeQty(10, 3)).toEqual([
      '4.0000',
      '3.0000',
      '3.0000',
    ]);
  });

  it('handles single label allocation', () => {
    expect(distributeQty(75.5, 1)).toEqual(['75.5000']);
  });

  it('handles fractional remainder by placing it on the last label', () => {
    const res = distributeQty(10.5, 2);
    // 10 whole -> 5, 5; plus 0.5 on the last -> 5.0000, 5.5000
    expect(res).toEqual(['5.0000', '5.5000']);
    const sum = res.reduce((a, b) => a + Number(b), 0);
    expect(sum).toBeCloseTo(10.5, 4);
  });

  it('returns valid numbers summing to exact total for complex quantities', () => {
    const total = 123.4567;
    const count = 5;
    const res = distributeQty(total, count);
    expect(res).toHaveLength(count);
    const sum = res.reduce((a, b) => a + Number(b), 0);
    expect(sum).toBeCloseTo(total, 4);
  });
});
