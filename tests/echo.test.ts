import { describe, expect, it } from 'vitest';
import { Analyzer, type AnalyzerEvent } from '../src/dsp/analyzer';
import { EchoCanceller, RecFeed } from '../src/dsp/echo';
import { ComplexFFT, splitPair } from '../src/dsp/fft';
import { PATTERNS, renderStrums } from '../scripts/lib/guitar.mjs';

const SR = 48000;
const BPM = 112;
/** The phone's speaker-to-microphone delay in these tests. */
const DELAY = 0.137;
/** Context frame of the first sample (the clock never starts at 0 in the app). */
const BASE = 96000;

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

/**
 * A drum track like the app's: kick on 1 and 3, snare on 2 and 4, hi-hat on
 * the eighths, from `from` to `to` seconds; and three count-in ticks before it.
 */
function drums(len: number, from: number, to: number, seed = 5): Float32Array {
  const out = new Float32Array(len);
  const r = rng(seed);
  const add = (t0: number, dur: number, f: (t: number) => number) => {
    const a = Math.round(t0 * SR);
    for (let i = 0; i < dur * SR && a + i < len; i++) out[a + i] += f(i / SR);
  };
  for (let k = 0; k < 3; k++) add(from - 3 + k, 0.08, (t) => 0.4 * Math.sin(2 * Math.PI * 1320 * t) * Math.exp(-t / 0.02));
  const eighth = 30 / BPM;
  for (let s = 0, t = from; t < to; s++, t += eighth) {
    const v = 0.85 + 0.3 * r();
    let hp = 0;
    add(t, 0.1, (x) => {
      const n = r() * 2 - 1;
      const y = n - hp;
      hp = n;
      return 0.25 * v * y * Math.exp(-x / 0.025);
    });
    if (s % 4 === 0) {
      add(t, 0.35, (x) => 0.8 * v * Math.sin(2 * Math.PI * (50 * x + (90 * 0.06 * (1 - Math.exp(-x / 0.06))))) * Math.exp(-x / 0.12));
    }
    if (s % 4 === 2) {
      add(t, 0.3, (x) => v * (0.45 * (r() * 2 - 1) * Math.exp(-x / 0.09) + 0.4 * Math.sin(2 * Math.PI * 190 * x) * Math.exp(-x / 0.06)));
    }
  }
  return out;
}

/** What a phone's microphone gets back from its own speaker: late, thin, a little overdriven, with reflections. */
function phoneEcho(spk: Float32Array, gain: number): Float32Array {
  const taps: [number, number][] = [
    [0, 1],
    [0.0013, 0.45],
    [0.0041, -0.25],
    [0.011, 0.15],
    [0.023, 0.08],
  ];
  const out = new Float32Array(spk.length);
  const a = 1 / (1 + (2 * Math.PI * 250) / SR);
  let x1 = 0;
  let y1 = 0;
  for (let i = 0; i < spk.length; i++) {
    let v = 0;
    for (const [d, g] of taps) {
      const j = i - Math.round((DELAY + d) * SR);
      if (j >= 0) v += g * spk[j];
    }
    const y = a * (y1 + v - x1);
    x1 = v;
    y1 = y;
    out[i] = (gain * Math.tanh(1.5 * y)) / 1.5;
  }
  return out;
}

const rms = (x: Float32Array, t0: number, t1: number) => {
  let s = 0;
  const a = Math.round(t0 * SR);
  const b = Math.min(x.length, Math.round(t1 * SR));
  for (let i = a; i < b; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, b - a));
};

/** Runs the microphone (and speaker feed) through the listener, as the analysis worker does. */
function listen(mic: Float32Array, spk: Float32Array | null) {
  const a = new Analyzer(SR);
  a.setMode('play');
  const ec = spk ? new EchoCanceller(SR, a.fx.frameSize) : null;
  if (ec) {
    a.fx.echoFloor = (s) => ec.floorAt(s);
    ec.hint(0.1);
  }
  const events: AnalyzerEvent[] = [];
  const clean = new Float32Array(mic.length);
  let foundAt = NaN;
  for (let i = 0; i < mic.length; i += 512) {
    const m = mic.subarray(i, i + 512);
    if (!ec || !spk) {
      events.push(...a.process(m, BASE + i));
      continue;
    }
    const out = ec.process(m, spk.subarray(i, i + 512), BASE + i);
    if (ec.found && Number.isNaN(foundAt)) foundAt = (i + 512) / SR;
    if (!out.length) continue;
    const at = ec.outFrame - BASE;
    clean.set(out.subarray(0, Math.max(0, Math.min(out.length, clean.length - at))), at);
    events.push(...a.process(out, ec.outFrame));
  }
  const t = (x: number) => x - BASE / SR;
  const presence = events.flatMap((e) => (e.type === 'presence' ? [{ time: t(e.time), rms: e.rms, tonal: e.tonal }] : []));
  const onsets = events.flatMap((e) => (e.type === 'onset' ? [t(e.onset.time)] : []));
  const median = (xs: number[]) => xs.slice().sort((p, q) => p - q)[Math.floor(xs.length / 2)] ?? 0;
  return {
    clean,
    ec,
    foundAt,
    onsets: (t0: number, t1: number) => onsets.filter((x) => x >= t0 && x < t1).length,
    level: (t0: number, t1: number) => median(presence.filter((p) => p.time >= t0 && p.time < t1).map((p) => p.rms)),
    tonal: (t0: number, t1: number) => median(presence.filter((p) => p.time >= t0 && p.time < t1).map((p) => p.tonal)),
  };
}

// Count-in ticks 0.5-2.5 s, drums from 3 s to 21 s; the guitar plays 3-15 s, then stops.
const LEN = 21 * SR;
const spk = drums(LEN, 3, 21);
const guitar = (() => {
  const g = renderStrums({ bpm: BPM, bars: 5, pattern: PATTERNS.folk, sampleRate: SR, startDelay: 3.02, level: 0.3, seed: 4 }).audio;
  const out = new Float32Array(LEN);
  const end = Math.round(15 * SR);
  for (let i = 0; i < Math.min(g.length, LEN); i++) out[i] = g[i] * (i < end ? 1 : Math.max(0, 1 - (i - end) / (0.05 * SR)));
  return out;
})();
const echo = phoneEcho(spk, 1.6);
const mic = new Float32Array(LEN);
for (let i = 0; i < LEN; i++) mic[i] = guitar[i] + echo[i];

describe('complex FFT', () => {
  it('transforms two real signals at once, and back', () => {
    const n = 64;
    const r = rng(1);
    const x = Float64Array.from({ length: n }, () => r() - 0.5);
    const y = Float64Array.from({ length: n }, () => r() - 0.5);
    const re = Float64Array.from(x);
    const im = Float64Array.from(y);
    const fft = new ComplexFFT(n);
    fft.forward(re, im);
    const b = n / 2 + 1;
    const [xr, xi, yr, yi] = [0, 1, 2, 3].map(() => new Float64Array(b));
    splitPair(re, im, xr, xi, yr, yi);
    for (const k of [0, 1, 7, 31, 32]) {
      let ar = 0;
      let ai = 0;
      let br = 0;
      let bi = 0;
      for (let t = 0; t < n; t++) {
        const w = (-2 * Math.PI * k * t) / n;
        ar += x[t] * Math.cos(w);
        ai += x[t] * Math.sin(w);
        br += y[t] * Math.cos(w);
        bi += y[t] * Math.sin(w);
      }
      expect(xr[k]).toBeCloseTo(ar, 9);
      expect(xi[k]).toBeCloseTo(ai, 9);
      expect(yr[k]).toBeCloseTo(br, 9);
      expect(yi[k]).toBeCloseTo(bi, 9);
    }
    fft.inverse(re, im);
    for (let t = 0; t < n; t++) {
      expect(re[t]).toBeCloseTo(x[t], 12);
      expect(im[t]).toBeCloseTo(y[t], 12);
    }
  });
});

describe('the drums coming back from a phone speaker', () => {
  const raw = listen(mic, null);
  const fixed = listen(mic, spk);

  it('are loud enough to fool the listener without the speaker feed (the bug)', () => {
    expect(rms(echo, 16, 21)).toBeGreaterThan(1.5 * rms(guitar, 4, 14));
    // Quiet is under 0.35 of the player's level: the echo alone reads as playing.
    expect(raw.level(16.5, 21)).toBeGreaterThan(0.5 * raw.level(5, 14));
    expect(raw.onsets(16.5, 21)).toBeGreaterThan(15);
  });

  it('measures the speaker-to-microphone delay from the count-in', () => {
    expect(fixed.ec!.found).toBe(true);
    expect(fixed.foundAt).toBeLessThan(4);
    expect(Math.abs(fixed.ec!.delay - DELAY * SR)).toBeLessThanOrEqual(3);
  });

  it('hears the player go quiet while the drums play on', () => {
    // The drums come back 16 dB louder than the guitar here (as when they sound
    // right a metre away), so the guitar is buried under every hit. Quiet
    // needs both level and tone under a third and a quarter of the player's.
    const alone = listen(guitar, null);
    const playing = fixed.level(5, 14);
    expect(playing).toBeGreaterThan(0.42 * alone.level(5, 14));
    expect(fixed.tonal(5, 14)).toBeGreaterThan(0.8 * alone.tonal(5, 14));
    expect(fixed.level(16, 21)).toBeLessThan(0.05 * playing);
    expect(fixed.tonal(16, 21)).toBeLessThan(0.05 * fixed.tonal(5, 14));
  });

  it('hears the strums, but not the drums, as onsets', () => {
    const alone = listen(guitar, null).onsets(5, 14.9);
    expect(fixed.onsets(5, 14.9)).toBeGreaterThan(0.6 * alone);
    expect(fixed.onsets(16, 21)).toBeLessThanOrEqual(2);
  });

  it('leaves little of the drums in the recording of the player', () => {
    const left = rms(fixed.clean, 16, 21) / rms(echo, 16, 21);
    expect(left).toBeLessThan(0.1);
    // While playing, the cleaned microphone is mostly the guitar.
    let err = 0;
    let sig = 0;
    for (let i = 5 * SR; i < 14 * SR; i++) {
      err += (fixed.clean[i] - guitar[i]) ** 2;
      sig += guitar[i] ** 2;
    }
    expect(10 * Math.log10(sig / err)).toBeGreaterThan(4);
  });
});

describe('with headphones (nothing comes back)', () => {
  const r = listen(guitar, spk);

  it('finds no delay and changes nothing', () => {
    expect(r.ec!.found).toBe(false);
    let err = 0;
    let sig = 0;
    for (let i = 1 * SR; i < 20 * SR; i++) {
      err += (r.clean[i] - guitar[i]) ** 2;
      sig += guitar[i] ** 2;
    }
    expect(10 * Math.log10(sig / err)).toBeGreaterThan(30);
  });

  it('hears the player as without the speaker feed', () => {
    const alone = listen(guitar, null);
    expect(r.onsets(3, 15)).toBeGreaterThanOrEqual(alone.onsets(3, 15) - 1);
    expect(r.level(5, 14)).toBeGreaterThan(0.95 * alone.level(5, 14));
  });
});

describe('the recorder feed', () => {
  it('waits for the cleaned microphone under each drum block', () => {
    const sent: { frame: number; n: number; data: Float32Array }[] = [];
    const feed = new RecFeed((frame, n, data) => sent.push({ frame, n, data }));
    const fill = (n: number, v: number) => new Float32Array(n).fill(v);
    feed.drums(1000, 4, fill(4, 0.5), fill(4, -0.5));
    expect(sent.length).toBe(0);
    feed.clean(998, Float32Array.from([9, 9, 1, 2, 3]));
    expect(sent.length).toBe(0);
    feed.clean(1003, Float32Array.from([4, 5]));
    expect(sent.length).toBe(1);
    expect(Array.from(sent[0].data)).toEqual([1, 2, 3, 4, 0.5, 0.5, 0.5, 0.5, -0.5, -0.5, -0.5, -0.5]);
    feed.drums(1004, 4, fill(4, 1), fill(4, 1));
    feed.finish();
    expect(sent.length).toBe(2);
    expect(sent[1].frame).toBe(1004);
    expect(Array.from(sent[1].data.subarray(0, 4))).toEqual([5, 0, 0, 0]);
  });
});
