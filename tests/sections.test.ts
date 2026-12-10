import { describe, expect, it } from 'vitest';
import { BeatLossDetector, TempoFollower } from '../src/app/follow';
import { Drummer, type Hit } from '../src/music/groove';
import { loadSettings } from '../src/settings';

const kit = () => new Drummer({ style: 'pop', instrument: 'kit', intensity: 2, percussion: false }, () => 0.5);
/** Steps `from` to `to` of bar `bar`, and their hits. */
const play = (d: Drummer, bar: number, from: number, to: number): Hit[] => {
  const out: Hit[] = [];
  for (let s = from; s <= to; s++) out.push(...d.hits(bar, s, 0.5));
  return out;
};
const sig = (hits: Hit[]) => hits.map((h) => h.voice).join(',');
const loud = (hits: Hit[]) => hits.reduce((a, h) => a + h.vel, 0);
const crashOnOne = (d: Drummer, bar: number) => {
  d.startBar(bar);
  return d.hits(bar, 0, 0.5).some((h) => h.voice === 'crash');
};

describe('Chorus', () => {
  it('fills into a chorus and lifts the groove from the next "1", with a crash', () => {
    const d = kit();
    const verse = kit();
    const last = d.stepsPerBar - d.stepsPerBeat;
    for (const x of [d, verse]) {
      x.startBar(0);
      play(x, 0, 0, d.stepsPerBar - 1);
      x.startBar(1);
      play(x, 1, 0, d.stepsPerBeat - 1);
    }
    d.setChorus(true);
    expect(d.chorus).toBe(true);
    // The rest of this bar is the same up to its last beat, which is a fill.
    expect(sig(play(d, 1, d.stepsPerBeat, last - 1))).toBe(sig(play(verse, 1, d.stepsPerBeat, last - 1)));
    expect(sig(play(d, 1, last, d.stepsPerBar - 1))).not.toBe(sig(play(verse, 1, last, d.stepsPerBar - 1)));
    expect(crashOnOne(d, 2)).toBe(true);
    expect(crashOnOne(verse, 2)).toBe(false);
    // A notch up from there on.
    const a = play(d, 2, 1, d.stepsPerBar - 1);
    const b = play(verse, 2, 1, d.stepsPerBar - 1);
    expect(loud(a)).toBeGreaterThan(loud(b));
  });

  it('waits a bar when the request comes too late for a fill', () => {
    const d = kit();
    d.startBar(0);
    play(d, 0, 0, d.stepsPerBar - d.stepsPerBeat + 1);
    d.setChorus(true);
    play(d, 0, d.stepsPerBar - d.stepsPerBeat + 2, d.stepsPerBar - 1);
    expect(crashOnOne(d, 1)).toBe(false);
    play(d, 1, 1, d.stepsPerBar - 1);
    expect(crashOnOne(d, 2)).toBe(true);
    expect(d.chorus).toBe(true);
  });

  it('goes back to the verse, and forgets a change undone before it happened', () => {
    const d = kit();
    d.startBar(0);
    play(d, 0, 0, 1);
    d.setChorus(true);
    d.setChorus(false);
    expect(d.chorus).toBe(false);
    play(d, 0, 2, d.stepsPerBar - 1);
    expect(crashOnOne(d, 1)).toBe(false);
    play(d, 1, 1, 1);
    d.setChorus(true);
    play(d, 1, 2, d.stepsPerBar - 1);
    expect(crashOnOne(d, 2)).toBe(true);
    play(d, 2, 1, 1);
    d.setChorus(false);
    expect(d.chorus).toBe(false);
    play(d, 2, 2, d.stepsPerBar - 1);
    expect(crashOnOne(d, 3)).toBe(true);
    expect(d.chorus).toBe(false);
  });
});

describe('BeatLossDetector', () => {
  it('calls the beat lost after three bars of scattered strums while the player plays on', () => {
    const b = new BeatLossDetector(false);
    expect(b.bar('spread', false, true, 8)).toBe(false);
    expect(b.bar('few', false, true, 8)).toBe(false);
    expect(b.bar('slip', false, true, 8)).toBe(true);
  });

  it('starts over after a good bar, a quiet one, or a bar with little in it', () => {
    const b = new BeatLossDetector(false);
    b.bar('spread', false, true, 8);
    b.bar('spread', false, true, 8);
    expect(b.bar('ok', false, true, 8)).toBe(false);
    b.bar('spread', false, true, 8);
    b.bar('spread', false, true, 8);
    expect(b.bar('spread', false, false, 8)).toBe(false);
    b.bar('spread', false, true, 8);
    b.bar('spread', false, true, 8);
    expect(b.bar('few', false, true, 2)).toBe(false);
  });

  it('for a tune, counts only from a follower at its limit', () => {
    const b = new BeatLossDetector(true);
    for (let i = 0; i < 5; i++) expect(b.bar('spread', false, true, 8)).toBe(false);
    expect(b.bar('ok', true, true, 8)).toBe(false);
    expect(b.bar('spread', false, true, 8)).toBe(false);
    expect(b.bar('few', false, true, 8)).toBe(true);
  });

  /** Bars until the beat is called lost (-1: never), for a player whose k-th 8th lands at eighth(k). */
  const barsUntilLost = (eighth: (k: number) => number, bars: number): number => {
    const f = new TempoFollower(0.5);
    const b = new BeatLossDetector(false);
    let period = 0.5;
    let barStart = 0;
    for (let bar = 0; bar < bars; bar++) {
      const end = barStart + 4 * period;
      let n = 0;
      for (let k = 0, o = eighth(0); o < end; o = eighth(++k)) {
        if (o < barStart) continue;
        f.add(o, barStart, period, 1);
        n++;
      }
      const c = f.barEnd(period, 4);
      if (c) period = c.period;
      if (b.bar(f.status, f.pinned, true, n)) return bar;
      barStart = end + (c?.nudge ?? 0);
    }
    return -1;
  };
  // A little human timing: up to 10 ms either way.
  const jit = (k: number) => (((Math.sin(k * 12.9898) * 43758.5453) % 1) * 0.01);

  const within = (n: number, lo: number, hi: number) => {
    expect(n).toBeGreaterThan(lo);
    expect(n).toBeLessThan(hi);
  };

  it('stays with a player on the beat, a little off it, or drifting within reach', () => {
    for (const eighth of [0.25, 0.255, 0.245]) expect(barsUntilLost((k) => k * eighth + jit(k), 64)).toBe(-1);
    // 4% faster over 32 bars, then steady.
    const c = 1.953e-5;
    expect(barsUntilLost((k) => (k <= 256 ? 0.25 * k - c * k * k : 64 - c * 65536 + 0.24 * (k - 256)) + jit(k), 64)).toBe(-1);
  });

  it('lets go of a player who has left the tempo', () => {
    // A new song, 12% slower.
    within(barsUntilLost((k) => k * 0.28 + jit(k), 16), 1, 5);
    // 3 or 4% off at once: more than the follower can catch, so the drums would slip an 8th every few bars.
    for (const eighth of [0.2575, 0.2425, 0.24]) within(barsUntilLost((k) => k * eighth + jit(k), 24), 1, 16);
    // Speeding up bit by bit, 12% in 32 bars: followed to the follower's limit, then let go.
    within(barsUntilLost((k) => k * 0.25 - 5.86e-5 * k * k + jit(k), 64), 16, 40);
  });
});

describe('Favourites in settings', () => {
  it('keeps the ones that make sense, in order, six at most', () => {
    const stored = {
      favourites: [
        { style: 'folk', instrument: 'cajon', bpm: 96.4, energy: 2 },
        { style: 'nope', instrument: 'kit', bpm: 100 },
        { style: 'rock', instrument: 'kit', bpm: 400 },
        { style: 'pop', instrument: 'bongos', bpm: 120, energy: 'loud' },
        ...Array.from({ length: 8 }, () => ({ style: 'pop', instrument: 'kit', bpm: 100 })),
      ],
      machineBpm: 87,
    };
    const g = globalThis as { localStorage?: unknown };
    const before = g.localStorage;
    g.localStorage = { getItem: () => JSON.stringify(stored), setItem: () => {} };
    try {
      const s = loadSettings();
      expect(s.favourites.length).toBe(6);
      expect(s.favourites[0]).toEqual({ style: 'folk', instrument: 'cajon', bpm: 96, energy: 2 });
      expect(s.favourites[1]).toEqual({ style: 'pop', instrument: 'bongos', bpm: 120, energy: 'auto' });
      expect(s.machineBpm).toBe(87);
    } finally {
      g.localStorage = before;
    }
  });
});
