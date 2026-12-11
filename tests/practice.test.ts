import { describe, expect, it } from 'vitest';
import { ON_BEAT, PracticeScore } from '../src/app/practice';

/** A drum grid at `bpm`, four beats a bar, from `one` (the first "1"). */
function grid(score: PracticeScore, bpm: number, bars: number, one = 10, stepsPerBeat = 4) {
  const period = 60 / bpm;
  for (let b = 0; b < bars * 4; b++) score.beat(one + b * period, period, stepsPerBeat, Math.floor(b / 4));
  return period;
}

describe('practice score', () => {
  it('finds a player who rushes, beat by beat and bar by bar', () => {
    const s = new PracticeScore();
    const period = grid(s, 100, 4);
    // Eighth-note strums, 20 ms early.
    for (let k = 0; k < 32; k++) expect(s.onset(10 + (k * period) / 2 - 0.02)).toBeCloseTo(-0.02, 6);
    const r = s.result();
    expect(r.strums).toBe(32);
    expect(r.lean).toBeCloseTo(-0.02, 6);
    expect(r.spread).toBeCloseTo(0, 6);
    expect(r.onBeat).toBe(1);
    expect(r.bars.map((b) => b.bar)).toEqual([0, 1, 2, 3]);
    expect(r.bars.every((b) => b.strums === 8 && Math.abs(b.off + 0.02) < 1e-6)).toBe(true);
  });

  it('measures a drag that grows, and how much the strums wander', () => {
    const s = new PracticeScore();
    const period = grid(s, 120, 4);
    // Quarter notes, later and later: 0, 3, 6 ... ms; every other one 10 ms later still.
    for (let k = 0; k < 16; k++) s.onset(10 + k * period + 0.003 * k + (k % 2 ? 0.01 : 0));
    const r = s.result();
    expect(r.lean).toBeCloseTo(0.0275, 6);
    expect(r.bars[3].off).toBeGreaterThan(r.bars[0].off + 0.03);
    expect(r.onBeat).toBeCloseTo(9 / 16, 6);
    expect(r.spread).toBeCloseTo(0.012, 6);
  });

  it('scores a strum against the nearest sixteenth, or triplet in a 12/8 groove', () => {
    const s = new PracticeScore();
    const period = grid(s, 90, 2);
    expect(s.onset(10 + (3 * period) / 4 + 0.012)).toBeCloseTo(0.012, 6);
    const t = new PracticeScore();
    const p3 = grid(t, 60, 2, 10, 3);
    expect(t.onset(10 + p3 / 3 - 0.015)).toBeCloseTo(-0.015, 6);
    expect(ON_BEAT).toBe(0.03);
  });

  it('leaves out the count-in and anything far from the drums', () => {
    const s = new PracticeScore();
    const period = grid(s, 100, 2);
    expect(s.onset(10 - period)).toBeNull(); // the count-in's last beep
    expect(s.onset(10 + 20 * period)).toBeNull(); // long after the beats it knows
    expect(new PracticeScore().onset(5)).toBeNull();
    expect(s.result().strums).toBe(0);
  });
});
