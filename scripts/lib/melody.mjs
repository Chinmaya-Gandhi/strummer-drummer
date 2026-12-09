// Synthetic melodic input for tests and the end-to-end check: hummed, sung,
// whistled, flute and piano melodies with human timing, vibrato and
// articulation. Harder to follow than strummed guitar on purpose: soft
// attacks, notes joined without a gap (only the pitch moves), held notes and
// rests.

import { mulberry32 } from './wav.mjs';

const hz = (midi) => 440 * 2 ** ((midi - 69) / 12);

/**
 * Tunes as [start beat, length in beats, MIDI note], looped to fill the bars.
 * Each starts on "1" of its first bar.
 */
export const TUNES = {
  // Quarter notes, each line closing on a half note ("Twinkle, twinkle" shape).
  steady: {
    beatsPerBar: 4,
    notes: [
      [0, 1, 60], [1, 1, 60], [2, 1, 67], [3, 1, 67], [4, 1, 69], [5, 1, 69], [6, 2, 67],
      [8, 1, 65], [9, 1, 65], [10, 1, 64], [11, 1, 64], [12, 1, 62], [13, 1, 62], [14, 2, 60],
    ],
  },
  // A pop line: 8ths, a push across beat 3, a held note.
  pop: {
    beatsPerBar: 4,
    notes: [
      [0, 0.5, 64], [0.5, 0.5, 64], [1, 1, 67], [2, 0.5, 69], [2.5, 1, 67], [3.5, 0.5, 64],
      [4, 0.5, 62], [4.5, 0.5, 64], [5, 1, 65], [6, 1.5, 64], [7.5, 0.5, 62],
    ],
  },
  // 3/4: a note on every beat, a held note closing each line.
  waltz: {
    beatsPerBar: 3,
    notes: [
      [0, 1, 67], [1, 1, 64], [2, 1, 64], [3, 1, 65], [4, 1, 62], [5, 1, 62],
      [6, 1, 60], [7, 1, 62], [8, 1, 64], [9, 3, 60],
    ],
  },
  // Swung 8ths: long-short pairs.
  swing: {
    beatsPerBar: 4,
    notes: [
      [0, 2 / 3, 60], [2 / 3, 1 / 3, 63], [1, 2 / 3, 65], [5 / 3, 1 / 3, 66], [2, 2 / 3, 67], [8 / 3, 1 / 3, 65], [3, 1, 63],
      [4, 2 / 3, 60], [14 / 3, 1 / 3, 63], [5, 2 / 3, 65], [17 / 3, 1 / 3, 63], [6, 2, 60],
    ],
  },
  // A slow, smooth line: quarters and half notes.
  ballad: {
    beatsPerBar: 4,
    notes: [
      [0, 1, 64], [1, 1, 67], [2, 2, 69], [4, 1, 67], [5, 1, 64], [6, 2, 62],
      [8, 1, 60], [9, 1, 62], [10, 2, 64], [12, 1, 62], [13, 1, 60], [14, 2, 59],
    ],
  },
};

/**
 * How each sound starts its notes.
 *  - closure: seconds of near-silence before an articulated note
 *  - dip: level during that closure (0..1)
 *  - attack: rise time after it (seconds)
 *  - articulate: chance that a new pitch is articulated (repeated pitches always are)
 */
const VOICES = {
  // Humming a tune, pulsing some notes ("hm-hm"), gliding into others.
  hum: { kind: 'voice', octave: -12, closure: 0.05, dip: 0.15, attack: 0.045, articulate: 0.5, vibrato: 18, glide: 0.07, formants: 'hum' },
  // Humming smoothly: only repeated notes are re-attacked.
  humLegato: { kind: 'voice', octave: -12, closure: 0.05, dip: 0.2, attack: 0.05, articulate: 0, vibrato: 18, glide: 0.07, formants: 'hum' },
  // Singing "la, da, na" syllables.
  sing: { kind: 'voice', octave: 0, closure: 0.055, dip: 0.04, attack: 0.03, articulate: 1, vibrato: 30, glide: 0.06, formants: 'vowels', consonants: true, scoop: true },
  whistle: { kind: 'whistle', octave: 24, closure: 0.04, dip: 0.1, attack: 0.03, articulate: 0.3, vibrato: 10, glide: 0.04 },
  // Flute, every note tongued.
  flute: { kind: 'flute', octave: 12, closure: 0.03, dip: 0.06, attack: 0.025, articulate: 1, vibrato: 14, glide: 0.015 },
  // Flute, slurred in pairs (half the new pitches have no attack at all).
  fluteSlur: { kind: 'flute', octave: 12, closure: 0.03, dip: 0.06, attack: 0.025, articulate: 0.5, vibrato: 14, glide: 0.015 },
  piano: { kind: 'piano', octave: 12 },
};

export const VOICE_NAMES = Object.keys(VOICES);

const FORMANTS = {
  // Nasal murmur of "mmm": one low resonance, little above it.
  hum: [[[250, 1, 110], [1050, 0.05, 200], [2300, 0.025, 300]]],
  // a, o, i, e, u
  vowels: [
    [[700, 1, 130], [1220, 0.5, 150], [2600, 0.22, 220]],
    [[500, 1, 110], [900, 0.45, 130], [2450, 0.1, 220]],
    [[300, 1, 90], [2300, 0.3, 220], [3000, 0.2, 260]],
    [[450, 1, 100], [1900, 0.4, 200], [2600, 0.2, 240]],
    [[330, 1, 90], [870, 0.35, 120], [2250, 0.08, 220]],
  ],
};

function formantGain(set, f) {
  let g = 0.004;
  for (const [F, A, B] of set) {
    const x = (f - F) / (B / 2);
    g += A / (1 + x * x);
  }
  return g;
}

/**
 * Renders a melody.
 * @returns {{ audio: Float32Array, sampleRate: number, beats: number[], downbeats: number[], onsets: number[] }}
 */
export function renderMelody({
  voice = 'hum',
  tune = 'steady',
  bpm,
  bars,
  sampleRate = 48000,
  startDelay = 0.6,
  jitterMs = 15,
  level = 0.3,
  noise = 0.0006,
  seed = 1,
  transpose = 0,
}) {
  const v = VOICES[voice];
  if (!v) throw new Error(`Unknown voice ${voice}`);
  const T = TUNES[tune];
  const rand = mulberry32(seed);
  const gauss = () => {
    let u = 0;
    let w = 0;
    while (u === 0) u = rand();
    while (w === 0) w = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * w);
  };
  const sr = sampleRate;
  const period = 60 / bpm;
  const bpb = T.beatsPerBar;
  const loopBeats = Math.ceil(Math.max(...T.notes.map(([s, d]) => s + d)) / bpb - 1e-9) * bpb;
  const totalBeats = bars * bpb;
  const beats = [];
  const downbeats = [];
  for (let b = 0; b < totalBeats; b++) {
    beats.push(startDelay + b * period);
    if (b % bpb === 0) downbeats.push(startDelay + b * period);
  }
  // Note events with human timing.
  const notes = [];
  for (let base = 0; base < totalBeats; base += loopBeats) {
    for (const [s, d, m] of T.notes) {
      if (base + s >= totalBeats) continue;
      const start = startDelay + (base + s) * period + (gauss() * jitterMs) / 1000;
      notes.push({ start, len: d * period, midi: m + v.octave + transpose, beat: base + s });
    }
  }
  notes.sort((a, b) => a.start - b.start);
  const end = startDelay + totalBeats * period + 1.5;
  const audio = new Float32Array(Math.ceil(end * sr));

  if (v.kind === 'piano') renderPiano(audio, sr, notes, period, bpb, totalBeats, startDelay, transpose, rand);
  else renderSustained(audio, sr, notes, v, rand, gauss);

  let pk = 0;
  for (let i = 0; i < audio.length; i++) pk = Math.max(pk, Math.abs(audio[i]));
  const g = pk > 0 ? level / pk : 1;
  for (let i = 0; i < audio.length; i++) audio[i] = audio[i] * g + gauss() * noise;
  return { audio, sampleRate: sr, beats, downbeats, onsets: notes.map((n) => n.start) };
}

/** Voice, whistle and flute: one continuous sound whose pitch and level follow the notes. */
function renderSustained(out, sr, notes, v, rand, gauss) {
  const n = out.length;
  // Per-sample pitch (as MIDI) and level.
  const pitch = new Float32Array(n);
  const amp = new Float32Array(n);
  const vowelAt = new Uint8Array(n);
  const noiseAmp = new Float32Array(n);
  const vowels = v.formants === 'vowels' ? FORMANTS.vowels.length : 1;
  const smooth = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
  let prev = null;
  let vowel = 0;
  for (let k = 0; k < notes.length; k++) {
    const nt = notes[k];
    const next = notes[k + 1];
    const s = Math.round(nt.start * sr);
    // Joined to the next note unless the tune has a real gap there.
    const restAfter = !next || next.start - (nt.start + nt.len) > 0.06;
    const stop = Math.min(n, Math.round((restAfter ? nt.start + nt.len : next.start) * sr));
    const repeated = prev && prev.midi === nt.midi;
    const restBefore = !prev || nt.start - (prev.start + prev.len) > 0.06;
    const articulated = restBefore || repeated || rand() < v.articulate;
    nt.articulated = articulated;
    if (v.formants === 'vowels') vowel = (vowel + 1 + Math.floor(rand() * (vowels - 1))) % vowels;
    const closure = Math.round(v.closure * (0.8 + 0.4 * rand()) * sr);
    const attack = Math.round(v.attack * (0.8 + 0.4 * rand()) * sr);
    const glide = Math.round((v.glide ?? 0.05) * sr);
    const vibDepth = (v.vibrato / 100) * (0.7 + 0.6 * rand());
    const vibRate = 5.2 + 0.8 * rand();
    const vibPhase = rand() * 2 * Math.PI;
    const floor = restBefore ? 0 : v.dip;
    // The previous note sinks into a closure before an articulated note.
    if (articulated && !restBefore) {
      for (let i = Math.max(0, s - closure); i < s; i++) {
        const x = (i - (s - closure)) / Math.max(1, closure / 2);
        amp[i] = Math.min(amp[i], v.dip + (1 - v.dip) * (1 - smooth(x)));
      }
    }
    const last = Math.min(n, restAfter ? stop + Math.round(0.08 * sr) : stop);
    for (let i = s; i < last; i++) {
      const t = (i - s) / sr;
      // Pitch: a glide from the previous note when joined, a scoop up into a sung note.
      let p = nt.midi;
      if (!articulated && prev) p = prev.midi + (nt.midi - prev.midi) * smooth((i - (s - glide / 3)) / glide);
      if (v.scoop && articulated && t < 0.08) p -= 0.4 * (1 - t / 0.08);
      p += vibDepth * smooth((t - 0.25) / 0.2) * Math.sin(2 * Math.PI * vibRate * t + vibPhase);
      let a = articulated && i < s + attack ? floor + (1 - floor) * smooth((i - s) / attack) : 1;
      // Release into a rest.
      if (i >= stop) a *= Math.max(0, 1 - (i - stop) / (0.08 * sr)) ** 2;
      // A slow swell and fall within long notes.
      a *= 0.92 + 0.08 * Math.sin(Math.PI * Math.min(1, t / Math.max(0.2, nt.len)));
      pitch[i] = p;
      amp[i] = a;
      vowelAt[i] = vowel;
    }
    if (v.consonants && articulated && !restBefore) {
      // "d"/"t": a short burst at the onset; "l"/"n": nothing extra.
      if (rand() < 0.45) {
        const len = Math.round((0.006 + 0.01 * rand()) * sr);
        for (let i = 0; i < len && s + i < n; i++) noiseAmp[s + i] = Math.max(noiseAmp[s + i], 0.12 * Math.exp(-i / (0.004 * sr)));
      }
    }
    prev = nt;
  }

  // Synthesis.
  let phase = 0;
  const maxF = v.kind === 'voice' ? 4000 : 9000;
  const amps = new Float32Array(48);
  let lp = 0;
  let hpPrev = 0;
  for (let i = 0; i < n; i++) {
    const a = amp[i];
    const breath = gauss();
    if (a <= 0 && noiseAmp[i] <= 0) {
      continue;
    }
    const f0 = hz(pitch[i] || 60);
    phase += (2 * Math.PI * f0) / sr;
    if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
    if (i % 32 === 0) {
      const H = Math.min(amps.length - 1, Math.floor(maxF / f0));
      for (let h = 1; h < amps.length; h++) {
        if (h > H) {
          amps[h] = 0;
          continue;
        }
        const f = h * f0;
        if (v.kind === 'voice') {
          const set = v.formants === 'hum' ? FORMANTS.hum[0] : FORMANTS.vowels[vowelAt[i]];
          amps[h] = (1 / h) * formantGain(set, f);
        } else if (v.kind === 'flute') {
          amps[h] = [0, 1, 0.35, 0.16, 0.08, 0.04, 0.02][h] ?? 0;
        } else {
          amps[h] = h === 1 ? 1 : h === 2 ? 0.04 : 0;
        }
      }
    }
    // sin(h*phase) by recurrence.
    const c2 = 2 * Math.cos(phase);
    let s1 = 0;
    let s0 = Math.sin(phase);
    let sum = 0;
    for (let h = 1; h < amps.length && (amps[h] > 0 || h < 2); h++) {
      sum += amps[h] * s0;
      const s2 = c2 * s0 - s1;
      s1 = s0;
      s0 = s2;
    }
    // Breath: low-passed noise for voices, an airy hiss for flute.
    lp += 0.25 * (breath - lp);
    const hp = breath - hpPrev;
    hpPrev = breath;
    const air = v.kind === 'flute' ? 0.05 * hp * (0.4 + a) : v.kind === 'voice' ? 0.012 * lp : 0.004 * hp;
    // A flute's "chiff" at each tongued attack.
    out[i] += a * sum + a * air + noiseAmp[i] * hp;
  }
  if (v.kind === 'flute') {
    for (const nt of notes) {
      if (!nt.articulated) continue;
      const s = Math.round(nt.start * sr);
      for (let i = 0; i < 0.012 * sr && s + i < n; i++) out[s + i] += 0.06 * gauss() * Math.exp(-i / (0.004 * sr));
    }
  }
}

/** Piano: the tune in the right hand over an "oom-pah" left hand. */
function renderPiano(out, sr, notes, period, bpb, totalBeats, startDelay, transpose, rand) {
  const events = notes.map((nt) => ({ t: nt.start, len: nt.len, midi: nt.midi, vel: 0.75 + 0.2 * rand() }));
  for (let b = 0; b < totalBeats; b++) {
    const t = startDelay + b * period + (rand() - 0.5) * 0.012;
    const inBar = b % bpb;
    const bar = Math.floor(b / bpb);
    const root = [48, 43, 45, 41][bar % 4] + transpose;
    if (inBar === 0 || (bpb === 4 && inBar === 2)) events.push({ t, len: period * 0.95, midi: root, vel: 0.85 });
    else for (const iv of [16, 19, 24]) events.push({ t: t + 0.004 * rand(), len: period * 0.6, midi: root + iv, vel: 0.5 });
  }
  const n = out.length;
  for (const e of events) {
    const f0 = hz(e.midi);
    const s0 = Math.round(e.t * sr);
    const off = Math.round((e.t + e.len) * sr);
    const T60 = Math.min(10, Math.max(1.2, 7 * Math.sqrt(110 / f0)));
    const len = Math.min(n - s0, off - s0 + Math.round(0.15 * sr));
    for (let h = 1; h <= 18; h++) {
      const f = h * f0 * Math.sqrt(1 + 0.0004 * h * h);
      if (f > 7000) break;
      const amp = (e.vel / h ** 1.1) * Math.exp(-h * (1.15 - e.vel) * 0.35);
      const decay = Math.pow(10, -3 / ((T60 / (1 + 0.18 * h)) * sr));
      const w = (2 * Math.PI * f) / sr;
      // Rotating phasor with decay.
      let re = 0;
      let im = amp;
      const cr = Math.cos(w) * decay;
      const ci = Math.sin(w) * decay;
      for (let i = 0; i < len; i++) {
        const k = s0 + i;
        if (k < 0) continue;
        const attack = i < 0.002 * sr ? i / (0.002 * sr) : 1;
        const damp = k > off ? Math.exp(-(k - off) / (0.03 * sr)) : 1;
        out[k] += im * attack * damp;
        const r2 = re * cr - im * ci;
        im = re * ci + im * cr;
        re = r2;
      }
    }
    // Hammer thump.
    let lp = 0;
    for (let i = 0; i < 0.006 * sr && s0 + i < n; i++) {
      lp += 0.3 * (rand() * 2 - 1 - lp);
      out[s0 + i] += 0.25 * e.vel * lp * Math.exp(-i / (0.0015 * sr));
    }
  }
}
