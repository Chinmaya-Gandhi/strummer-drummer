import { describe, expect, it } from 'vitest';
import { Analyzer } from '../src/dsp/analyzer';
import type { Onset } from '../src/dsp/features';
import { PATTERNS, renderStrums } from '../scripts/lib/guitar.mjs';

describe('onset detection', () => {
  it('finds strums close to where they start', () => {
    const { audio, sampleRate } = renderStrums({ bpm: 90, bars: 4, pattern: PATTERNS.quarters, jitterMs: 0, seed: 3 });
    const truth: number[] = [];
    for (let b = 0; b < 16; b++) truth.push(0.6 + (b * 60) / 90);
    const an = new Analyzer(sampleRate);
    an.setMode('play');
    const found: Onset[] = [];
    for (let i = 0; i + 128 <= audio.length; i += 128) {
      for (const e of an.process(audio.subarray(i, i + 128), i)) if (e.type === 'onset') found.push(e.onset);
    }
    const errs: number[] = [];
    let missed = 0;
    for (const t of truth) {
      const near = found.filter((o) => Math.abs(o.time - t) < 0.06);
      if (!near.length) missed++;
      else errs.push(near[0].time - t);
    }
    const mean = errs.reduce((s, e) => s + e, 0) / errs.length;
    const extra = found.length - (truth.length - missed);
    console.log(`onsets: found ${found.length}, missed ${missed}, extra ${extra}, mean offset ${(mean * 1000).toFixed(1)} ms`);
    expect(missed).toBeLessThanOrEqual(1);
    expect(extra).toBeLessThanOrEqual(2);
    expect(Math.abs(mean)).toBeLessThan(0.012);
  });
});
