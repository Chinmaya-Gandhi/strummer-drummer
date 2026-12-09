import type { Drummer, Hit } from '../music/groove';
import { CHOKES, VOICE_IDS, VOICE_MIX, type VoiceId } from '../music/voices';
import type { GrooveClock } from './clock';
import type { SampleBank } from './samples';

export interface StepInfo {
  bar: number;
  step: number;
  beat: number;
  stepsPerBeat: number;
  beatsPerBar: number;
  /** When the step plays (context time). */
  time: number;
  /** Where the step sits in the guitar's timeline. */
  gridTime: number;
  period: number;
  hits: Hit[];
  ending: boolean;
}

interface Playing {
  src: AudioBufferSourceNode;
  gain: GainNode;
  voice: VoiceId;
  start: number;
  end: number;
}

/** How far ahead hits are handed to the audio thread. */
const LOOKAHEAD = 0.16;

/**
 * Turns the drummer's steps into sound: asks the drummer for each step a
 * little ahead of time and schedules the samples so that they are heard on the
 * guitar's beat (grid time minus the round-trip delay).
 */
export class Scheduler {
  private readonly panners: Map<VoiceId, StereoPannerNode>;
  private active: Playing[] = [];
  private drummer: Drummer | null = null;
  private clock: GrooveClock | null = null;
  /** Round-trip delay: speaker to ear to guitar to microphone, in seconds. */
  rt = 0.05;
  running = false;
  onStep: (s: StepInfo) => void = () => {};
  /** At each bar line, before its hits are asked for. */
  onBar: (bar: number, gridTime: number) => void = () => {};
  onEnded: (lastTime: number) => void = () => {};

  constructor(
    private readonly ctx: AudioContext,
    private readonly bank: SampleBank,
    out: AudioNode,
    private readonly timer: Worker,
  ) {
    this.panners = new Map(
      VOICE_IDS.map((v) => {
        const p = new StereoPannerNode(ctx, { pan: VOICE_MIX[v].pan });
        p.connect(out);
        return [v, p] as const;
      }),
    );
    timer.addEventListener('message', this.onTick);
  }

  private readonly onTick = () => this.tick();

  get currentClock(): GrooveClock | null {
    return this.clock;
  }

  start(drummer: Drummer, clock: GrooveClock): void {
    this.stop(0.02);
    this.drummer = drummer;
    this.clock = clock;
    this.running = true;
    // Starting mid-bar (the pickup): the bar still needs its plan.
    if (clock.step !== 0) {
      drummer.startBar(clock.bar);
      clock.beginBar(drummer.stepsPerBeat, drummer.beatsPerBar);
    }
    this.timer.postMessage('start');
    this.tick();
  }

  /** Stops the groove; ringing sounds fade out over `fade` seconds. */
  stop(fade = 0.08): void {
    this.running = false;
    this.timer.postMessage('stop');
    const now = this.ctx.currentTime;
    for (const v of this.active) {
      try {
        if (v.start > now + 0.003) {
          v.src.stop();
        } else {
          v.gain.gain.cancelScheduledValues(now);
          v.gain.gain.setTargetAtTime(0, now, fade / 3);
          v.src.stop(now + fade + 0.05);
        }
      } catch {
        /* already stopped */
      }
    }
    this.active = [];
  }

  dispose(): void {
    this.stop(0.01);
    this.timer.removeEventListener('message', this.onTick);
    for (const p of this.panners.values()) p.disconnect();
  }

  tick(): void {
    const d = this.drummer;
    const c = this.clock;
    if (!this.running || !d || !c) return;
    const now = this.ctx.currentTime;
    this.active = this.active.filter((v) => v.end > now);
    let guard = 0;
    while (c.time - this.rt < now + LOOKAHEAD && guard++ < 512) {
      if (c.step === 0) {
        this.onBar(c.bar, c.time);
        d.startBar(c.bar);
        c.beginBar(d.stepsPerBeat, d.beatsPerBar);
      }
      const ending = d.inEnding;
      const hits = d.hits(c.bar, c.step, c.period);
      const t0 = c.time - this.rt;
      for (const h of hits) this.play(h, t0 + h.offset, now);
      this.onStep({
        bar: c.bar,
        step: c.step,
        beat: c.beat,
        stepsPerBeat: c.spb,
        beatsPerBar: c.bpb,
        time: t0,
        gridTime: c.time,
        period: c.period,
        hits,
        ending,
      });
      c.advance();
      if (d.ended) {
        this.running = false;
        this.timer.postMessage('stop');
        this.onEnded(t0);
        return;
      }
    }
  }

  private play(h: Hit, t: number, now: number): void {
    // Too late to be in time: better silent than wrong.
    if (t < now - 0.025) return;
    const when = Math.max(t, now);
    const { buffer, gain } = this.bank.pick(h.voice, h.vel, this.ctx.sampleRate);
    const rate = 1 + (Math.random() - 0.5) * 0.012;
    const src = new AudioBufferSourceNode(this.ctx, { buffer, playbackRate: rate });
    const g = new GainNode(this.ctx, { gain: gain * VOICE_MIX[h.voice].gain });
    src.connect(g).connect(this.panners.get(h.voice)!);
    src.onended = () => g.disconnect();
    src.start(when);
    const chokes = CHOKES[h.voice];
    if (chokes) {
      for (const v of this.active) {
        if (chokes.includes(v.voice) && v.start < when && v.end > when) {
          v.gain.gain.setTargetAtTime(0, when, 0.012);
          v.src.stop(when + 0.1);
          v.end = when + 0.1;
        }
      }
    }
    this.active.push({ src, gain: g, voice: h.voice, start: when, end: when + buffer.duration / rate });
  }
}
