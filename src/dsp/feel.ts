import type { Feel, StyleId, Subdivision } from '../music/types';
import { beatFraction } from './tempo';

export interface FeelInput {
  onsets: { time: number; strength: number; low: number }[];
  beatTime: number;
  period: number;
  /** RMS level at a given time (s). */
  rmsAt: (t: number) => number;
}

const median = (a: number[]) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
};

/** Describes how the guitar is being played: subdivision, swing, accents, muting. */
export function analyzeFeel(inp: FeelInput): Feel {
  const { beatTime, period } = inp;
  const ons = [...inp.onsets].sort((a, b) => a.time - b.time);
  if (ons.length === 0) return { subdivision: 'quarter', swing: 0, offbeat: false, percussive: false, density: 0 };
  const maxS = Math.max(...ons.map((o) => o.strength));
  // Quiet up-strokes matter for the subdivision, so keep weak onsets but
  // weight by sqrt(strength) to stop the loud downbeats dominating.
  const strong = ons.filter((o) => o.strength >= 0.07 * maxS);
  const tol = Math.max(0.045, 0.025 / period);
  const near = (f: number, c: number) => Math.abs(f - c) <= tol || Math.abs(f - c - 1) <= tol || Math.abs(f - c + 1) <= tol;

  let tot = 0;
  let m0 = 0;
  let mHalf = 0;
  let mQ = 0;
  let m13 = 0;
  let m23 = 0;
  let mSw = 0;
  let swF = 0;
  const on: number[] = [];
  const off: number[] = [];
  for (const o of strong) {
    const f = beatFraction(o.time, beatTime, period);
    const w = Math.sqrt(o.strength);
    tot += w;
    if (near(f, 0)) {
      m0 += w;
      on.push(o.strength);
    } else if (near(f, 0.5)) {
      mHalf += w;
      off.push(o.strength);
    } else if (near(f, 1 / 3)) m13 += w;
    else if (f > 0.56 && f < 0.75) {
      mSw += w;
      swF += f * w;
      if (near(f, 2 / 3)) m23 += w;
    } else if (near(f, 0.25) || near(f, 0.75)) mQ += w;
  }

  const triplet = m13 > 0.12 * tot && m23 > 0.1 * tot && m13 + m23 > mQ + mHalf;
  const swung = !triplet && mSw > 0.15 * tot && mSw > 1.4 * mHalf;
  const swing = swung ? Math.max(0.2, Math.min(1, (swF / mSw - 0.5) / (2 / 3 - 0.5))) : 0;
  const sixteenth = !triplet && mQ > 0.15 * tot;
  const eighth = mHalf + mSw > 0.12 * tot;
  const subdivision: Subdivision = triplet ? 'triplet' : sixteenth ? 'sixteenth' : eighth ? 'eighth' : 'quarter';
  const offbeat = off.length >= 3 && on.length >= 2 && median(off) > 1.25 * median(on) && mHalf > 0.8 * m0;

  // Muted, choppy strums die away within ~90 ms; ringing chords don't.
  const ratios: number[] = [];
  for (let i = 0; i < strong.length; i++) {
    const t = strong[i].time;
    const next = i + 1 < strong.length ? strong[i + 1].time : t + 1;
    const dt = Math.min(0.09, 0.8 * (next - t));
    if (dt < 0.04) continue;
    const a = Math.max(inp.rmsAt(t), inp.rmsAt(t + 0.01), inp.rmsAt(t + 0.02));
    if (a <= 0) continue;
    ratios.push(inp.rmsAt(t + dt) / a);
  }
  const percussive = ratios.length >= 3 && median(ratios) < 0.3;

  const span = ons[ons.length - 1].time - ons[0].time;
  const density = span > 0 ? strong.length / (span / period + 1) : 1;

  return { subdivision, swing: +swing.toFixed(2), offbeat, percussive, density: +density.toFixed(2) };
}

/**
 * Picks a groove that suits what was heard. Readable rules on purpose.
 * `melodic`: a sung or played tune rather than strumming.
 */
export function suggestStyle(feel: Feel, bpm: number, beatsPerBar: 3 | 4, melodic = false): StyleId {
  if (beatsPerBar === 3) return 'waltz';
  if (feel.subdivision === 'triplet') return bpm < 100 ? 'sixeight' : 'shuffle';
  if (feel.swing >= 0.35) return bpm < 92 ? 'lofi' : 'shuffle';
  if (melodic) {
    // No strumming hand to read reggae chops or funk mutes from: go by tempo and rhythm.
    if (bpm < 80) return 'ballad';
    if (bpm >= 152) return 'country';
    return feel.subdivision === 'quarter' && bpm < 96 ? 'ballad' : 'pop';
  }
  if (feel.offbeat && bpm < 110) return 'reggae';
  if (bpm < 76) return 'ballad';
  if (bpm >= 152) return 'country';
  if (feel.percussive) return feel.subdivision === 'sixteenth' ? 'funk' : bpm >= 105 ? 'rock' : 'pop';
  if (feel.subdivision === 'sixteenth') return 'pop';
  if (feel.subdivision === 'quarter' && bpm < 95) return 'ballad';
  return 'folk';
}
