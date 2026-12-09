import { describe, expect, it } from 'vitest';
import { Analyzer, type LockResult } from '../src/dsp/analyzer';
import type { Onset } from '../src/dsp/features';
import { PitchTracker, pitchClassDistance } from '../src/dsp/melodic';
// Plain-JS helpers shared with the end-to-end script.
import { renderMelody } from '../scripts/lib/melody.mjs';
import { PATTERNS, renderStrums } from '../scripts/lib/guitar.mjs';

const SR = 48000;
const SIZE = 2048;

/** A ring buffer holding `SIZE` samples of `f(t)`, as the feature extractor keeps it. */
function ring(f: (t: number) => number): Float32Array {
  const r = new Float32Array(SIZE);
  for (let i = 0; i < SIZE; i++) r[i] = f(i / SR);
  return r;
}

const midiHz = (m: number) => 440 * 2 ** ((m - 69) / 12);

/** A voice-like tone: harmonics falling off by `roll` each. */
const voice = (midi: number, roll = 0.7, level = 0.2) => (t: number) => {
  const f0 = midiHz(midi);
  let s = 0;
  for (let h = 1; h <= 12 && h * f0 < 0.45 * SR; h++) s += roll ** (h - 1) * Math.sin(2 * Math.PI * h * f0 * t + h);
  return level * s;
};

describe('pitch tracker', () => {
  const pt = new PitchTracker(SR, SIZE);

  for (const midi of [45, 52, 57, 64, 69, 76, 84]) {
    it(`finds the pitch of a sung note, MIDI ${midi}`, () => {
      const p = pt.analyze(ring(voice(midi)), 0, SIZE - 1, 0);
      expect(Math.abs(p.midi - midi), `got ${p.midi.toFixed(2)}`).toBeLessThan(0.35);
      expect(p.harm).toBeGreaterThan(0.7);
    });
  }

  it('finds a hum whose fundamental is weak', () => {
    // A hum through a small phone speaker or mic: little energy at f0 itself.
    const f = (t: number) => {
      const f0 = midiHz(50);
      let s = 0.05 * Math.sin(2 * Math.PI * f0 * t);
      for (let h = 2; h <= 8; h++) s += 0.6 ** (h - 2) * Math.sin(2 * Math.PI * h * f0 * t);
      return 0.2 * s;
    };
    const p = pt.analyze(ring(f), 0, SIZE - 1, 0);
    expect(pitchClassDistance(p.midi, 50)).toBeLessThan(0.35);
  });

  it('reads a chord as less of one pitch than a single note', () => {
    // A minor: A2 E3 A3 C4 E4. (Whether the input is a tune is decided over
    // many frames, against a real guitar, in the lock tests below.)
    const chord = [45, 52, 57, 60, 64].map((m) => voice(m, 0.6, 0.08));
    const c = pt.analyze(ring((t) => chord.reduce((s, f) => s + f(t), 0)), 0, SIZE - 1, 0);
    const one = pt.analyze(ring(voice(57)), 0, SIZE - 1, 0);
    expect(c.harm).toBeLessThan(one.harm - 0.2);
  });

  it('pitch classes are compared across octaves', () => {
    expect(pitchClassDistance(60, 72)).toBe(0);
    expect(pitchClassDistance(60, 71)).toBe(1);
    expect(pitchClassDistance(60.4, 66)).toBeCloseTo(5.6, 5);
  });
});

interface MelCase {
  voice: string;
  tune: string;
  bpm: number;
  meter?: 3 | 4;
  /** Half or double tempo is a fair reading. */
  octaveOk?: boolean;
}

// Each passes with both seeds; the misses that remain are listed in `known`.
const CASES: MelCase[] = [
  { voice: 'hum', tune: 'steady', bpm: 96 },
  { voice: 'humLegato', tune: 'steady', bpm: 88 },
  { voice: 'humLegato', tune: 'ballad', bpm: 72 },
  { voice: 'sing', tune: 'steady', bpm: 110 },
  { voice: 'sing', tune: 'pop', bpm: 120 },
  { voice: 'sing', tune: 'swing', bpm: 112 },
  { voice: 'whistle', tune: 'pop', bpm: 100 },
  { voice: 'flute', tune: 'pop', bpm: 116 },
  { voice: 'fluteSlur', tune: 'steady', bpm: 92 },
  { voice: 'piano', tune: 'steady', bpm: 100 },
  { voice: 'piano', tune: 'pop', bpm: 124 },
  { voice: 'piano', tune: 'ballad', bpm: 68 },
];

function listen(audio: Float32Array, sr: number) {
  const an = new Analyzer(sr);
  an.setMode('listen');
  let lock: LockResult | null = null;
  const onsets: Onset[] = [];
  for (let i = 0; i + 128 <= audio.length && !lock; i += 128) {
    for (const e of an.process(audio.subarray(i, i + 128), i)) {
      if (e.type === 'lock') lock = e.lock;
      if (e.type === 'onset') onsets.push(e.onset);
    }
  }
  return { lock, onsets };
}

describe('tempo lock on a tune', () => {
  for (const c of CASES) {
    for (const seed of [1, 2]) {
      it(`${c.voice} ${c.tune} ${c.bpm} (seed ${seed})`, () => {
        const r = renderMelody({ voice: c.voice, tune: c.tune, bpm: c.bpm, bars: 8, seed });
        const { lock } = listen(r.audio, r.sampleRate);
        expect(lock, 'no lock').not.toBeNull();
        const l = lock!;
        const ratio = l.bpm / c.bpm;
        const octave = Math.abs(ratio - 2) < 0.04 || Math.abs(ratio - 0.5) < 0.02;
        if (!(c.octaveOk && octave)) expect(Math.abs(ratio - 1), `bpm ${l.bpm.toFixed(1)}`).toBeLessThan(0.025);
        let phase = Infinity;
        for (const b of r.beats) phase = Math.min(phase, Math.abs(l.downbeatTime - b));
        expect(phase * 1000, 'beat phase error (ms)').toBeLessThan(60);
        expect(l.elapsed).toBeLessThanOrEqual(9.5);
        if (c.meter) expect(l.beatsPerBar).toBe(c.meter);
      });
    }
  }

  it('knows a voice from a guitar', () => {
    const hum = renderMelody({ voice: 'hum', tune: 'steady', bpm: 96, bars: 8 });
    expect(listen(hum.audio, hum.sampleRate).lock?.melodic).toBe(true);
    const flute = renderMelody({ voice: 'flute', tune: 'pop', bpm: 116, bars: 8 });
    expect(listen(flute.audio, flute.sampleRate).lock?.melodic).toBe(true);
    const g = renderStrums({ bpm: 100, bars: 6, pattern: PATTERNS.folk, seed: 1 });
    expect(listen(g.audio as Float32Array, g.sampleRate).lock?.melodic).toBe(false);
  });

  it('hears the notes of a hum', () => {
    // Humming barely changes the spectrum's shape: the notes are found by pitch and level.
    const r = renderMelody({ voice: 'hum', tune: 'pop', bpm: 104, bars: 4, seed: 3 });
    const { onsets } = listen(r.audio, r.sampleRate);
    const until = onsets.length ? onsets[onsets.length - 1].time : 0;
    const truth = r.onsets.filter((t: number) => t <= until);
    const hit = truth.filter((t: number) => onsets.some((o) => Math.abs(o.time - t) < 0.05)).length;
    expect(truth.length).toBeGreaterThan(5);
    expect(hit / truth.length).toBeGreaterThan(0.7);
    const good = onsets.filter((o) => truth.some((t: number) => Math.abs(o.time - t) < 0.05)).length;
    expect(good / onsets.length).toBeGreaterThan(0.85);
  });

  it('hears a waltz on the piano in 3', () => {
    const r = renderMelody({ voice: 'piano', tune: 'waltz', bpm: 138, bars: 8, seed: 1 });
    const { lock } = listen(r.audio, r.sampleRate);
    expect(lock?.beatsPerBar).toBe(3);
  });
});
