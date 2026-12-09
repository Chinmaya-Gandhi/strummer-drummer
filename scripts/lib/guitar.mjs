// Synthetic strummed guitar (Karplus–Strong plucked strings) for tests and
// for the end-to-end check, where it is fed to the browser as a fake microphone.

import { mulberry32 } from './wav.mjs';

export const CHORDS = {
  C: [130.81, 164.81, 196.0, 261.63, 329.63],
  G: [98.0, 123.47, 146.83, 196.0, 246.94, 392.0],
  Am: [110.0, 164.81, 220.0, 261.63, 329.63],
  F: [87.31, 130.81, 174.61, 220.0, 261.63, 349.23],
  Em: [82.41, 123.47, 164.81, 196.0, 246.94, 329.63],
  D: [146.83, 220.0, 293.66, 369.99],
};

/** Strum patterns: positions in beats within one bar. D = down, U = up, B = bass note. */
export const PATTERNS = {
  // Classic folk: D . D U . U D U
  folk: [
    { pos: 0, dir: 'D', vel: 1 },
    { pos: 1, dir: 'D', vel: 0.8 },
    { pos: 1.5, dir: 'U', vel: 0.55 },
    { pos: 2.5, dir: 'U', vel: 0.55 },
    { pos: 3, dir: 'D', vel: 0.8 },
    { pos: 3.5, dir: 'U', vel: 0.55 },
  ],
  eighths: [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5].map((pos) => ({ pos, dir: pos % 1 ? 'U' : 'D', vel: pos % 1 ? 0.55 : pos === 0 ? 1 : 0.8 })),
  quarters: [0, 1, 2, 3].map((pos) => ({ pos, dir: 'D', vel: pos === 0 ? 1 : 0.8 })),
  sixteenths: Array.from({ length: 16 }, (_, i) => ({
    pos: i / 4,
    dir: i % 2 ? 'U' : 'D',
    vel: i % 4 === 0 ? 0.95 : i % 2 ? 0.45 : 0.65,
    mute: i % 8 === 4,
  })),
  // Swung 8ths: offbeat at 2/3 of the beat
  swing: [0, 1, 2, 3].flatMap((b) => [
    { pos: b, dir: 'D', vel: b === 0 ? 1 : 0.8 },
    { pos: b + 2 / 3, dir: 'U', vel: 0.55 },
  ]),
  // 12/8 (triplet) arpeggiated strums
  triplet: [0, 1, 2, 3].flatMap((b) => [
    { pos: b, dir: 'D', vel: b === 0 ? 1 : 0.8 },
    { pos: b + 1 / 3, dir: 'U', vel: 0.5 },
    { pos: b + 2 / 3, dir: 'U', vel: 0.55 },
  ]),
  // Waltz: bass note on 1, chords on 2 and 3 (3 beats per bar)
  waltz: [
    { pos: 0, dir: 'B', vel: 1 },
    { pos: 1, dir: 'U', vel: 0.65 },
    { pos: 2, dir: 'U', vel: 0.65 },
  ],
  // Reggae skank: muted chops on the "and"s, quiet bass note on 1
  reggae: [0, 1, 2, 3].map((b) => ({ pos: b + 0.5, dir: 'U', vel: 0.9, mute: true })).concat([{ pos: 0, dir: 'B', vel: 0.35 }]),
};

/**
 * Renders strummed guitar.
 * @returns {{ audio: Float32Array, sampleRate: number, beats: number[], downbeats: number[] }}
 */
export function renderStrums({
  bpm,
  bars,
  pattern,
  beatsPerBar = 4,
  sampleRate = 48000,
  startDelay = 0.6,
  jitterMs = 6,
  chords = ['C', 'G', 'Am', 'F'],
  noise = 0.0006,
  seed = 1,
  level = 0.35,
}) {
  const rand = mulberry32(seed);
  const gauss = () => {
    let u = 0;
    let v = 0;
    while (u === 0) u = rand();
    while (v === 0) v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const period = 60 / bpm;
  const total = startDelay + bars * beatsPerBar * period + 2;
  const out = new Float32Array(Math.ceil(total * sampleRate));
  const beats = [];
  const downbeats = [];
  for (let b = 0; b < bars * beatsPerBar; b++) {
    const t = startDelay + b * period;
    beats.push(t);
    if (b % beatsPerBar === 0) downbeats.push(t);
  }
  const events = [];
  for (let bar = 0; bar < bars; bar++) {
    const chord = CHORDS[chords[bar % chords.length]];
    for (const ev of pattern) {
      const t = startDelay + (bar * beatsPerBar + ev.pos) * period + (gauss() * jitterMs) / 1000;
      events.push({ ...ev, t, chord });
    }
  }
  events.sort((a, b) => a.t - b.t);

  for (let e = 0; e < events.length; e++) {
    const ev = events[e];
    const next = e + 1 < events.length ? events[e + 1].t : ev.t + 1.5;
    let strings;
    let spacing;
    if (ev.dir === 'D') {
      strings = ev.chord;
      spacing = 0.007;
    } else if (ev.dir === 'U') {
      strings = ev.chord.slice(-4).reverse();
      spacing = 0.005;
    } else {
      strings = [ev.chord[0]];
      spacing = 0;
    }
    const mute = !!ev.mute;
    strings.forEach((f, i) => {
      const start = ev.t + i * spacing;
      const dur = Math.max(0.03, next - start + 0.015);
      const ampBase = ev.vel * (ev.dir === 'U' ? 0.75 : 1) * (ev.dir === 'D' && i < 2 ? 1.2 : 1);
      pluck(out, sampleRate, start, f, dur, ampBase, ev.dir === 'U' ? 0.75 : 0.55, mute ? 0.07 : 2.2, rand);
    });
    if (mute) {
      // Percussive "chuck" of a muted strum
      const s0 = Math.round(ev.t * sampleRate);
      for (let i = 0; i < 0.03 * sampleRate && s0 + i < out.length; i++) {
        out[s0 + i] += (rand() * 2 - 1) * 0.25 * ev.vel * Math.exp(-i / (0.006 * sampleRate));
      }
    }
  }
  let pk = 0;
  for (let i = 0; i < out.length; i++) pk = Math.max(pk, Math.abs(out[i]));
  const g = pk > 0 ? level / pk : 1;
  for (let i = 0; i < out.length; i++) out[i] = out[i] * g + gauss() * noise;
  return { audio: out, sampleRate, beats, downbeats };
}

function pluck(out, sr, start, f, dur, amp, bright, t60, rand) {
  const L = Math.max(2, Math.round(sr / f));
  const buf = new Float32Array(L);
  let lp = 0;
  let mean = 0;
  for (let i = 0; i < L; i++) {
    lp += bright * (rand() * 2 - 1 - lp);
    buf[i] = lp;
    mean += lp;
  }
  mean /= L;
  for (let i = 0; i < L; i++) buf[i] -= mean;
  const rho = Math.pow(10, -3 / (t60 * f));
  const s0 = Math.round(start * sr);
  const n = Math.min(Math.round(dur * sr), out.length - s0);
  const rel = Math.round(0.012 * sr);
  let idx = 0;
  for (let i = 0; i < n; i++) {
    const env = i > n - rel ? (n - i) / rel : 1;
    if (s0 + i >= 0) out[s0 + i] += amp * buf[idx] * env;
    const nxt = idx + 1 === L ? 0 : idx + 1;
    buf[idx] = rho * 0.5 * (buf[idx] + buf[nxt]);
    idx = nxt;
  }
}
