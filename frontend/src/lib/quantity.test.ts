import { describe, it, expect } from 'vitest';
import {
  QTY_PATTERN, qtyUnits, unitsText, plainQty, sumQty, minusQty, compareQty, takeInOrder, takeFromLots,
  distributeEvenly, quantityProblem, checkLineQuantities, isBlankLine,
} from './quantity';

/**
 * Owner P0 (2026-12-01): "When I enter a quantity for one item line, the same quantity sometimes
 * automatically appears in other item lines. In some cases, the quantity does not save at all."
 * The rule here is the browser half of backend domain/quantity-input.ts.
 */
describe('exact quantities in ten-thousandths', () => {
  it('reads text and numbers exactly, rounding half up at the 4th decimal', () => {
    expect(qtyUnits('12.4')).toBe(124000n);
    expect(qtyUnits(12.4)).toBe(124000n);
    expect(qtyUnits('1.700000000000001')).toBe(17000n);
    expect(qtyUnits('0.00005')).toBe(1n);
    expect(qtyUnits('0.00004')).toBe(0n);
    expect(qtyUnits('8.')).toBe(80000n);
    expect(qtyUnits('-1')).toBe(-10000n);
    expect(qtyUnits(1e-7)).toBe(0n);
    expect(qtyUnits('99999999999999.9999')).toBe(999999999999999999n);
    for (const bad of ['', ' ', 'abc', '1,000', '1e3', '.', null, undefined, Number.NaN]) expect(qtyUnits(bad)).toBeNull();
  });

  it('writes the register\'s text, and the shortest exact text', () => {
    expect(unitsText(124000n)).toBe('12.4000');
    expect(unitsText(-5n)).toBe('-0.0005');
    expect(plainQty('12.4000')).toBe('12.4');
    expect(plainQty(6)).toBe('6');
    expect(plainQty('100000')).toBe('100000');
    expect(plainQty('100001.0000')).toBe('100001');
  });

  it('adds and subtracts without floating-point error, even at 14 digits', () => {
    expect(10.7 + 1.7).not.toBe(12.4); // what the old forms computed
    expect(sumQty(['10.7', '1.7'])).toBe('12.4000');
    expect(sumQty(['0.1', '0.2'])).toBe('0.3000');
    expect(sumQty(['99999999999999.9999', '0.0001'])).toBe('100000000000000.0000');
    expect(sumQty(['8', '', null, 'abc'])).toBe('8.0000');
    expect(minusQty('12.4', '10.7')).toBe('1.7000');
    expect([compareQty('0.3', sumQty(['0.1', '0.2'])), compareQty('1', '2'), compareQty('2', 1)]).toEqual([0, -1, 1]);
  });

  it('takes a quantity from parts in order, exactly (indent sources, MLN lots)', () => {
    expect(takeInOrder(['10.7', '5.35'], '12.4')).toEqual(['10.7000', '1.7000']);
    expect(takeInOrder(['0.1', '0.2'], '0.3')).toEqual(['0.1000', '0.2000']);
    expect(takeInOrder(['0.7', '0.6'], '1.1')).toEqual(['0.7000', '0.4000']);
    expect(takeInOrder([3.3, 3.3, 3.3], 9.9)).toEqual(['3.3000', '3.3000', '3.3000']);
    expect(takeInOrder(['2', '3'], '10')).toEqual(['2.0000', '3.0000']);
    expect(takeInOrder(['2', '0', '3'], '4')).toEqual(['2.0000', '0.0000', '2.0000']);
    expect(takeFromLots([{ key: 'MLN-1', available: '10.7' }, { key: 'MLN-2', available: '5.35' }, { key: 'MLN-3', available: '9' }], '12.4'))
      .toEqual({ 'MLN-1': '10.7', 'MLN-2': '1.7' });
  });

  it('the takes always add up exactly to what is wanted, or to all there is (random 4-decimal parts)', () => {
    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const q4 = () => (Math.floor(rnd() * 1_000_000) / 10_000).toFixed(4);
    for (let n = 0; n < 500; n += 1) {
      const parts = Array.from({ length: 1 + Math.floor(rnd() * 5) }, q4);
      const wanted = q4();
      const takes = takeInOrder(parts, wanted);
      const all = sumQty(parts);
      expect(sumQty(takes)).toBe(compareQty(wanted, all) <= 0 ? sumQty([wanted]) : all);
      takes.forEach((t, i) => expect(compareQty(t, parts[i])).toBeLessThanOrEqual(0));
    }
  });

  it('splits a quantity over labels evenly and exactly', () => {
    expect(distributeEvenly(10, 3)).toEqual(['4.0000', '3.0000', '3.0000']);
    expect(distributeEvenly('10.5', 2)).toEqual(['5.0000', '5.5000']);
    expect(distributeEvenly('10.7', 3)).toEqual(['4.0000', '3.0000', '3.7000']);
    expect(sumQty(distributeEvenly('123.4567', 5))).toBe('123.4567');
  });
});

describe('the line quantity rule', () => {
  it('accepts what the register holds and refuses everything else, as the server does', () => {
    for (const ok of ['0.0001', '8', '100001', '12.5', '99999999999999.9999', '007']) {
      expect([ok, quantityProblem(ok)]).toEqual([ok, null]);
      expect(QTY_PATTERN.test(ok)).toBe(true);
    }
    for (const bad of ['', '0', '0.0000', 'abc', '1e400', '0.00001', '123456789012345', '8.', '1,000', '-1', '.5']) {
      expect([bad, quantityProblem(bad)]).toEqual([bad, expect.any(String)]);
    }
    expect(quantityProblem('')).toBe('Enter the quantity.');
    expect(quantityProblem('0')).toBe('The quantity must be more than zero.');
  });

  it('takes only whole numbers for an item counted in whole units', () => {
    expect(quantityProblem('2.5', { wholeUnits: true, unitLabel: 'Nos' })).toBe('Enter a whole number: this item is counted in Nos.');
    expect(quantityProblem('3', { wholeUnits: true, unitLabel: 'Nos' })).toBeNull();
    expect(quantityProblem('3.0', { wholeUnits: true })).toBeNull();
    expect(quantityProblem('2.5', { wholeUnits: false })).toBeNull();
  });
});

describe('checkLineQuantities: no line is left out of a save silently', () => {
  const line = (key: string, itemId: number | null, itemCode: string, qty: string, otherInput = '') => ({ key, itemId, itemCode, qty, otherInput });

  it('the owner\'s example saves as typed: ST0466 8, ST0465 100001, ST0467 100001', () => {
    const check = checkLineQuantities([line('a', 466, 'ST0466', '8'), line('b', 465, 'ST0465', '100001'), line('c', 467, 'ST0467', '100001')]);
    expect(check).toEqual({ problems: new Map(), message: null });
  });

  it('names an item line without a valid quantity, and a quantity without an item', () => {
    const check = checkLineQuantities([
      line('a', 466, 'ST0466', ''),
      line('b', null, '', '5'),
      line('c', 465, 'ST0465', '8.'),
      line('d', null, '', ''),
    ]);
    expect([...check.problems.keys()]).toEqual(['a', 'b', 'c']);
    expect(check.problems.get('b')).toBe('Choose the item, or remove the line.');
    expect(check.message).toBe('Line 1 (ST0466): Enter the quantity. 2 more lines also need correcting.');
  });

  it('a whole-unit line with a fraction is named; an empty placeholder line is not a problem', () => {
    const check = checkLineQuantities([
      { ...line('a', 1, 'NOS1', '2.5'), wholeUnits: true, unitLabel: 'Nos' },
      line('b', null, '', ''),
    ]);
    expect(check.message).toBe('Line 1 (NOS1): Enter a whole number: this item is counted in Nos.');
    expect(isBlankLine({ itemId: null, qty: '', otherInput: '' })).toBe(true);
    expect(isBlankLine({ itemId: null, qty: '', otherInput: 'urgent' })).toBe(false);
    expect(isBlankLine({ itemId: null, qty: '3' })).toBe(false);
  });
});
