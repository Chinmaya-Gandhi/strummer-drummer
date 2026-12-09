import { describe, expect, it } from 'vitest';
import { STYLES, STYLE_ORDER } from '../src/music/styles';
import { Drummer, buildUp, mainPart, parsePattern, type Hit } from '../src/music/groove';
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

describe('big finish', () => {
  /** Plays bar `bar` and returns its hits, step by step (until the drums stop). */
  const play = (d: Drummer, bar: number) => {
    d.startBar(bar);
    const out: Hit[][] = [];
    for (let s = 0; s < d.stepsPerBar && !d.ended; s++) out.push(d.hits(bar, s, 0.5));
    return out;
  };
  const meanVel = (bars: Hit[][][]) => {
    const v = bars.flat(2).map((h) => h.vel);
    return v.reduce((a, b) => a + b, 0) / v.length;
  };

  for (const inst of INSTRUMENTS) {
    for (const style of ['pop', 'waltz', 'shuffle'] as const) {
      it(`${style} on ${inst}: lifts, builds up, one big hit, then stops`, () => {
        const d = new Drummer({ style, instrument: inst, intensity: 1, percussion: true }, rng(3));
        const normal = [play(d, 0), play(d, 1)];
        d.endAt(5);
        const lift = [play(d, 2), play(d, 3)];
        expect(meanVel(lift)).toBeGreaterThan(meanVel(normal));
        const build = play(d, 4);
        const spb = d.stepsPerBeat;
        const bpb = d.beatsPerBar;
        // Every step of the beat before the last one, then down into the hit.
        for (let s = (bpb - 2) * spb; s < bpb * spb; s++) expect(build[s].length, `step ${s}`).toBeGreaterThan(0);
        const loudest = (hs: Hit[]) => Math.max(...hs.map((h) => h.vel));
        expect(loudest(build[bpb * spb - 1])).toBeGreaterThan(loudest(build[(bpb - 2) * spb]));
        expect(d.ended).toBe(false);
        const hit = play(d, 5);
        // The hit on "1", and nothing after it.
        expect(hit.length).toBe(1);
        expect(d.ended).toBe(true);
        const voices = hit[0].map((h) => h.voice);
        if (inst === 'kit') for (const v of ['kick', 'crash', 'snare']) expect(voices).toContain(v);
        else expect(voices.length).toBeGreaterThanOrEqual(2);
        expect(voices).toContain('tambourine');
      });
    }
  }

  it('builds up a whole bar on any grid', () => {
    for (const inst of INSTRUMENTS) {
      for (const [spb, bpb] of [[4, 4], [3, 4], [4, 3], [3, 3]]) {
        const lanes = buildUp(inst, spb, bpb);
        expect(lanes.length).toBeGreaterThan(1);
        for (const l of lanes) expect(l.steps.length).toBe(spb * bpb);
        // Something on every beat.
        for (let b = 0; b < bpb; b++) expect(lanes.some((l) => l.steps[b * spb])).toBe(true);
      }
    }
  });

  it('goes back to the groove if called off before the last hit', () => {
    const d = new Drummer({ style: 'pop', instrument: 'kit', intensity: 2, percussion: false }, rng(5));
    play(d, 0);
    d.endAt(3);
    play(d, 1);
    expect(d.cancelFinale()).toBe(true);
    expect(d.finaleBar).toBeNull();
    const next = play(d, 2);
    // Back in with a crash, and on it goes.
    expect(next[0].map((h) => h.voice)).toContain('crash');
    play(d, 3);
    play(d, 4);
    expect(d.ended).toBe(false);
  });

  it('cannot call off the last hit once it is played', () => {
    const d = new Drummer({ style: 'rock', instrument: 'cajon', intensity: 2, percussion: false }, rng(6));
    play(d, 0);
    d.endAt(1);
    play(d, 1);
    expect(d.ended).toBe(true);
    expect(d.cancelFinale()).toBe(false);
  });

  it('comes back in on "1" with a crash after a pause', () => {
    const d = new Drummer({ style: 'pop', instrument: 'kit', intensity: 2, percussion: false }, rng(7));
    play(d, 0);
    d.endAt(1);
    play(d, 1);
    expect(d.ended).toBe(true);
    d.restart();
    const back = play(d, 0);
    expect(d.ended).toBe(false);
    expect(back.length).toBe(d.stepsPerBar);
    expect(back[0].map((h) => h.voice)).toContain('crash');
  });
});
