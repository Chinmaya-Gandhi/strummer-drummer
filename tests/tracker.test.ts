import { describe, expect, it } from 'vitest';
import { Analyzer, type LockResult } from '../src/dsp/analyzer';
import type { Onset } from '../src/dsp/features';
import { EnergyFollower, PresenceMonitor } from '../src/app/follow';
// Plain-JS helper shared with the end-to-end script.
import { PATTERNS, renderStrums } from '../scripts/lib/guitar.mjs';

interface Case {
  name: string;
  bpm: number;
  pattern: keyof typeof PATTERNS;
  beatsPerBar?: 3 | 4;
  /** Lock must happen within this many seconds of playing. */
  maxLock: number;
  meter?: 3 | 4;
  style?: string[];
  /** Accept half/double tempo for genuinely ambiguous patterns. */
  octaveOk?: boolean;
  /** Guitar alone cannot say whether these chops are on the beat or the "and". */
  halfBeatOk?: boolean;
}

const CASES: Case[] = [
  { name: 'folk strum 100', bpm: 100, pattern: 'folk', maxLock: 7, style: ['folk', 'pop'] },
  { name: 'folk strum 140', bpm: 140, pattern: 'folk', maxLock: 6 },
  { name: 'eighths 120', bpm: 120, pattern: 'eighths', maxLock: 6 },
  { name: 'eighths ballad 70', bpm: 70, pattern: 'eighths', maxLock: 8.5, style: ['ballad'] },
  { name: 'quarters 80', bpm: 80, pattern: 'quarters', maxLock: 8.5, octaveOk: true },
  { name: 'quarters country 160', bpm: 160, pattern: 'quarters', maxLock: 6, octaveOk: true },
  { name: 'funk sixteenths 95', bpm: 95, pattern: 'sixteenths', maxLock: 7 },
  { name: 'swing 110', bpm: 110, pattern: 'swing', maxLock: 7, style: ['shuffle'] },
  { name: 'triplet 12/8 66', bpm: 66, pattern: 'triplet', maxLock: 9.5, style: ['sixeight'] },
  { name: 'waltz 3/4 140', bpm: 140, pattern: 'waltz', beatsPerBar: 3, maxLock: 7, meter: 3, style: ['waltz'] },
  { name: 'reggae skank 76', bpm: 76, pattern: 'reggae', maxLock: 9.5, octaveOk: true, halfBeatOk: true },
];

function run(c: Case, seed = 1) {
  const { audio, sampleRate, beats, downbeats } = renderStrums({
    bpm: c.bpm,
    bars: 6,
    pattern: PATTERNS[c.pattern],
    beatsPerBar: c.beatsPerBar ?? 4,
    seed,
  });
  const an = new Analyzer(sampleRate);
  an.setMode('listen');
  let lock: LockResult | null = null;
  const onsets: Onset[] = [];
  const B = 128;
  for (let i = 0; i + B <= audio.length && !lock; i += B) {
    for (const e of an.process(audio.subarray(i, i + B), i)) {
      if (e.type === 'lock') lock = e.lock;
      if (e.type === 'onset') onsets.push(e.onset);
    }
  }
  return { lock, beats, downbeats, onsets };
}

function phaseErrorMs(lock: LockResult, beats: number[], period: number): number {
  // Distance from the locked downbeat to the nearest true beat.
  let best = Infinity;
  for (const b of beats) best = Math.min(best, Math.abs(lock.downbeatTime - b));
  // Also allow the lock to land on a beat of the (half/double) tempo grid
  return Math.min(best, period) * 1000;
}

describe('tempo lock on synthetic strumming', () => {
  const rows: Record<string, unknown>[] = [];
  for (const c of CASES) {
    it(c.name, () => {
      const { lock, beats, downbeats } = run(c);
      expect(lock, 'no lock').not.toBeNull();
      const l = lock!;
      const ratio = l.bpm / c.bpm;
      const octave = Math.abs(ratio - 2) < 0.04 || Math.abs(ratio - 0.5) < 0.02;
      const truePeriod = 60 / c.bpm;
      const phase = phaseErrorMs(l, beats, truePeriod);
      const onDownbeat = downbeats.some((d) => Math.abs(d - l.downbeatTime) < 0.06);
      rows.push({
        case: c.name,
        bpm: +l.bpm.toFixed(1),
        lockedAfter: +l.elapsed.toFixed(2),
        conf: +l.confidence.toFixed(2),
        forced: l.forced,
        phaseMs: +phase.toFixed(1),
        meter: l.beatsPerBar,
        bars: l.barScores.s3 + '/' + l.barScores.s4,
        downbeatRight: onDownbeat,
        style: l.style,
        feel: `${l.feel.subdivision}${l.feel.swing ? ' swing ' + l.feel.swing : ''}${l.feel.offbeat ? ' offbeat' : ''}${l.feel.percussive ? ' muted' : ''}`,
      });
      if (c.octaveOk && octave) {
        // Half/double time is a fair reading of this pattern.
      } else {
        expect(Math.abs(ratio - 1), `bpm ${l.bpm.toFixed(1)} vs ${c.bpm}`).toBeLessThan(0.02);
        const halfOff = Math.abs(phase - truePeriod * 500) < 40;
        if (!(c.halfBeatOk && halfOff)) expect(phase, 'beat phase error (ms)').toBeLessThan(40);
      }
      expect(l.elapsed, 'took too long to lock').toBeLessThanOrEqual(c.maxLock);
      if (c.meter) expect(l.beatsPerBar).toBe(c.meter);
      if (c.style) expect(c.style).toContain(l.style);
    });
  }
  it('summary', () => {
    console.table(rows);
  });
});

describe('robustness', () => {
  it('locks across different random seeds (folk 100)', () => {
    let ok = 0;
    for (let seed = 2; seed < 8; seed++) {
      const { lock } = run({ name: 'f', bpm: 100, pattern: 'folk', maxLock: 7 }, seed);
      if (lock && Math.abs(lock.bpm / 100 - 1) < 0.02) ok++;
    }
    expect(ok).toBeGreaterThanOrEqual(5);
  });

  const stress = (
    name: string,
    opts: { bpm: number; pattern: keyof typeof PATTERNS; jitterMs?: number; level?: number; highpass?: number; noise?: number },
  ) =>
    it(name, () => {
      const r = renderStrums({
        bpm: opts.bpm,
        bars: 6,
        pattern: PATTERNS[opts.pattern],
        jitterMs: opts.jitterMs ?? 6,
        level: opts.level ?? 0.35,
        noise: opts.noise ?? 0.0006,
        seed: 4,
      });
      const audio = r.audio as Float32Array;
      if (opts.highpass) {
        // Phone microphones roll off the bass: 2nd-order high-pass
        const w0 = (2 * Math.PI * opts.highpass) / r.sampleRate;
        const alpha = Math.sin(w0) / Math.SQRT2;
        const cw = Math.cos(w0);
        const a0 = 1 + alpha;
        const b0 = (1 + cw) / 2 / a0;
        const b1 = -(1 + cw) / a0;
        const b2 = (1 + cw) / 2 / a0;
        const a1 = (-2 * cw) / a0;
        const a2 = (1 - alpha) / a0;
        let x1 = 0;
        let x2 = 0;
        let y1 = 0;
        let y2 = 0;
        for (let i = 0; i < audio.length; i++) {
          const x = audio[i];
          const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
          x2 = x1;
          x1 = x;
          y2 = y1;
          y1 = y;
          audio[i] = y;
        }
      }
      const an = new Analyzer(r.sampleRate);
      an.setMode('listen');
      let lock: LockResult | null = null;
      for (let i = 0; i + 128 <= audio.length && !lock; i += 128) {
        for (const e of an.process(audio.subarray(i, i + 128), i)) if (e.type === 'lock') lock = e.lock;
      }
      expect(lock, 'no lock').not.toBeNull();
      expect(Math.abs(lock!.bpm / opts.bpm - 1), `bpm ${lock!.bpm.toFixed(1)}`).toBeLessThan(0.025);
      expect(lock!.elapsed).toBeLessThanOrEqual(8);
    });
  stress('phone mic without bass (folk 100)', { bpm: 100, pattern: 'folk', highpass: 180 });
  stress('sloppy timing ±15 ms (eighths 110)', { bpm: 110, pattern: 'eighths', jitterMs: 15 });
  stress('very quiet input, -40 dBFS (folk 92)', { bpm: 92, pattern: 'folk', level: 0.01, noise: 0.0002 });
  stress('noisy room (eighths 128)', { bpm: 128, pattern: 'eighths', noise: 0.01 });

  it('does not lock on silence or steady noise', () => {
    const sr = 48000;
    const audio = new Float32Array(sr * 8);
    for (let i = 0; i < audio.length; i++) audio[i] = (Math.random() * 2 - 1) * 0.003;
    const an = new Analyzer(sr);
    an.setMode('listen');
    let locked = false;
    let onsets = 0;
    for (let i = 0; i + 128 <= audio.length; i += 128) {
      for (const e of an.process(audio.subarray(i, i + 128), i)) {
        if (e.type === 'lock') locked = true;
        if (e.type === 'onset') onsets++;
      }
    }
    expect(locked).toBe(false);
    expect(onsets).toBeLessThan(4);
  });
});

describe('guitar presence', () => {
  it('reads a steady player as steady, and notices when they stop', () => {
    const r = renderStrums({ bpm: 100, bars: 8, pattern: PATTERNS.folk, seed: 5 });
    const sr = r.sampleRate;
    const audio = new Float32Array(r.audio.length + 3 * sr);
    audio.set(r.audio);
    const lastStrum = 0.6 + 8 * 4 * 0.6;
    const an = new Analyzer(sr);
    an.setMode('listen');
    let lock: LockResult | null = null;
    let first: number | null = null;
    const listen: { tonal: number; rms: number }[] = [];
    const pres: { time: number; tonal: number; rms: number }[] = [];
    for (let i = 0; i + 128 <= audio.length; i += 128) {
      for (const e of an.process(audio.subarray(i, i + 128), i)) {
        if (e.type === 'onset') first ??= e.onset.time;
        if (e.type === 'lock' && !lock) {
          lock = e.lock;
          an.setMode('play');
        }
        if (e.type === 'presence') {
          if (lock) pres.push(e);
          else if (first !== null && e.time >= first) listen.push(e);
        }
      }
    }
    expect(lock).not.toBeNull();
    // The baseline as the app takes it: the mean while listening, from the first strum.
    const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
    const mon = new PresenceMonitor(mean(listen.map((p) => p.tonal)), mean(listen.map((p) => p.rms)));
    const playing = pres.filter((p) => p.time < lastStrum - 0.5);
    expect(playing.filter((p) => p.tonal === 0).length / playing.length, 'tonal reads 0 while strumming').toBeLessThan(0.05);
    const energy = new EnergyFollower(2);
    let barEnd = playing[0].time + 2.4;
    let maxQuiet = 0;
    for (const p of playing) {
      mon.push(p.time, p.tonal, p.rms);
      maxQuiet = Math.max(maxQuiet, mon.quietFor(p.time));
      if (p.time >= barEnd) {
        barEnd += 2.4;
        const level = mon.takeBarLevel()!;
        expect(level.rms, 'loudness of a steady player').toBeGreaterThan(0.75);
        expect(level.rms).toBeLessThan(1.35);
        expect(energy.bar(level)).toBeNull();
      }
    }
    expect(maxQuiet, 'quiet while strumming').toBeLessThan(0.5);
    for (const p of pres.filter((x) => x.time >= lastStrum - 0.5)) mon.push(p.time, p.tonal, p.rms);
    expect(mon.quietFor(pres[pres.length - 1].time), 'quiet after the last strum').toBeGreaterThan(1);
  });
});
