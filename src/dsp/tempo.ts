/**
 * Tempo, beat-phase, meter and downbeat estimation from an onset-strength curve.
 * Pure functions: no Web Audio, so they run (and are tested) in Node too.
 */

export interface OnsetLite {
  time: number;
  strength: number;
  low: number;
}

export interface TempoInput {
  fps: number;
  /** Time (s) of frame 0. */
  startTime: number;
  flux: Float32Array;
  low: Float32Array;
  onsets: OnsetLite[];
  minBpm?: number;
  /**
   * A sung or played tune rather than strumming. Its low band follows the
   * tune's low notes, not a bass string on the beat, so it is left out.
   */
  melodic?: boolean;
  maxBpm?: number;
}

export interface TempoEstimate {
  bpm: number;
  /** Seconds per beat. */
  period: number;
  /** Fitted beat times inside the window, oldest first. */
  beats: number[];
  /** How clearly one tempo stands out (z-score of the salience peak). */
  salience: number;
  /** Share of onsets that sit on a straight, swung, triplet or 16th grid. */
  gridFit: number;
  /** Timing spread of on-beat onsets around the fitted grid (s). */
  jitter: number;
  /** Overall 0..1 confidence. */
  confidence: number;
}

const PRIOR_CENTER_BPM = 118;
const PRIOR_SIGMA_OCT = 0.85;

export function tempoPrior(bpm: number): number {
  const d = Math.log2(bpm / PRIOR_CENTER_BPM) / PRIOR_SIGMA_OCT;
  return Math.exp(-0.5 * d * d);
}

/** x minus its moving average (±half frames), half-wave rectified. */
export function detrend(x: Float32Array, half: number): Float32Array {
  const n = x.length;
  const ps = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) ps[i + 1] = ps[i] + x[i];
  const y = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - half);
    const hi = Math.min(n - 1, i + half);
    const mean = (ps[hi + 1] - ps[lo]) / (hi - lo + 1);
    y[i] = Math.max(0, x[i] - mean);
  }
  return y;
}

function scaleToRms(x: Float32Array): Float32Array {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  const r = Math.sqrt(s / Math.max(1, x.length));
  const y = new Float32Array(x.length);
  if (r > 0) for (let i = 0; i < x.length; i++) y[i] = x[i] / r;
  return y;
}

function gaussSmooth(x: Float32Array, sigma: number): Float32Array {
  const r = Math.ceil(sigma * 3);
  const k: number[] = [];
  let ks = 0;
  for (let i = -r; i <= r; i++) {
    const v = Math.exp(-0.5 * (i / sigma) ** 2);
    k.push(v);
    ks += v;
  }
  const y = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) {
    let s = 0;
    for (let j = -r; j <= r; j++) {
      const p = i + j;
      if (p >= 0 && p < x.length) s += x[p] * k[j + r];
    }
    y[i] = s / ks;
  }
  return y;
}

/** Unbiased autocorrelation of a zero-mean copy of `o`, normalised to A[0] = 1. */
function autocorr(o: Float32Array, maxLag: number): Float64Array {
  const n = o.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += o[i];
  mean /= n;
  const z = new Float64Array(n);
  for (let i = 0; i < n; i++) z[i] = o[i] - mean;
  const A = new Float64Array(maxLag + 1);
  for (let lag = 0; lag <= maxLag; lag++) {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += z[i] * z[i + lag];
    A[lag] = s / (n - lag);
  }
  const a0 = A[0] || 1;
  for (let lag = 0; lag <= maxLag; lag++) A[lag] /= a0;
  return A;
}

function interp(a: ArrayLike<number>, x: number): number {
  if (x <= 0) return a[0];
  const i = Math.floor(x);
  if (i >= a.length - 1) return a[a.length - 1];
  const f = x - i;
  return a[i] * (1 - f) + a[i + 1] * f;
}

/** Refines a peak position near `x` (searching ±range) with a parabola. */
function refinePeak(a: ArrayLike<number>, x: number, range: number): number {
  const lo = Math.max(1, Math.floor(x - range));
  const hi = Math.min(a.length - 2, Math.ceil(x + range));
  let best = lo;
  for (let i = lo; i <= hi; i++) if (a[i] > a[best]) best = i;
  const y0 = a[best - 1];
  const y1 = a[best];
  const y2 = a[best + 1];
  const den = y0 - 2 * y1 + y2;
  const d = den < 0 ? (0.5 * (y0 - y2)) / den : 0;
  return best + Math.max(-0.5, Math.min(0.5, d));
}

/** Fraction of onsets (by strength) sitting near the given beat fractions. */
function fitTo(fracs: number[], strengths: number[], grid: number[], tol: number): number {
  let hit = 0;
  let tot = 0;
  for (let i = 0; i < fracs.length; i++) {
    const f = fracs[i];
    let d = Infinity;
    for (const g of grid) d = Math.min(d, Math.abs(f - g));
    tot += strengths[i];
    if (d <= tol) hit += strengths[i];
  }
  return tot > 0 ? hit / tot : 0;
}

export function beatFraction(t: number, beatTime: number, period: number): number {
  const x = (t - beatTime) / period;
  return x - Math.floor(x);
}

export function estimateTempo(input: TempoInput): TempoEstimate | null {
  const { fps, flux, low, onsets, startTime } = input;
  const minBpm = input.minBpm ?? 55;
  const maxBpm = input.maxBpm ?? 185;
  const n = flux.length;
  if (n < fps * 2 || onsets.length < 4) return null;

  const half = Math.max(2, Math.round(0.05 * fps));
  const o = detrend(flux, half);
  const ol = detrend(low, half);

  const maxLag = Math.min(n - 2, Math.ceil(((2 * 60) / minBpm) * fps) + 2);
  const A = autocorr(o, maxLag);
  // Bass strings ring out on the beat (downstrokes), rarely on the "and":
  // their periodicity tells the beat apart from the 8th-note strum rate.
  const bass = input.melodic ? 0 : 1;
  const AL = autocorr(gaussSmooth(ol, 1.5), maxLag);
  const usable = 0.7 * n;

  // Tempo salience over the candidate range.
  const step = 0.25;
  const bpms: number[] = [];
  const S: number[] = [];
  for (let bpm = minBpm; bpm <= maxBpm + 1e-9; bpm += step) {
    const l = (60 * fps) / bpm;
    const a1 = interp(A, l);
    const a2 = 2 * l <= Math.min(usable, maxLag) ? interp(A, 2 * l) : 0.6 * a1;
    const ah = l / 2 >= 3 ? interp(A, l / 2) : 0;
    const al = bass * Math.max(0, interp(AL, l));
    bpms.push(bpm);
    S.push(tempoPrior(bpm) * (a1 + 0.5 * a2 + 0.25 * ah + al));
  }
  let bi = 0;
  for (let i = 1; i < S.length; i++) if (S[i] > S[bi]) bi = i;
  let mean = 0;
  for (const s of S) mean += s;
  mean /= S.length;
  let sd = 0;
  for (const s of S) sd += (s - mean) ** 2;
  sd = Math.sqrt(sd / S.length) || 1;
  const salience = (S[bi] - mean) / sd;

  // Beat phase: comb over full + bass onset curves, recent beats weigh more.
  const g = gaussSmooth(
    (() => {
      const a = scaleToRms(o);
      const b = scaleToRms(ol);
      const c = new Float32Array(n);
      for (let i = 0; i < n; i++) c[i] = a[i] + 1.5 * bass * b[i];
      return c;
    })(),
    1.5,
  );
  const combPhase = (lag: number) => {
    let bestPhi = 0;
    let bestScore = -Infinity;
    for (let phi = 0; phi < lag; phi += 0.25) {
      let s = 0;
      for (let pos = phi; pos < n; pos += lag) s += Math.exp(-(n - 1 - pos) / (4 * lag)) * interp(g, pos);
      if (s > bestScore) {
        bestScore = s;
        bestPhi = phi;
      }
    }
    return bestPhi;
  };

  // Grid fit: are the onsets rhythmically organised around this beat?
  const maxS = Math.max(...onsets.map((x) => x.strength));
  const gridFitAt = (anchor: number, period: number) => {
    const fr: number[] = [];
    const ws: number[] = [];
    for (const on of onsets) {
      if (on.strength < 0.2 * maxS) continue;
      fr.push(beatFraction(on.time, anchor, period));
      ws.push(on.strength);
    }
    const tol = Math.max(0.05, 0.03 / period);
    const fit8 = fitTo(fr, ws, [0, 0.5, 1], tol);
    const fit3 = fitTo(fr, ws, [0, 1 / 3, 2 / 3, 1], tol);
    const fitSw = fitTo(fr, ws, [0, 0.6, 0.64, 0.68, 1], tol * 0.7);
    const fit16 = fitTo(fr, ws, [0, 0.25, 0.5, 0.75, 1], tol * 0.8) - 0.08;
    return Math.max(fit8, fit3, fitSw, fit16);
  };

  // A syncopated tune can make a dotted beat (1.5 beats) the strongest
  // period, but its notes then fall off every 8th, triplet and 16th grid.
  // Among the strong candidates, prefer one the onsets fit.
  // Only clearly different tempos compete: a ripple next to the top peak is
  // the same tempo, and its fit says nothing.
  const peaks: number[] = [bi];
  for (let i = 1; i < S.length - 1; i++) {
    if (!(S[i] >= S[i - 1] && S[i] > S[i + 1] && S[i] >= 0.55 * S[bi])) continue;
    if (Math.abs(Math.log(bpms[i] / bpms[bi])) > 0.1) peaks.push(i);
  }
  if (peaks.length > 1) {
    peaks.sort((x, y) => S[y] - S[x]);
    let best = -Infinity;
    let choice = bi;
    for (const pi of peaks.slice(0, 5)) {
      const lagP = (60 * fps) / bpms[pi];
      const fit = gridFitAt(startTime + combPhase(lagP) / fps, lagP / fps);
      const score = (S[pi] / S[bi]) * (0.35 + 0.65 * fit);
      if (score > best) {
        best = score;
        choice = pi;
      }
    }
    bi = choice;
  }
  let bpm = bpms[bi];
  if (bi > 0 && bi < S.length - 1) {
    const den = S[bi - 1] - 2 * S[bi] + S[bi + 1];
    if (den < 0) bpm += step * Math.max(-0.5, Math.min(0.5, (0.5 * (S[bi - 1] - S[bi + 1])) / den));
  }

  // Precise period from the autocorrelation peaks at one and two beats.
  let lag = (60 * fps) / bpm;
  const l1 = refinePeak(A, lag, Math.max(1.5, lag * 0.03));
  if (2 * lag <= Math.min(usable, maxLag - 2)) {
    const l2 = refinePeak(A, 2 * lag, Math.max(2, lag * 0.06)) / 2;
    lag = Math.abs(l2 - l1) < lag * 0.03 ? (l1 + l2) / 2 : l1;
  } else lag = l1;
  if (Math.abs(lag / ((60 * fps) / bpm) - 1) > 0.04) lag = (60 * fps) / bpm;

  const bestPhi = combPhase(lag);
  let period = lag / fps;
  let anchor = startTime + bestPhi / fps;
  const nBeats = Math.floor((n - 1 - bestPhi) / lag) + 1;

  // Refine period and phase with a weighted line fit through on-beat onsets.
  const maxLow = Math.max(1e-9, ...onsets.map((x) => x.low));
  const pts: { j: number; t: number; w: number }[] = [];
  for (let j = 0; j < nBeats; j++) {
    const tb = anchor + j * period;
    let best: OnsetLite | null = null;
    let bw = 0;
    for (const on of onsets) {
      if (Math.abs(on.time - tb) > 0.12 * period) continue;
      const w = on.strength * (1 + (bass * on.low) / maxLow);
      if (w > bw) {
        bw = w;
        best = on;
      }
    }
    if (best) pts.push({ j, t: best.time, w: best.strength });
  }
  let jitter = 0.05;
  if (pts.length >= 4) {
    let sw = 0;
    let sj = 0;
    let st = 0;
    let sjj = 0;
    let sjt = 0;
    for (const p of pts) {
      sw += p.w;
      sj += p.w * p.j;
      st += p.w * p.t;
      sjj += p.w * p.j * p.j;
      sjt += p.w * p.j * p.t;
    }
    const den = sw * sjj - sj * sj;
    if (den > 0) {
      const T = (sw * sjt - sj * st) / den;
      const a = (st - T * sj) / sw;
      if (Math.abs(T / period - 1) < 0.04) {
        period = T;
        anchor = a;
      }
    }
    let r = 0;
    for (const p of pts) r += (p.t - (anchor + p.j * period)) ** 2;
    jitter = Math.sqrt(r / pts.length);
  }

  // Bass notes belong on the beat. If they keep landing halfway between our
  // beats (e.g. a reggae skank on the "and" with the bass note on 1), the grid
  // is half a beat out: move it.
  {
    const lowS = gaussSmooth(ol, 1.5);
    const w = Math.max(2, Math.round(0.025 * fps));
    const lowAt = (t: number) => {
      const c = Math.round((t - startTime) * fps);
      let m = 0;
      for (let i = c - w; i <= c + w; i++) if (i >= 0 && i < n) m = Math.max(m, lowS[i]);
      return m;
    };
    let onB = 0;
    let offB = 0;
    for (let j = -1; j <= nBeats; j++) {
      const tb = anchor + j * period;
      if (tb >= startTime && tb <= startTime + (n - 1) / fps) onB += lowAt(tb);
      const tm = tb + period / 2;
      if (tm >= startTime && tm <= startTime + (n - 1) / fps) offB += lowAt(tm);
    }
    if (bass && offB > 2.2 * onB && offB > 0) anchor += period / 2;
  }

  // A tune with as many notes on the "and" as on the beat leaves the comb
  // unsure which is which. Two habits decide it: notes on the beat are held
  // longer, and people start singing on a beat.
  if (input.melodic) {
    const strong = onsets.filter((x) => x.strength >= 0.2 * maxS).sort((a, b) => a.time - b.time);
    const held = (a: number) => {
      let s = 0;
      for (let i = 0; i < strong.length; i++) {
        const next = i + 1 < strong.length ? strong[i + 1].time : strong[i].time + period / 2;
        const len = Math.min(1.5, (next - strong[i].time) / period);
        const f = beatFraction(strong[i].time, a, period);
        const d = Math.min(f, 1 - f);
        const w = d < 0.12 ? 1 - d / 0.12 : 0;
        s += w * len * (i === 0 ? 3 : 1);
      }
      return s;
    };
    // Each grid at its best alignment, so a slightly late fit costs neither.
    const bestNear = (a: number) => {
      let m = 0;
      for (let k = -4; k <= 4; k++) m = Math.max(m, held(a + k * 0.02 * period));
      return m;
    };
    const here = bestNear(anchor);
    const there = bestNear(anchor + period / 2);
    if (there > 1.15 * here && there > 0) anchor += period / 2;
  }

  const beats: number[] = [];
  const endTime = startTime + (n - 1) / fps;
  for (let j = -1; ; j++) {
    const t = anchor + j * period;
    if (t > endTime + 1e-6) break;
    if (t >= startTime - 1e-6) beats.push(t);
  }
  if (beats.length < 2) return null;

  const gridFit = gridFitAt(anchor, period);

  const beatCover = pts.length / Math.max(1, beats.length);
  const confidence = Math.max(
    0,
    Math.min(
      1,
      0.5 * gridFit + 0.25 * Math.min(1, Math.max(0, (salience - 1.5) / 3)) + 0.25 * Math.min(1, beatCover),
    ),
  );

  return { bpm: 60 / period, period, beats, salience, gridFit, jitter, confidence };
}

export interface BarInput {
  fps: number;
  startTime: number;
  flux: Float32Array;
  low: Float32Array;
  /** Frames × 12 pitch-class profile. */
  chroma: Float32Array;
  beats: number[];
  /** When the player started. Most people start a song on "1". */
  firstOnset?: number;
  /** A sung or played tune: low-band accents are its low notes, not downbeats. */
  melodic?: boolean;
}

export interface BarEstimate {
  beatsPerBar: 3 | 4;
  /** Index into `beats` of the most recent downbeat. */
  downbeat: number;
  score3: number;
  score4: number;
  /** Per-beat accent used for the decision (diagnostics). */
  accents: number[];
}

/**
 * Guesses the meter (3 or 4 beats per bar) and where "1" is, from bass-note
 * accents and chord changes at each beat.
 */
export function analyzeBars(input: BarInput): BarEstimate {
  const { fps, startTime, beats, chroma } = input;
  const n = input.flux.length;
  const half = Math.max(2, Math.round(0.05 * fps));
  const lowC = gaussSmooth(detrend(input.low, half), 1.5);
  const fullC = gaussSmooth(detrend(input.flux, half), 1.5);
  const idx = (t: number) => Math.round((t - startTime) * fps);
  const win = Math.max(2, Math.round(0.03 * fps));
  const peakNear = (x: Float32Array, t: number) => {
    const c = idx(t);
    let m = 0;
    for (let i = c - win; i <= c + win; i++) if (i >= 0 && i < n) m = Math.max(m, x[i]);
    return m;
  };
  const J = beats.length;
  const lowA = beats.map((t) => peakNear(lowC, t));
  const fullA = beats.map((t) => peakNear(fullC, t));
  const norm = (a: number[]) => {
    const m = Math.max(1e-9, ...a);
    return a.map((v) => v / m);
  };
  // Chord change entering each beat: compare average chroma before vs after.
  // At the window edges use whatever part of a beat is available.
  const period = J >= 2 ? (beats[J - 1] - beats[0]) / (J - 1) : 0.5;
  const minFrames = Math.max(3, Math.round(0.3 * period * fps));
  const avgChroma = (t0: number, t1: number) => {
    const v = new Float64Array(12);
    const a = Math.max(0, idx(t0));
    const b = Math.min(n, idx(t1));
    if (b - a < minFrames) return null;
    // Skip the first ~40 ms after the strum: the attack smears the pitch content.
    const skip = Math.min(Math.round(0.04 * fps), Math.floor((b - a) / 3));
    for (let i = a + skip; i < b; i++) for (let k = 0; k < 12; k++) v[k] += chroma[i * 12 + k];
    return v;
  };
  const change: number[] = beats.map((t) => {
    const p = avgChroma(t - period, t);
    const q = avgChroma(t, t + period);
    if (!p || !q) return 0;
    let dot = 0;
    let np = 0;
    let nq = 0;
    for (let k = 0; k < 12; k++) {
      dot += p[k] * q[k];
      np += p[k] * p[k];
      nq += q[k] * q[k];
    }
    return np > 0 && nq > 0 ? 1 - dot / Math.sqrt(np * nq) : 0;
  });
  const lowN = norm(lowA);
  const fullN = norm(fullA);
  const chN = norm(change);
  const bass = input.melodic ? 0 : 0.6;
  const evidence = beats.map((_, j) => bass * lowN[j] + chN[j] + 0.3 * fullN[j]);
  // Most people start a song on "1": favour the beat of the very first strum
  // when placing "1" (but not when deciding between 3 and 4 beats per bar).
  const withStart = [...evidence];
  if (input.firstOnset !== undefined && J >= 2) {
    let jf = 0;
    for (let j = 1; j < J; j++) if (Math.abs(beats[j] - input.firstOnset) < Math.abs(beats[jf] - input.firstOnset)) jf = j;
    // A tune gives few other clues to where "1" is.
    if (Math.abs(beats[jf] - input.firstOnset) < 0.3 * period) withStart[jf] += input.melodic ? 1 : 0.6;
  }

  const score = (M: number, accent: number[]) => {
    let best = -Infinity;
    let bestO = 0;
    for (let o = 0; o < M; o++) {
      let a = 0;
      let na = 0;
      let b = 0;
      let nb = 0;
      for (let j = 0; j < J; j++) {
        if ((j - o) % M === 0) {
          a += accent[j];
          na++;
        } else {
          b += accent[j];
          nb++;
        }
      }
      if (na === 0 || nb === 0) continue;
      const s = a / na - b / nb;
      if (s > best) {
        best = s;
        bestO = o;
      }
    }
    return { s: best, o: bestO };
  };
  const s4 = score(4, evidence);
  const s3 = score(3, evidence);
  // 3/4 needs clear, repeated evidence: default to 4/4.
  const three = J >= 7 && s3.s > 0.3 && s3.s > 1.5 * Math.max(0.05, s4.s);
  const M = three ? 3 : 4;
  const o = score(M, withStart).o;
  let downbeat = o;
  while (downbeat + M < J) downbeat += M;
  return { beatsPerBar: M, downbeat, score3: s3.s, score4: s4.s, accents: withStart.map((v) => +v.toFixed(2)) };
}
