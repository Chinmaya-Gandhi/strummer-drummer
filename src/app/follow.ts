import type { Intensity } from '../music/types';

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

export function median(a: number[]): number {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

export interface FollowOptions {
  /** Share of the timing error corrected each bar. */
  alpha: number;
  /** Share of the error per beat that goes into the tempo. */
  beta: number;
  /** Largest phase correction per bar, in seconds. */
  maxNudge: number;
  /** How far the tempo may wander from where it locked (fraction). */
  maxDev: number;
  /** Largest tempo change per bar (fraction). */
  maxStep: number;
  /** Strums further than this from the 8th-note grid (fraction of a beat) are ignored. */
  window: number;
}

const FOLLOW_DEFAULTS: FollowOptions = { alpha: 0.6, beta: 0.25, maxNudge: 0.02, maxDev: 0.08, maxStep: 0.008, window: 0.15 };

/**
 * What a bar showed the follower: nothing yet, too few strums near the beat,
 * strums all over, strums that jumped to the other side of the 8th since the
 * last good bar (the drums slipped an 8th against the player), or a usable reading.
 */
export type FollowStatus = 'none' | 'few' | 'spread' | 'slip' | 'ok';

export interface Correction {
  /** Move the grid by this many seconds (positive = later). */
  nudge: number;
  /** New seconds per beat. */
  period: number;
}

/**
 * Follows slow tempo drift in the guitar without chasing latency.
 *
 * Every bar it takes the median timing error of the strums against the
 * 8th-note grid. An error that stays the same is an offset (speaker delay, or
 * the player sitting behind the beat) and is ignored; an error that keeps
 * growing is drift and moves the tempo. Without this, a player who follows the
 * drums and drums that follow the player would slow down together forever.
 */
export class TempoFollower {
  private errs: number[] = [];
  private times: number[] = [];
  private bias: number | null = null;
  /** What the last bar showed. */
  status: FollowStatus = 'none';
  /** The last bar asked for more tempo change than the follower may make. */
  pinned = false;
  /** The last good bar's median error. */
  private lastErr: number | null = null;
  /** The first steady bar: its median error, when that was, and when the bar began. */
  private first: { err: number; at: number; from: number } | null = null;
  private readonly o: FollowOptions;

  constructor(
    private readonly basePeriod: number,
    opts: Partial<FollowOptions> = {},
  ) {
    this.o = { ...FOLLOW_DEFAULTS, ...opts };
  }

  /** A strum at `t`, with a grid beat at `beat` (any nearby beat) and the current period. */
  add(t: number, beat: number, period: number, rel: number): void {
    if (rel < 0.25) return;
    const half = period / 2;
    const k = Math.round((t - beat) / half);
    const err = t - (beat + k * half);
    if (Math.abs(err) > this.o.window * period) return;
    this.errs.push(err);
    this.times.push(t);
  }

  /** Call at each bar line with the current period and beats per bar. */
  barEnd(period: number, beatsPerBar: number): Correction | null {
    const errs = this.errs;
    const times = this.times;
    this.errs = [];
    this.times = [];
    this.pinned = false;
    if (errs.length < 3) {
      this.status = 'few';
      return null;
    }
    const m = median(errs);
    // Strums all over the place: not a timing signal (fills, rubato, noise).
    const spread = median(errs.map((e) => Math.abs(e - m)));
    if (spread > 0.06 * period) {
      this.status = 'spread';
      return null;
    }
    // Too far from the last good bar to be the same player drifting: a slip.
    const slipped = this.lastErr !== null && Math.abs(m - this.lastErr) > 0.15 * period;
    this.lastErr = m;
    this.status = slipped ? 'slip' : 'ok';
    if (this.bias === null) {
      // The first bar says where the player sits against the drums. But when
      // the lock is a little off, its error has already grown for half a bar,
      // and taking that as the offset would keep the drums that far off for
      // the rest of the song. So wait for a second bar, see how fast the error
      // grows, and keep only where the player sat as the first bar began.
      const at = median(times);
      const f = this.first;
      if (!f) {
        this.first = { err: m, at, from: Math.min(...times) };
        return null;
      }
      const grown = ((m - f.err) / Math.max(at - f.at, period)) * (f.at - f.from);
      this.bias = f.err - clamp(grown, -0.06 * period, 0.06 * period);
      this.first = null;
    }
    const e = m - this.bias;
    // A slow pull towards the latest error absorbs constant offsets.
    this.bias += 0.06 * e;
    const nudge = clamp(this.o.alpha * e, -this.o.maxNudge, this.o.maxNudge);
    const step = clamp((this.o.beta * e) / beatsPerBar, -this.o.maxStep * period, this.o.maxStep * period);
    const lo = this.basePeriod * (1 - this.o.maxDev);
    const hi = this.basePeriod * (1 + this.o.maxDev);
    const p = clamp(period + step, lo, hi);
    // As far from the lock as it may go, and the player still well away.
    this.pinned = (period + step < lo || period + step > hi) && Math.abs(e) > 0.04 * period;
    if (Math.abs(nudge) < 0.0005 && Math.abs(p - period) < 1e-6) return null;
    return { nudge, period: p };
  }

  /** After a manual tempo change. */
  reset(): void {
    this.errs = [];
    this.times = [];
    this.bias = null;
    this.first = null;
    this.lastErr = null;
    this.status = 'none';
    this.pinned = false;
  }
}

/**
 * Notices when the player has clearly left the drums' tempo, so the jam can
 * listen again instead of staying within the follower's reach. A bar counts
 * against the drums when the player is heard but their strums no longer sit
 * near the beat or slip an 8th against it, or when the follower is as far from the lock as it may go and
 * still off. A tune's notes sit loosely on the beat anyway, so for one only the
 * follower's limit starts a count. Three such bars in a row: the beat is lost.
 */
export class BeatLossDetector {
  private lost = 0;

  constructor(
    private readonly melodic: boolean,
    private readonly bars = 3,
  ) {}

  /** Once a bar, after the follower's barEnd. True when the beat is lost. */
  bar(status: FollowStatus, pinned: boolean, playing: boolean, onsets: number): boolean {
    if (!playing) {
      this.lost = 0;
      return false;
    }
    const scattered = (status === 'few' || status === 'spread' || status === 'slip') && onsets >= 4;
    const off = pinned || (scattered && (!this.melodic || this.lost > 0));
    this.lost = off ? this.lost + 1 : 0;
    return this.lost >= this.bars;
  }

  reset(): void {
    this.lost = 0;
  }
}

export interface GridFit {
  /** Move the grid at `t0` by this many seconds (positive = later). */
  offset: number;
  /** Seconds per beat the strums keep. */
  period: number;
}

/**
 * Lines a grid up with strums heard before the drums came in (in time order).
 *
 * The tempo found while listening is close but not exact, and a small error
 * grows with every beat. This fits a straight line through each strum's
 * distance from its nearest 8th note (Theil–Sen, so a stray strum or a fill
 * cannot pull it) and returns where that line puts the beat at `t0` and the
 * period it implies. With `beatsOnly`, only strums near a beat count (for swung
 * 8ths, whose "and" sits late on purpose).
 *
 * A dozen human strums pin the tempo only to a few tenths of a percent, no
 * better than the lock. Given `periodSe`, the uncertainty of `period` itself
 * (seconds per beat), the two are weighed by how sure each one is.
 */
export function fitGrid(strums: number[], t0: number, period: number, beatsOnly = false, periodSe?: number): GridFit | null {
  const half = period / 2;
  const pts: { k: number; r: number }[] = [];
  for (const t of strums) {
    const k = Math.round((t - t0) / half);
    if (beatsOnly && k % 2 !== 0) continue;
    const r = t - (t0 + k * half);
    if (Math.abs(r) <= 0.15 * period) pts.push({ k, r });
  }
  if (pts.length < 4) return null;
  let kMin = Infinity;
  let kMax = -Infinity;
  for (const p of pts) {
    kMin = Math.min(kMin, p.k);
    kMax = Math.max(kMax, p.k);
  }
  // A tempo needs eight strums at least four beats apart; with less, just
  // place "1" by the latest few strums.
  if (pts.length < 8 || kMax - kMin < 8) return { offset: median(pts.slice(-6).map((p) => p.r)), period };
  const slopes: number[] = [];
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      const dk = pts[j].k - pts[i].k;
      if (Math.abs(dk) >= 2) slopes.push((pts[j].r - pts[i].r) / dk);
    }
  }
  if (!slopes.length) return null;
  // Slope in seconds per 8th: the period is off by twice that.
  const b = median(slopes);
  // "1" at t0 follows the strums' own line: a blended slope would bend it
  // away from where the latest strums actually are.
  const a = median(pts.map((p) => p.r - b * p.k));
  let w = 1;
  if (periodSe !== undefined && periodSe > 0) {
    // Standard error of the slope, from the strums' spread around the line.
    const sigma = Math.max(0.002, 1.4826 * median(pts.map((p) => Math.abs(p.r - a - b * p.k))));
    const kMean = pts.reduce((s, p) => s + p.k, 0) / pts.length;
    const sxx = pts.reduce((s, p) => s + (p.k - kMean) ** 2, 0);
    const fitSe = (2 * sigma) / Math.sqrt(sxx);
    w = periodSe ** 2 / (periodSe ** 2 + fitSe ** 2);
  }
  return { offset: a, period: period + 2 * b * w };
}

/**
 * Watches the guitar's sustained (tonal) energy to tell when the player
 * stops, and how hard they are playing.
 */
export class PresenceMonitor {
  private baseTonal: number;
  private readonly baseRms: number;
  private quietSince: number | null = null;
  private barSum = 0;
  private barRms = 0;
  private barN = 0;

  constructor(tonal: number, rms: number) {
    this.baseTonal = Math.max(tonal, 1e-6);
    this.baseRms = Math.max(rms, 1e-6);
  }

  push(time: number, tonal: number, rms: number): void {
    const quiet = tonal < 0.25 * this.baseTonal && rms < 0.35 * this.baseRms;
    if (quiet) this.quietSince ??= time;
    else if (tonal > 0.4 * this.baseTonal || rms > 0.5 * this.baseRms) this.quietSince = null;
    // Drift slowly with the player's overall level.
    if (tonal > 0.5 * this.baseTonal) this.baseTonal = 0.995 * this.baseTonal + 0.005 * tonal;
    this.barSum += tonal;
    this.barRms += rms;
    this.barN++;
  }

  /** Seconds the guitar has been quiet (0 while it plays). */
  quietFor(now: number): number {
    return this.quietSince === null ? 0 : Math.max(0, now - this.quietSince);
  }

  /** When the guitar went quiet (null while it plays). */
  get since(): number | null {
    return this.quietSince;
  }

  /** Loudness under which (with little tone in it) the player counts as quiet. */
  get quietRms(): number {
    return 0.35 * this.baseRms;
  }

  /** After a pause: what happened before it no longer counts. */
  restart(): void {
    this.quietSince = null;
    this.barSum = 0;
    this.barRms = 0;
    this.barN = 0;
  }

  /** Mean loudness and tonal energy since the last call, relative to the baseline. */
  takeBarLevel(): BarLevel | null {
    if (!this.barN) return null;
    const r = { rms: this.barRms / this.barN / this.baseRms, tonal: this.barSum / this.barN / this.baseTonal };
    this.barSum = 0;
    this.barRms = 0;
    this.barN = 0;
    return r;
  }
}

/**
 * How the player came in after a count-in: with its last beep, later, or so
 * soon after it that there's no telling.
 */
export type GoEntry = 'on' | 'after' | 'soon';

/** A presence reading: the guitar band's level over the last 0.1 s, its tonal energy over 0.25 s. */
export interface GoReading {
  time: number;
  band: number;
  tonal: number;
}

/**
 * How the player came in after a count-in's "go" beep, which reached the
 * microphone at `go`. The listener skips the beep, so a strum right on it is
 * never heard as an onset. It shows as a ringing chord that wasn't there
 * before: a louder guitar band, or (in a noisy room) more tonal energy. The
 * beep is pitched above that band, so it adds to neither. `readings` run from
 * before "go"; `first` is the first strum heard after it. Null while it's too
 * early to tell.
 */
export function entryAfterGo(readings: readonly GoReading[], go: number, first: number | null): GoEntry | null {
  const end = Math.min(go + 0.6, first ?? Infinity) - 0.02;
  if (!readings.length || readings[readings.length - 1].time < end) return null;
  const between = (a: number, b: number) => readings.filter((r) => r.time >= a && r.time < b);
  const after = between(go + 0.1, end);
  if (!after.length) return 'soon';
  const before = between(go - 0.3, go - 0.05);
  const m = (rs: GoReading[], k: 'band' | 'tonal') => median(rs.map((r) => r[k]));
  const rang = m(after, 'band') > 2 * m(before, 'band') + 1e-5 || m(after, 'tonal') > 3 * m(before, 'tonal') + 5e-5;
  return rang ? 'on' : 'after';
}

export interface BarLevel {
  /** Loudness relative to how the guitar played while we listened. */
  rms: number;
  /** Tonal energy, likewise. Varies with the chord, but drums barely add to it. */
  tonal: number;
}

/**
 * Turns bar-by-bar levels into energy, with hysteresis. Loudness tells how
 * hard the player strums; going up or down also needs the tonal energy to
 * agree, so drums leaking into the microphone cannot push the energy up, and
 * a sparse chord voicing cannot pull it down.
 */
export class EnergyFollower {
  level: Intensity;
  private votes: Intensity[] = [];

  constructor(start: Intensity = 2) {
    this.level = start;
  }

  bar({ rms, tonal }: BarLevel): Intensity | null {
    let want: Intensity = this.level;
    if (rms > 1.6 && tonal > 1.2) want = 3;
    else if (rms < 0.55 && tonal < 0.8) want = 1;
    else if (rms > 0.75 && rms < 1.35) want = 2;
    this.votes.push(want);
    if (this.votes.length > 2) this.votes.shift();
    if (this.votes.length === 2 && this.votes[0] === want && want !== this.level) {
      this.level = want;
      return want;
    }
    return null;
  }
}
