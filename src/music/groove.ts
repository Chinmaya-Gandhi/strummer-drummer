import { STYLES, type Layer, type StyleDef } from './styles';
import type { InstrumentId, Intensity, StyleId } from './types';
import { VOICE_MIX, type VoiceId } from './voices';

/** One drum hit to schedule. */
export interface Hit {
  voice: VoiceId;
  /** 0..1 */
  vel: number;
  /** Micro-timing relative to the grid step, in seconds (swing, feel, humanising). */
  offset: number;
}

interface Step {
  vel: number;
  prob: number;
}

interface ParsedLayer {
  v: VoiceId;
  steps: (Step | null)[];
  min: number;
  max: number;
}

const CHARS: Record<string, Step> = {
  X: { vel: 1, prob: 1 },
  x: { vel: 0.8, prob: 1 },
  o: { vel: 0.6, prob: 1 },
  g: { vel: 0.35, prob: 1 },
  '?': { vel: 0.6, prob: 0.5 },
};

export function parsePattern(p: string): (Step | null)[] {
  const out: (Step | null)[] = [];
  for (const ch of p) {
    if (ch === ' ' || ch === '|') continue;
    if (ch === '.') out.push(null);
    else if (CHARS[ch]) out.push(CHARS[ch]);
    else throw new Error(`Unknown pattern character "${ch}" in "${p}"`);
  }
  return out;
}

const parseLayers = (layers: Layer[]): ParsedLayer[] =>
  layers.map((l) => ({ v: l.v, steps: parsePattern(l.p), min: l.min ?? 1, max: l.max ?? 3 }));

const SOFTER: Record<string, string> = { X: 'x', x: 'o', o: 'g', g: 'g', '?': 'g', '.': '.', ' ': ' ', '|': '|' };
const soften = (p: string, times: number) => {
  let s = p;
  for (let i = 0; i < times; i++) s = [...s].map((c) => SOFTER[c] ?? c).join('');
  return s;
};

/** Translates a drum-kit part to cajón or bongos, the way a hand drummer would. */
export function deriveHandPart(kit: Layer[], inst: 'bongos' | 'cajon'): Layer[] {
  const out: Layer[] = [];
  const cajon = inst === 'cajon';
  for (const l of kit) {
    const add = (v: VoiceId, p = l.p) => out.push({ ...l, v, p });
    switch (l.v) {
      case 'kick':
        add(cajon ? 'cajonBass' : 'bongoLo');
        break;
      case 'snare':
      case 'clap':
        add(cajon ? 'cajonSlap' : 'bongoHi');
        break;
      case 'rim':
        add(cajon ? 'cajonSlap' : 'bongoMute', soften(l.p, 1));
        break;
      case 'hatC':
      case 'ride':
        add(cajon ? 'cajonTap' : 'bongoMute', soften(l.p, cajon ? 2 : 1));
        break;
      case 'hatO':
        add(cajon ? 'cajonTap' : 'bongoHi', soften(l.p, 1));
        break;
      default:
        // Toms, cymbals and bells stay with the kit.
        break;
    }
  }
  return out;
}

export function mainPart(style: StyleDef, inst: InstrumentId): Layer[] {
  if (inst === 'kit') return style.kit;
  return (inst === 'cajon' ? style.cajon : style.bongos) ?? deriveHandPart(style.kit, inst);
}

interface FillDef {
  beats: 1 | 2;
  layers: { v: VoiceId; p: string }[];
}

/** Fills that end a phrase, per instrument and grid (steps per beat). */
const FILLS: Record<InstrumentId, Record<3 | 4, FillDef[]>> = {
  kit: {
    4: [
      { beats: 1, layers: [{ v: 'snare', p: 'oxxX' }] },
      { beats: 1, layers: [{ v: 'snare', p: 'xx..' }, { v: 'tomHi', p: '..x.' }, { v: 'tomLo', p: '...X' }] },
      { beats: 1, layers: [{ v: 'tomHi', p: 'xx..' }, { v: 'tomLo', p: '..xX' }, { v: 'kick', p: 'x...' }] },
      {
        beats: 2,
        layers: [
          { v: 'snare', p: 'xoxx ....' },
          { v: 'tomHi', p: '.... xx..' },
          { v: 'tomLo', p: '.... ..xX' },
          { v: 'kick', p: 'x... x...' },
        ],
      },
      { beats: 2, layers: [{ v: 'snare', p: 'gogx gxxX' }, { v: 'kick', p: 'x... ....' }] },
    ],
    3: [
      { beats: 1, layers: [{ v: 'snare', p: 'xxX' }] },
      { beats: 1, layers: [{ v: 'tomHi', p: 'xx.' }, { v: 'tomLo', p: '..X' }] },
      {
        beats: 2,
        layers: [
          { v: 'snare', p: 'xox ...' },
          { v: 'tomHi', p: '... xx.' },
          { v: 'tomLo', p: '... ..X' },
          { v: 'kick', p: 'x.. x..' },
        ],
      },
    ],
  },
  bongos: {
    4: [
      { beats: 1, layers: [{ v: 'bongoHi', p: 'x.x.' }, { v: 'bongoLo', p: '.x.X' }] },
      { beats: 1, layers: [{ v: 'bongoHi', p: 'oxxX' }] },
      { beats: 2, layers: [{ v: 'bongoHi', p: 'x.x. xx..' }, { v: 'bongoLo', p: '.x.x ..xX' }] },
    ],
    3: [
      { beats: 1, layers: [{ v: 'bongoHi', p: 'xx.' }, { v: 'bongoLo', p: '..X' }] },
      { beats: 2, layers: [{ v: 'bongoHi', p: 'x.x x..' }, { v: 'bongoLo', p: '.x. .xX' }] },
    ],
  },
  cajon: {
    4: [
      { beats: 1, layers: [{ v: 'cajonSlap', p: 'oxxX' }] },
      { beats: 1, layers: [{ v: 'cajonSlap', p: 'x.x.' }, { v: 'cajonBass', p: '.x.X' }] },
      { beats: 2, layers: [{ v: 'cajonSlap', p: 'xxx. xxX.' }, { v: 'cajonBass', p: '...x ...X' }] },
    ],
    3: [
      { beats: 1, layers: [{ v: 'cajonSlap', p: 'xxX' }] },
      { beats: 2, layers: [{ v: 'cajonSlap', p: 'xx. xxX' }, { v: 'cajonBass', p: '..x ...' }] },
    ],
  },
};

/**
 * A whole bar that builds up to a big finish: the snare on 8ths, then on every
 * step, then down the toms into the last hit. Hand drums do the same between
 * their high and low strokes. Louder all the way.
 */
export function buildUp(inst: InstrumentId, spb: number, bpb: number): ParsedLayer[] {
  const n = spb * bpb;
  const kit = inst === 'kit';
  const [hi, top, lo]: VoiceId[] = kit
    ? ['snare', 'tomHi', 'tomLo']
    : inst === 'cajon'
      ? ['cajonSlap', 'cajonSlap', 'cajonBass']
      : ['bongoHi', 'bongoHi', 'bongoLo'];
  const lanes = new Map<VoiceId, (Step | null)[]>();
  const put = (v: VoiceId, i: number, vel: number) => {
    if (!lanes.has(v)) lanes.set(v, new Array<Step | null>(n).fill(null));
    lanes.get(v)![i] = { vel: Math.min(1, vel), prob: 1 };
  };
  // The "and" of the beat; on a triplet grid, its last third.
  const and = spb === 3 ? 2 : spb / 2;
  for (let i = 0; i < n; i++) {
    const beat = Math.floor(i / spb);
    const pos = i % spb;
    const vel = 0.45 + (0.55 * i) / Math.max(1, n - 1);
    if (beat === bpb - 1) put(pos < spb / 2 ? top : lo, i, vel);
    else if (beat === bpb - 2) put(hi, i, vel);
    else if (pos === 0 || pos === and) put(hi, i, vel);
    if (pos === 0 && beat < bpb - 1) put(kit ? 'kick' : lo, i, 0.8);
  }
  return [...lanes].map(([v, steps]) => ({ v, steps, min: 1, max: 3 }));
}

/** Percussion that keeps going through fills (a shaker player doesn't stop). */
const KEEPS_PLAYING: VoiceId[] = ['shaker'];
/** Within one hand drum, strokes that cover a quieter tap on the same step. */
const COVERS: Partial<Record<VoiceId, VoiceId>> = {
  cajonBass: 'cajonTap',
  cajonSlap: 'cajonTap',
  bongoHi: 'bongoMute',
  bongoLo: 'bongoMute',
};

export interface DrummerConfig {
  style: StyleId;
  instrument: InstrumentId;
  intensity: Intensity;
  percussion: boolean;
  /** Extra 8th-note swing heard in the guitar (0..1). */
  swing?: number;
}

interface BarPlan {
  fill: { layers: ParsedLayer[]; start: number } | null;
  crash: boolean;
  ending: boolean;
  pickup: boolean;
  /** A bar of a big finish before its build-up: the groove, one notch up. */
  lift: boolean;
  /** A big finish's last hit, on this bar's "1". */
  finalHit: boolean;
}

const NO_PLAN: BarPlan = { fill: null, crash: false, ending: false, pickup: false, lift: false, finalHit: false };

const INTENSITY_VEL: Record<Intensity, number> = { 1: 0.82, 2: 1, 3: 1.08 };

/**
 * The virtual drummer: turns a style into hits, step by step, with phrase-aware
 * fills, crashes, endings and a human touch.
 */
export class Drummer {
  private cfg: DrummerConfig;
  private pending: DrummerConfig | null = null;
  private style: StyleDef;
  private main: ParsedLayer[] = [];
  private perc: ParsedLayer[] = [];
  private plan: BarPlan = { ...NO_PLAN };
  private crashNext = true;
  private raiseFill = false;
  private endingRequested = false;
  /** A chorus: the groove one notch up, with a crash every four bars. */
  private chorusOn = false;
  /** A change of section on its way: where to, and in how many bar lines. */
  private chorusNext: { on: boolean; in: number } | null = null;
  /** The furthest step asked for in this bar. */
  private stepNow = -1;
  /** The bar whose "1" gets a big finish's last hit. */
  private finale: number | null = null;
  private barsPlayed = 0;
  ended = false;
  private readonly rand: () => number;

  constructor(cfg: DrummerConfig, rand: () => number = Math.random) {
    this.cfg = { ...cfg };
    this.style = STYLES[cfg.style];
    this.rand = rand;
    this.rebuild();
  }

  get config(): DrummerConfig {
    return { ...(this.pending ?? this.cfg) };
  }
  get styleDef(): StyleDef {
    return this.style;
  }
  get beatsPerBar(): number {
    return this.style.beatsPerBar;
  }
  get stepsPerBeat(): number {
    return this.style.stepsPerBeat;
  }
  get stepsPerBar(): number {
    return this.style.beatsPerBar * this.style.stepsPerBeat;
  }

  /** Changes take effect at the next bar line, like a real drummer. */
  configure(next: Partial<DrummerConfig>): void {
    const base = this.pending ?? this.cfg;
    const merged = { ...base, ...next };
    if (merged.intensity > base.intensity) this.raiseFill = true;
    this.pending = merged;
  }

  /** Play an ending on the next "1", then stop. */
  requestEnding(): void {
    this.endingRequested = true;
  }

  /** The player carried on after all: forget a requested ending that hasn't started. */
  cancelEnding(): void {
    this.endingRequested = false;
  }

  /** An ending was asked for and has not started yet. */
  get endingPending(): boolean {
    return this.endingRequested;
  }

  /** The current bar is the ending bar, or a big finish's last hit. */
  get inEnding(): boolean {
    return this.plan.ending || this.plan.finalHit;
  }

  /**
   * A big finish: the groove lifts until the bar before `hitBar`, that bar
   * builds up, and one big hit lands on the "1" of `hitBar`. Then the drums stop.
   */
  endAt(hitBar: number): void {
    this.finale = hitBar;
    this.endingRequested = false;
    this.crashNext = true;
  }

  /** Back to the groove, unless the last hit has been played. Says whether it could. */
  cancelFinale(): boolean {
    if (this.finale === null || this.plan.finalHit) return false;
    this.finale = null;
    this.crashNext = true;
    return true;
  }

  /** The bar of a planned big finish's last hit. */
  get finaleBar(): number | null {
    return this.finale;
  }

  /** Where the song is heading: a chorus, or the verse. */
  get chorus(): boolean {
    return this.chorusNext ? this.chorusNext.on : this.chorusOn;
  }

  /**
   * Into a chorus (the groove a notch up, with a crash every four bars) or
   * back to the verse. Like a band's drummer it fills into the change and
   * crashes on the next "1". When this bar is too far gone for a fill, the
   * change waits a bar.
   */
  setChorus(on: boolean): void {
    if (on === this.chorus) return;
    if (on === this.chorusOn) {
      // Changed back before it happened.
      this.chorusNext = null;
      return;
    }
    const p = this.plan;
    const groove = !p.pickup && !p.ending && !p.finalHit && !p.lift && this.finale === null && !this.ended;
    if (groove && !p.fill && this.stepNow < this.stepsPerBar - this.stepsPerBeat) {
      this.plan = { ...p, fill: this.fillOf(1) };
      this.chorusNext = { on, in: 1 };
    } else if (groove && p.fill && this.stepNow < p.fill.start) {
      this.chorusNext = { on, in: 1 };
    } else this.chorusNext = { on, in: 2 };
  }

  /** After a pause: in again on the next "1" with a crash, with nothing planned. */
  restart(): void {
    this.ended = false;
    this.finale = null;
    this.endingRequested = false;
    this.crashNext = true;
    this.plan = { ...NO_PLAN };
    if (this.chorusNext) {
      this.chorusOn = this.chorusNext.on;
      this.chorusNext = null;
    }
  }

  private rebuild(): void {
    this.style = STYLES[this.cfg.style];
    this.main = parseLayers(mainPart(this.style, this.cfg.instrument));
    this.perc = this.cfg.percussion ? parseLayers(this.style.perc) : [];
  }

  /**
   * Call at the start of each bar (step 0) before asking for its hits.
   * `bar` < 0 is the pickup bar before the drums come in.
   */
  startBar(bar: number): void {
    if (this.pending) {
      const gridChanged =
        STYLES[this.pending.style].stepsPerBeat !== this.style.stepsPerBeat ||
        STYLES[this.pending.style].beatsPerBar !== this.style.beatsPerBar;
      this.cfg = this.pending;
      this.pending = null;
      this.rebuild();
      if (gridChanged) this.crashNext = true;
    }
    this.stepNow = -1;
    // A chorus or a verse on its way: this bar fills into it, or it starts here with a crash.
    let leadIn = false;
    if (this.chorusNext && bar >= 0) {
      if (--this.chorusNext.in <= 0) {
        this.chorusOn = this.chorusNext.on;
        this.chorusNext = null;
        this.crashNext = true;
      } else leadIn = true;
    }
    const spb = this.stepsPerBeat;
    const pick = (beats: 1 | 2) => this.fillOf(beats);

    const plan: BarPlan = { ...NO_PLAN, pickup: bar < 0 };
    if (bar < 0) {
      plan.fill = pick(1);
      this.crashNext = true;
      this.plan = plan;
      return;
    }
    if (this.finale !== null) {
      const left = this.finale - bar;
      if (left <= 0) plan.finalHit = true;
      else {
        plan.crash = this.crashNext;
        this.crashNext = false;
        if (left === 1) plan.fill = { layers: buildUp(this.cfg.instrument, spb, this.beatsPerBar), start: 0 };
        else plan.lift = true;
        this.barsPlayed++;
      }
      this.plan = plan;
      return;
    }
    if (this.endingRequested) {
      plan.ending = true;
      this.endingRequested = false;
      this.plan = plan;
      return;
    }
    const pos = this.barsPlayed % 8;
    // A chorus crashes at the top of every four bars.
    plan.crash = this.crashNext || (this.chorusOn && pos % 4 === 0);
    this.crashNext = false;
    const level = this.lifted(this.cfg.intensity);
    if (this.raiseFill || leadIn) {
      plan.fill = pick(leadIn && level === 3 ? 2 : 1);
      this.raiseFill = false;
    } else if (pos === 7) {
      if (level > 1 || this.rand() < 0.6) plan.fill = pick(level === 3 && this.rand() < 0.7 ? 2 : 1);
    } else if (pos === 3 && level >= 2 && this.rand() < 0.35) {
      plan.fill = pick(1);
    }
    if (plan.fill && (level >= 2 || pos === 7)) this.crashNext = true;
    this.barsPlayed++;
    this.plan = plan;
  }

  /** Hits for `step` (0-based within the bar) of bar `bar`. */
  hits(bar: number, step: number, period: number): Hit[] {
    this.stepNow = Math.max(this.stepNow, step);
    if (this.ended) return [];
    const plan = this.plan;
    const raw: { voice: VoiceId; vel: number }[] = [];
    const level = this.level;
    const hand = this.cfg.instrument !== 'kit';

    if (plan.finalHit) {
      if (step === 0) {
        if (hand) {
          const [lo, hi] = this.cfg.instrument === 'cajon' ? (['cajonBass', 'cajonSlap'] as const) : (['bongoLo', 'bongoHi'] as const);
          raw.push({ voice: lo, vel: 1 }, { voice: hi, vel: 1 });
        } else raw.push({ voice: 'kick', vel: 1 }, { voice: 'crash', vel: 1 }, { voice: 'snare', vel: 1 }, { voice: 'tomLo', vel: 0.9 });
        if (this.cfg.percussion) raw.push({ voice: 'tambourine', vel: 0.8 });
      }
      // And then nothing: a full stop.
      this.ended = true;
      return this.finish(raw, step, period);
    }

    if (plan.ending) {
      if (step === 0) {
        if (hand) {
          const [lo, hi] = this.cfg.instrument === 'cajon' ? (['cajonBass', 'cajonSlap'] as const) : (['bongoLo', 'bongoHi'] as const);
          raw.push({ voice: lo, vel: 1 }, { voice: hi, vel: 0.9 });
        } else raw.push({ voice: 'kick', vel: 1 }, { voice: 'crash', vel: 1 });
        if (this.cfg.percussion) raw.push({ voice: 'tambourine', vel: 0.7 });
      }
      if (step === this.stepsPerBar - 1) this.ended = true;
      return this.finish(raw, step, period);
    }

    const inFill = plan.fill && step >= plan.fill.start;
    if (plan.pickup && !inFill) return [];

    if (inFill && plan.fill) {
      const i = step - plan.fill.start;
      for (const l of plan.fill.layers) {
        const s = l.steps[i];
        if (s && this.rand() < s.prob) raw.push({ voice: l.v, vel: s.vel });
      }
    } else {
      for (const l of this.main) {
        if (level < l.min || level > l.max) continue;
        const s = l.steps[(bar * this.stepsPerBar + step) % l.steps.length];
        if (s && this.rand() < s.prob) raw.push({ voice: l.v, vel: s.vel });
      }
    }
    if (!plan.pickup) {
      for (const l of this.perc) {
        if (level < l.min || level > l.max) continue;
        if (inFill && !KEEPS_PLAYING.includes(l.v)) continue;
        const s = l.steps[(bar * this.stepsPerBar + step) % l.steps.length];
        if (s && this.rand() < s.prob) raw.push({ voice: l.v, vel: s.vel });
      }
    }
    if (step === 0 && plan.crash) {
      if (hand) raw.push({ voice: this.cfg.instrument === 'cajon' ? 'cajonBass' : 'bongoLo', vel: 1 });
      else raw.push({ voice: 'crash', vel: level === 1 ? 0.7 : 0.95 }, { voice: 'kick', vel: 1 });
    }
    return this.finish(raw, step, period);
  }

  /** How hard to play: a big finish lifts the groove one notch. */
  private get level(): Intensity {
    return this.plan.lift ? (Math.min(3, this.cfg.intensity + 1) as Intensity) : this.lifted(this.cfg.intensity);
  }

  /** In a chorus the groove sits one notch up. */
  private lifted(i: Intensity): Intensity {
    return this.chorusOn ? (Math.min(3, i + 1) as Intensity) : i;
  }

  /** A fill over the last `beats` beats of the bar, for this instrument and grid. */
  private fillOf(beats: 1 | 2): { layers: ParsedLayer[]; start: number } {
    const spb = this.stepsPerBeat;
    const options = FILLS[this.cfg.instrument][spb as 3 | 4].filter((f) => f.beats === beats);
    const def = options[Math.floor(this.rand() * options.length)];
    return { layers: def.layers.map((l) => ({ v: l.v, steps: parsePattern(l.p), min: 1, max: 3 })), start: this.stepsPerBar - beats * spb };
  }

  private finish(raw: { voice: VoiceId; vel: number }[], step: number, period: number): Hit[] {
    // One stroke per voice per step (keep the loudest), and a bass/slap covers a tap.
    const byVoice = new Map<VoiceId, number>();
    for (const r of raw) byVoice.set(r.voice, Math.max(byVoice.get(r.voice) ?? 0, r.vel));
    for (const [loud, quiet] of Object.entries(COVERS) as [VoiceId, VoiceId][]) {
      if (byVoice.has(loud)) byVoice.delete(quiet);
    }
    const spb = this.stepsPerBeat;
    const pos = step % spb;
    const swing8 = Math.max(this.style.swing ?? 0, this.cfg.swing ?? 0);
    const swing16 = this.style.swing16 ?? 0;
    let gridOffset = 0;
    if (spb === 4) {
      if (pos === 2) gridOffset += (swing8 * period) / 6;
      if (pos === 3) gridOffset += (swing8 * period) / 12;
      if (pos === 1 || pos === 3) gridOffset += (swing16 * period) / 12;
    }
    const scale = INTENSITY_VEL[this.level];
    const out: Hit[] = [];
    for (const [voice, vel] of byVoice) {
      let offset = gridOffset;
      if (this.style.snareLateMs && pos === 0 && (voice === 'snare' || voice === 'rim' || voice === 'clap')) {
        offset += this.style.snareLateMs / 1000;
      }
      const tight = voice === 'kick' && step === 0;
      if (!tight) offset += (gauss(this.rand) * VOICE_MIX[voice].jitterMs) / 1000;
      const v = Math.max(0.05, Math.min(1, vel * scale * (1 + (this.rand() - 0.5) * 0.12)));
      out.push({ voice, vel: v, offset });
    }
    return out;
  }
}

function gauss(rand: () => number): number {
  let u = 0;
  while (u === 0) u = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand()) * 0.5;
}
