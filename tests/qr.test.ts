import { describe, expect, it } from 'vitest';
import { blockLayout, formatBits, qrEncode, rsDivisor, rsRemainder, type QrMatrix } from '../src/ui/qr';

// GF(256) with x^8 + x^4 + x^3 + x^2 + 1, built here independently of the encoder.
const EXP: number[] = [];
const LOG: number[] = [];
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = x;
  LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
const mul = (a: number, b: number) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

/** A Reed-Solomon codeword is zero at 2^0 .. 2^(ecc-1). */
function syndromesZero(block: number[], ecc: number): boolean {
  for (let i = 0; i < ecc; i++) {
    let acc = 0;
    for (const c of block) acc = mul(acc, EXP[i]) ^ c;
    if (acc !== 0) return false;
  }
  return true;
}

const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** Reads a symbol back the way a scanner does: format, mask, codewords, blocks, then the bytes. */
function decode(m: QrMatrix): { text: string; level: number; eccOk: boolean } {
  const size = m.length;
  const ver = (size - 17) / 4;
  const at = (x: number, y: number) => (m[y][x] ? 1 : 0);
  // The format bits' first copy, around the top-left finder.
  const cells: [number, number][] = [];
  for (let i = 0; i <= 5; i++) cells.push([8, i]);
  cells.push([8, 7], [8, 8], [7, 8]);
  for (let i = 9; i < 15; i++) cells.push([14 - i, 8]);
  let f = 0;
  cells.forEach(([x, y], i) => (f |= at(x, y) << i));
  f ^= 0x5412;
  const level = f >> 13;
  const mask = (f >> 10) & 7;

  const align = ver === 1 ? [] : [6, ver * 4 + 10];
  const fixed = (x: number, y: number) => {
    if (x === 6 || y === 6) return true;
    if ((x <= 8 && y <= 8) || (x >= size - 8 && y <= 8) || (x <= 8 && y >= size - 8)) return true;
    for (const ay of align) {
      for (const ax of align) {
        if ((ax === 6 && ay === 6) || (ax === 6 && ay === size - 7) || (ax === size - 7 && ay === 6)) continue;
        if (Math.abs(x - ax) <= 2 && Math.abs(y - ay) <= 2) return true;
      }
    }
    return false;
  };
  const bits: number[] = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
        if (!fixed(x, y)) bits.push(at(x, y) ^ (MASKS[mask](x, y) ? 1 : 0));
      }
    }
  }
  const { blocks: nb, ecc, total } = blockLayout(ver);
  const cw: number[] = [];
  for (let i = 0; i < total; i++) cw.push(bits.slice(i * 8, i * 8 + 8).reduce((a, b) => (a << 1) | b, 0));
  const nShort = nb - (total % nb);
  const shortLen = Math.floor(total / nb);
  const blocks: number[][] = Array.from({ length: nb }, () => []);
  let k = 0;
  for (let i = 0; i <= shortLen - ecc; i++) {
    for (let b = 0; b < nb; b++) if (i < shortLen - ecc || b >= nShort) blocks[b].push(cw[k++]);
  }
  for (let i = 0; i < ecc; i++) for (let b = 0; b < nb; b++) blocks[b].push(cw[k++]);
  const eccOk = blocks.every((b) => syndromesZero(b, ecc));
  const data = blocks.flatMap((b) => b.slice(0, b.length - ecc));
  const stream = data.flatMap((byte) => [7, 6, 5, 4, 3, 2, 1, 0].map((s) => (byte >> s) & 1));
  const read = (from: number, n: number) => stream.slice(from, from + n).reduce((a, b) => (a << 1) | b, 0);
  expect(read(0, 4)).toBe(0b0100); // byte mode
  const count = read(4, 8);
  const bytes = Array.from({ length: count }, (_, i) => read(12 + i * 8, 8));
  return { text: new TextDecoder().decode(new Uint8Array(bytes)), level, eccOk };
}

describe('QR code', () => {
  it('computes Reed-Solomon codewords like the standard', () => {
    // "HELLO WORLD" at 1-Q, as worked through in the usual tutorials.
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236];
    expect(rsRemainder(data, rsDivisor(13))).toEqual([168, 72, 22, 82, 217, 54, 156, 0, 46, 15, 180, 122, 16]);
  });

  it('protects the format bits like the standard', () => {
    const table = ['101010000010010', '101000100100101', '101111001111100', '101101101001011', '100010111111001', '100000011001110', '100111110010111', '100101010100000'];
    expect(table.map((_, mask) => formatBits(mask).toString(2).padStart(15, '0'))).toEqual(table);
  });

  it('encodes the UPI payment link so that it reads back', () => {
    const link = 'upi://pay?pa=chinmaya90@oksbi&pn=Chinmaya%20Gandhi&cu=INR';
    const m = qrEncode(link);
    expect(m.length).toBe(33); // version 4
    const r = decode(m);
    expect(r.level).toBe(0); // M
    expect(r.eccOk).toBe(true);
    expect(r.text).toBe(link);
  });

  it('reads back at every size it makes', () => {
    for (const n of [5, 20, 40, 60, 80, 100]) {
      const text = 'strummer-drummer '.repeat(7).slice(0, n);
      const r = decode(qrEncode(text));
      expect(r.eccOk).toBe(true);
      expect(r.text).toBe(text);
    }
  });

  it('draws the finders, the timing lines and the dark module', () => {
    const m = qrEncode('hello');
    const size = m.length;
    for (const [cx, cy] of [
      [3, 3],
      [size - 4, 3],
      [3, size - 4],
    ]) {
      expect(m[cy][cx]).toBe(true);
      expect(m[cy - 2][cx]).toBe(false);
      expect(m[cy - 3][cx]).toBe(true);
    }
    for (let i = 8; i < size - 8; i++) {
      expect(m[6][i]).toBe(i % 2 === 0);
      expect(m[i][6]).toBe(i % 2 === 0);
    }
    expect(m[size - 8][8]).toBe(true);
  });
});
