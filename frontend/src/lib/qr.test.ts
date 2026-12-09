import { describe, it, expect } from 'vitest';
import {
  encodeQr, formatBits, versionBits, gfMul, rsRemainder, byteCapacity, alignmentPositions, chooseVersion, qrSvgPath,
  MAX_VERSION,
} from './qr';

/** Evaluates the polynomial `coeffs` (highest degree first) at `x` over GF(256). */
function evalPoly(coeffs: number[], x: number): number {
  return coeffs.reduce((acc, c) => gfMul(acc, x) ^ c, 0);
}

/** Reads the first copy of the format information back out of a matrix. */
function readFormat(m: boolean[][]): number {
  let bits = 0;
  const set = (i: number, dark: boolean) => { if (dark) bits |= 1 << i; };
  for (let i = 0; i <= 5; i += 1) set(i, m[i]![8]!);
  set(6, m[7]![8]!);
  set(7, m[8]![8]!);
  set(8, m[8]![7]!);
  for (let i = 9; i < 15; i += 1) set(i, m[8]![14 - i]!);
  return bits;
}
function readFormatSecond(m: boolean[][]): number {
  const size = m.length;
  let bits = 0;
  for (let i = 0; i < 8; i += 1) if (m[8]![size - 1 - i]) bits |= 1 << i;
  for (let i = 8; i < 15; i += 1) if (m[size - 15 + i]![8]) bits |= 1 << i;
  return bits;
}

const OTPAUTH = 'otpauth://totp/Zolex%20ERP:10221?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Zolex+ERP&algorithm=SHA1&digits=6&period=30';

describe('QR code encoder (byte mode, level M, versions 1-10)', () => {
  it('has the byte capacities of the specification', () => {
    expect(Array.from({ length: MAX_VERSION }, (_, i) => byteCapacity(i + 1))).toEqual([14, 26, 42, 62, 84, 106, 122, 152, 180, 213]);
    expect(chooseVersion(14)).toBe(1);
    expect(chooseVersion(15)).toBe(2);
    expect(chooseVersion(214)).toBeNull();
  });

  it('places alignment patterns where the specification does', () => {
    expect(alignmentPositions(1)).toEqual([]);
    expect(alignmentPositions(2)).toEqual([6, 18]);
    expect(alignmentPositions(7)).toEqual([6, 22, 38]);
    expect(alignmentPositions(10)).toEqual([6, 28, 50]);
  });

  it('format and version information match the specification tables', () => {
    const levelM = ['101010000010010', '101000100100101', '101111001111100', '101101101001011',
      '100010111111001', '100000011001110', '100111110010111', '100101010100000'];
    for (let mask = 0; mask < 8; mask += 1) expect(formatBits(mask).toString(2).padStart(15, '0')).toBe(levelM[mask]);
    expect(versionBits(7)).toBe(0x07c94);
    expect(versionBits(8)).toBe(0x085bc);
    expect(versionBits(9)).toBe(0x09a99);
    expect(versionBits(10)).toBe(0x0a4d3);
  });

  it('Reed-Solomon codewords make every block a multiple of the generator polynomial', () => {
    const data = Array.from({ length: 43 }, (_, i) => (i * 37 + 11) & 0xff);
    for (const ec of [10, 16, 18, 22, 24, 26]) {
      const codeword = [...data, ...rsRemainder(data, ec)];
      let root = 1;
      for (let i = 0; i < ec; i += 1) {
        expect(evalPoly(codeword, root)).toBe(0);
        root = gfMul(root, 2);
      }
    }
    // The 1-M example of ISO/IEC 18004 (the numeric string 01234567).
    const example = [0x10, 0x20, 0x0c, 0x56, 0x61, 0x80, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11];
    expect(rsRemainder(example, 10)).toEqual([0xa5, 0x24, 0xd4, 0xc1, 0xed, 0x36, 0xc7, 0x87, 0x2c, 0x55]);
  });

  it('builds a well-formed matrix for an authenticator URI', () => {
    const qr = encodeQr(OTPAUTH);
    expect(qr.version).toBe(chooseVersion(new TextEncoder().encode(OTPAUTH).length));
    expect(qr.version).toBeGreaterThanOrEqual(7); // exercises the version information too
    expect(qr.size).toBe(qr.version * 4 + 17);
    expect(qr.modules).toHaveLength(qr.size);
    const m = qr.modules;
    const s = qr.size;

    // Finder patterns in three corners: a dark 7x7 ring, light ring, dark 3x3 centre.
    for (const [ox, oy] of [[0, 0], [s - 7, 0], [0, s - 7]] as const) {
      for (let dy = 0; dy < 7; dy += 1) {
        for (let dx = 0; dx < 7; dx += 1) {
          const ring = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
          expect(m[oy + dy]![ox + dx], `finder ${ox},${oy} at ${dx},${dy}`).toBe(ring !== 2);
        }
      }
    }
    // Separators are light.
    for (let i = 0; i < 8; i += 1) {
      expect(m[7]![i]).toBe(false);
      expect(m[i]![7]).toBe(false);
    }
    // Timing patterns alternate between the finders.
    for (let i = 8; i < s - 8; i += 1) {
      expect(m[6]![i]).toBe(i % 2 === 0);
      expect(m[i]![6]).toBe(i % 2 === 0);
    }
    // The dark module, and both copies of the format information name level M and the chosen mask.
    expect(m[s - 8]![8]).toBe(true);
    expect(readFormat(m)).toBe(formatBits(qr.mask));
    expect(readFormatSecond(m)).toBe(formatBits(qr.mask));
    // Version information (bottom-left block), versions 7 and up.
    const vb = versionBits(qr.version);
    for (let i = 0; i < 18; i += 1) expect(m[s - 11 + (i % 3)]![Math.floor(i / 3)]).toBe(((vb >>> i) & 1) === 1);
    // Roughly balanced dark/light (masking).
    const dark = m.reduce((n, row) => n + row.filter(Boolean).length, 0) / (s * s);
    expect(dark).toBeGreaterThan(0.35);
    expect(dark).toBeLessThan(0.65);
  });

  it('is deterministic, distinguishes inputs, renders an SVG path and refuses what does not fit', () => {
    const a = encodeQr('hello');
    expect(a.version).toBe(1);
    expect(encodeQr('hello').modules).toEqual(a.modules);
    expect(encodeQr('hellp').modules).not.toEqual(a.modules);
    const path = qrSvgPath(a);
    expect(path.startsWith('M')).toBe(true);
    expect(path.split('M').length - 1).toBe(a.modules.flat().filter(Boolean).length);
    expect(() => encodeQr('x'.repeat(214))).toThrow(/too long/);
    // Every mask yields valid format bits for that mask.
    for (let mask = 0; mask < 8; mask += 1) expect(readFormat(encodeQr('hello', mask).modules)).toBe(formatBits(mask));
  });
});
