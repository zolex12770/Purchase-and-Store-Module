/**
 * A small, self-contained QR Code encoder (ISO/IEC 18004) for the two-factor enrolment screen
 * (p2-auth): there is no QR library in this project and no new dependency may be added.
 *
 * Scope: byte mode (UTF-8), error correction level M, versions 1–10 (up to 213 bytes, plenty
 * for an otpauth:// URI). It builds the module matrix — finder, separator, timing and
 * alignment patterns, the dark module, format and version information, Reed–Solomon error
 * correction over GF(256) with interleaved blocks, the zigzag data placement — and picks the
 * mask with the lowest penalty score. `qrSvgPath` turns the matrix into one SVG path.
 *
 * The structure follows the public specification (and the well-known reference
 * implementation by Project Nayuki, MIT licence); nothing here is a secret or touches the network.
 */

export interface QrCode {
  version: number;
  size: number;
  mask: number;
  /** modules[y][x]: true = dark. */
  modules: boolean[][];
}

/** Level M: error correction codewords per block, and the blocks as [count, data codewords]. */
const LEVEL_M: Record<number, { ec: number; groups: [number, number][] }> = {
  1: { ec: 10, groups: [[1, 16]] },
  2: { ec: 16, groups: [[1, 28]] },
  3: { ec: 26, groups: [[1, 44]] },
  4: { ec: 18, groups: [[2, 32]] },
  5: { ec: 24, groups: [[2, 43]] },
  6: { ec: 16, groups: [[4, 27]] },
  7: { ec: 18, groups: [[4, 31]] },
  8: { ec: 22, groups: [[2, 38], [2, 39]] },
  9: { ec: 22, groups: [[3, 36], [2, 37]] },
  10: { ec: 26, groups: [[4, 43], [1, 44]] },
};
export const MAX_VERSION = 10;
/** Format bits of error correction level M. */
const EC_LEVEL_M_BITS = 0b00;

export function dataCodewords(version: number): number {
  return LEVEL_M[version]!.groups.reduce((n, [count, len]) => n + count * len, 0);
}

function countBits(version: number): number {
  return version <= 9 ? 8 : 16;
}

/** The largest number of bytes version `version` holds at level M. */
export function byteCapacity(version: number): number {
  return Math.floor((dataCodewords(version) * 8 - 4 - countBits(version)) / 8);
}

/* ── GF(256) and Reed–Solomon ──────────────────────────────────────────────── */

export function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

function rsDivisor(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < result.length; j += 1) {
      result[j] = gfMul(result[j]!, root);
      if (j + 1 < result.length) result[j]! ^= result[j + 1]!;
    }
    root = gfMul(root, 0x02);
  }
  return result;
}

/** The `degree` error correction codewords for `data`. */
export function rsRemainder(data: number[], degree: number): number[] {
  const divisor = rsDivisor(degree);
  const result = new Array<number>(degree).fill(0);
  for (const b of data) {
    const factor = b ^ result.shift()!;
    result.push(0);
    divisor.forEach((coef, i) => { result[i]! ^= gfMul(coef, factor); });
  }
  return result;
}

/* ── Data codewords ────────────────────────────────────────────────────────── */

function utf8(text: string): number[] {
  return Array.from(new TextEncoder().encode(text));
}

/** The smallest version that holds `byteLength` bytes, or null when even version 10 cannot. */
export function chooseVersion(byteLength: number): number | null {
  for (let v = 1; v <= MAX_VERSION; v += 1) if (byteLength <= byteCapacity(v)) return v;
  return null;
}

function dataCodewordsFor(bytes: number[], version: number): number[] {
  const bits: number[] = [];
  const put = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };
  put(0b0100, 4); // byte mode
  put(bytes.length, countBits(version));
  for (const b of bytes) put(b, 8);
  const capacity = dataCodewords(version) * 8;
  put(0, Math.min(4, capacity - bits.length)); // terminator
  while (bits.length % 8 !== 0) bits.push(0);
  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((n, bit) => (n << 1) | bit, 0));
  for (let pad = 0xec; out.length < dataCodewords(version); pad ^= 0xec ^ 0x11) out.push(pad);
  return out;
}

/** Splits the data into blocks, adds each block's error correction, and interleaves them. */
export function interleave(data: number[], version: number): number[] {
  const { ec, groups } = LEVEL_M[version]!;
  const blocks: { data: number[]; ecc: number[] }[] = [];
  let k = 0;
  for (const [count, len] of groups) {
    for (let i = 0; i < count; i += 1) {
      const d = data.slice(k, k + len);
      k += len;
      blocks.push({ data: d, ecc: rsRemainder(d, ec) });
    }
  }
  const out: number[] = [];
  const longest = Math.max(...blocks.map((b) => b.data.length));
  for (let i = 0; i < longest; i += 1) for (const b of blocks) if (i < b.data.length) out.push(b.data[i]!);
  for (let i = 0; i < ec; i += 1) for (const b of blocks) out.push(b.ecc[i]!);
  return out;
}

/* ── The matrix ────────────────────────────────────────────────────────────── */

export function alignmentPositions(version: number): number[] {
  if (version === 1) return [];
  const size = version * 4 + 17;
  const count = Math.floor(version / 7) + 2;
  const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const result = [6];
  for (let pos = size - 7; result.length < count; pos -= step) result.splice(1, 0, pos);
  return result;
}

const bit = (x: number, i: number) => ((x >>> i) & 1) !== 0;

export function formatBits(mask: number): number {
  const data = (EC_LEVEL_M_BITS << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

export function versionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

class Matrix {
  readonly modules: boolean[][];
  readonly isFunction: boolean[][];
  constructor(readonly size: number) {
    this.modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
    this.isFunction = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  }
  setFunction(x: number, y: number, dark: boolean) {
    this.modules[y]![x] = dark;
    this.isFunction[y]![x] = true;
  }
}

function drawFormat(m: Matrix, mask: number) {
  const bits = formatBits(mask);
  const size = m.size;
  for (let i = 0; i <= 5; i += 1) m.setFunction(8, i, bit(bits, i));
  m.setFunction(8, 7, bit(bits, 6));
  m.setFunction(8, 8, bit(bits, 7));
  m.setFunction(7, 8, bit(bits, 8));
  for (let i = 9; i < 15; i += 1) m.setFunction(14 - i, 8, bit(bits, i));
  for (let i = 0; i < 8; i += 1) m.setFunction(size - 1 - i, 8, bit(bits, i));
  for (let i = 8; i < 15; i += 1) m.setFunction(8, size - 15 + i, bit(bits, i));
  m.setFunction(8, size - 8, true); // the dark module
}

function drawFunctionPatterns(m: Matrix, version: number) {
  const size = m.size;
  for (let i = 0; i < size; i += 1) {
    m.setFunction(6, i, i % 2 === 0);
    m.setFunction(i, 6, i % 2 === 0);
  }
  const finder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        const x = cx + dx;
        const y = cy + dy;
        if (x >= 0 && x < size && y >= 0 && y < size) m.setFunction(x, y, dist !== 2 && dist !== 4);
      }
    }
  };
  finder(3, 3);
  finder(size - 4, 3);
  finder(3, size - 4);
  const align = alignmentPositions(version);
  const n = align.length;
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < n; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          m.setFunction(align[i]! + dx, align[j]! + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }
  drawFormat(m, 0); // reserved now, written with the chosen mask later
  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      m.setFunction(a, b, bit(bits, i));
      m.setFunction(b, a, bit(bits, i));
    }
  }
}

function placeCodewords(m: Matrix, codewords: number[]) {
  const size = m.size;
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!m.isFunction[y]![x] && i < codewords.length * 8) {
          m.modules[y]![x] = bit(codewords[i >>> 3]!, 7 - (i & 7));
          i += 1;
        }
      }
    }
  }
}

export function maskApplies(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

function applyMask(m: Matrix, mask: number) {
  for (let y = 0; y < m.size; y += 1) {
    for (let x = 0; x < m.size; x += 1) {
      if (!m.isFunction[y]![x] && maskApplies(mask, x, y)) m.modules[y]![x] = !m.modules[y]![x];
    }
  }
}

/** The specification's penalty score (runs, 2×2 blocks, finder-like patterns, dark balance). */
export function penalty(modules: boolean[][]): number {
  const size = modules.length;
  let score = 0;
  const lines: boolean[][] = [];
  for (let y = 0; y < size; y += 1) lines.push(modules[y]!);
  for (let x = 0; x < size; x += 1) lines.push(modules.map((row) => row[x]!));
  const finderA = [true, false, true, true, true, false, true, false, false, false, false];
  const finderB = [...finderA].reverse();
  for (const line of lines) {
    let run = 1;
    for (let i = 1; i <= size; i += 1) {
      if (i < size && line[i] === line[i - 1]) run += 1;
      else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    for (let i = 0; i + 11 <= size; i += 1) {
      const matches = (p: boolean[]) => p.every((v, k) => line[i + k] === v);
      if (matches(finderA) || matches(finderB)) score += 40;
    }
  }
  for (let y = 0; y + 1 < size; y += 1) {
    for (let x = 0; x + 1 < size; x += 1) {
      const c = modules[y]![x];
      if (c === modules[y]![x + 1] && c === modules[y + 1]![x] && c === modules[y + 1]![x + 1]) score += 3;
    }
  }
  const dark = modules.reduce((n, row) => n + row.filter(Boolean).length, 0);
  const total = size * size;
  score += Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10;
  return score;
}

/** Encodes `text` (UTF-8, byte mode, level M). Throws when it does not fit version 10. */
export function encodeQr(text: string, forceMask?: number): QrCode {
  const bytes = utf8(text);
  const version = chooseVersion(bytes.length);
  if (version === null) throw new Error(`Text too long for a QR code here (${bytes.length} bytes; at most ${byteCapacity(MAX_VERSION)}).`);
  const codewords = interleave(dataCodewordsFor(bytes, version), version);
  const size = version * 4 + 17;

  let best: { mask: number; modules: boolean[][]; score: number } | null = null;
  const masks = forceMask === undefined ? [0, 1, 2, 3, 4, 5, 6, 7] : [forceMask];
  for (const mask of masks) {
    const m = new Matrix(size);
    drawFunctionPatterns(m, version);
    placeCodewords(m, codewords);
    applyMask(m, mask);
    drawFormat(m, mask);
    const score = penalty(m.modules);
    if (!best || score < best.score) best = { mask, modules: m.modules, score };
  }
  return { version, size, mask: best!.mask, modules: best!.modules };
}

/** One SVG path (in module units) for the dark modules, offset by a quiet zone of `margin` modules. */
export function qrSvgPath(qr: QrCode, margin = 4): string {
  const parts: string[] = [];
  for (let y = 0; y < qr.size; y += 1) {
    for (let x = 0; x < qr.size; x += 1) {
      if (qr.modules[y]![x]) parts.push(`M${x + margin},${y + margin}h1v1h-1z`);
    }
  }
  return parts.join('');
}
