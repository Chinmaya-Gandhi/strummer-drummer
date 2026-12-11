/**
 * Practice mode's score: how each strum lands against the drums' grid.
 *
 * The drums hold a set tempo. Each strum is matched to the nearest step of
 * the grid (a 16th, or a triplet in 12/8 and shuffle styles) and its offset
 * kept: below zero it came early (rushing), above zero late (dragging).
 * Times are in the guitar's timeline: when the microphone hears them.
 */

/** Within this of the grid counts as on the beat (seconds). */
export const ON_BEAT = 0.03;
/** Fewer strums than this aren't enough to say how someone plays. */
export const MIN_STRUMS = 8;

export interface PracticeBar {
  bar: number;
  /** Median offset of the bar's strums (seconds; below zero is early). */
  off: number;
  strums: number;
}

export interface PracticeResult {
  strums: number;
  /** Share of strums within ON_BEAT of the grid (0..1). */
  onBeat: number;
  /** Median offset (seconds): below zero they rush, above zero they drag. */
  lean: number;
  /** Median distance of the strums from that lean (seconds): how much they wander. */
  spread: number;
  bars: PracticeBar[];
}

interface Beat {
  time: number;
  period: number;
  stepsPerBeat: number;
  bar: number;
}

const median = (xs: number[]): number => {
  if (!xs.length) return 0;
  const s = xs.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]);
};

export class PracticeScore {
  private beats: Beat[] = [];
  private first = Infinity;
  readonly hits: { time: number; bar: number; off: number }[] = [];

  /** A beat of the drums' grid (they come a little ahead of being heard). */
  beat(time: number, period: number, stepsPerBeat: number, bar: number): void {
    this.first = Math.min(this.first, time);
    this.beats.push({ time, period, stepsPerBeat, bar });
    if (this.beats.length > 32) this.beats.shift();
  }

  /** A strum heard at `t`: its offset from the nearest step (seconds), or null when it isn't scored. */
  onset(t: number): number | null {
    let near: Beat | null = null;
    for (const b of this.beats) if (!near || Math.abs(b.time - t) < Math.abs(near.time - t)) near = b;
    if (!near) return null;
    const step = near.period / near.stepsPerBeat;
    // Before the first "1" (the count-in) or far from any beat: not a strum to score.
    if (t < this.first - step / 2 || Math.abs(t - near.time) > near.period) return null;
    const k = Math.round((t - near.time) / step);
    const off = t - (near.time + k * step);
    this.hits.push({ time: t, bar: near.bar, off });
    return off;
  }

  result(): PracticeResult {
    const offs = this.hits.map((h) => h.off);
    const lean = median(offs);
    const byBar = new Map<number, number[]>();
    for (const h of this.hits) {
      const list = byBar.get(h.bar);
      if (list) list.push(h.off);
      else byBar.set(h.bar, [h.off]);
    }
    return {
      strums: offs.length,
      onBeat: offs.length ? offs.filter((o) => Math.abs(o) <= ON_BEAT).length / offs.length : 0,
      lean,
      spread: median(offs.map((o) => Math.abs(o - lean))),
      bars: [...byBar.entries()].sort((a, b) => a[0] - b[0]).map(([bar, list]) => ({ bar, off: median(list), strums: list.length })),
    };
  }
}
