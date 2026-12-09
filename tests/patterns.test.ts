import { describe, expect, it } from 'vitest';
import { STYLES, STYLE_ORDER } from '../src/music/styles';
import { Drummer, mainPart, parsePattern } from '../src/music/groove';
import type { InstrumentId, Intensity } from '../src/music/types';
import { VOICE_IDS } from '../src/music/voices';
import { SAMPLE_MANIFEST } from '../src/audio/sample-manifest';

const INSTRUMENTS: InstrumentId[] = ['kit', 'bongos', 'cajon'];

/** Seeded PRNG so failures are reproducible. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('style data', () => {
  it('has 16 styles including the Indian grooves', () => {
    expect(STYLE_ORDER.length).toBe(16);
    expect(STYLE_ORDER).toContain('keherwa');
    expect(STYLE_ORDER).toContain('dadra');
  });

  for (const id of STYLE_ORDER) {
    it(`${id}: every pattern fits whole bars`, () => {
      const s = STYLES[id];
      const bar = s.beatsPerBar * s.stepsPerBeat;
      const all = [...s.kit, ...(s.bongos ?? []), ...(s.cajon ?? []), ...s.perc];
      for (const l of all) {
        const n = parsePattern(l.p).length;
        expect(n % bar, `${id} ${l.v} "${l.p}" has ${n} steps, bar is ${bar}`).toBe(0);
        expect(VOICE_IDS).toContain(l.v);
      }
    });
  }

  it('every voice has samples', () => {
    for (const v of VOICE_IDS) expect(SAMPLE_MANIFEST[v]?.layers.length, v).toBeGreaterThan(0);
  });
});

describe('drummer', () => {
  for (const id of STYLE_ORDER) {
    for (const inst of INSTRUMENTS) {
      it(`${id} on ${inst}: plays 16 bars at every energy, then ends`, () => {
        for (const intensity of [1, 2, 3] as Intensity[]) {
          const d = new Drummer({ style: id, instrument: inst, intensity, percussion: true }, rng(intensity));
          let hits = 0;
          const voices = new Set<string>();
          d.startBar(-1);
          for (let s = 0; s < d.stepsPerBar; s++) hits += d.hits(-1, s, 0.5).length;
          for (let bar = 0; bar < 16; bar++) {
            d.startBar(bar);
            for (let s = 0; s < d.stepsPerBar; s++) {
              for (const h of d.hits(bar, s, 0.5)) {
                hits++;
                voices.add(h.voice);
                expect(h.vel).toBeGreaterThan(0);
                expect(h.vel).toBeLessThanOrEqual(1);
                expect(Math.abs(h.offset)).toBeLessThan(0.1);
              }
            }
          }
          expect(hits).toBeGreaterThan(16 * 2);
          // The main instrument is the one we asked for.
          const main = mainPart(STYLES[id], inst).map((l) => l.v);
          expect(main.some((v) => voices.has(v))).toBe(true);
          if (inst === 'kit') expect([...voices].some((v) => v.startsWith('cajon'))).toBe(false);
          if (inst === 'cajon') expect(voices.has('snare')).toBe(false);
          d.requestEnding();
          d.startBar(16);
          let endHits = 0;
          for (let s = 0; s < d.stepsPerBar; s++) endHits += d.hits(16, s, 0.5).length;
          expect(endHits).toBeGreaterThan(0);
          expect(d.ended).toBe(true);
        }
      });
    }
  }

  it('switches style at the next bar line', () => {
    const d = new Drummer({ style: 'pop', instrument: 'kit', intensity: 2, percussion: false }, rng(1));
    d.startBar(0);
    expect(d.stepsPerBeat).toBe(4);
    d.configure({ style: 'shuffle' });
    expect(d.stepsPerBeat).toBe(4);
    d.startBar(1);
    expect(d.stepsPerBeat).toBe(3);
  });
});
