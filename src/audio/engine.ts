import type { AnalyzerEvent, AnalyzerMode } from '../dsp/analyzer';
import type { Onset } from '../dsp/features';
import { median } from '../app/follow';
import type { RecFormat, RecordedTrack, RecTracks } from './mixdown';
import { SampleBank } from './samples';
import { Scheduler } from './scheduler';
import type { AnalysisCommand } from '../workers/analysis.worker';
import type { EncoderCommand, EncoderReply } from '../workers/encoder.worker';

export type MicErrorKind = 'insecure' | 'unsupported' | 'denied' | 'notfound' | 'busy' | 'other';

export class MicError extends Error {
  constructor(
    readonly kind: MicErrorKind,
    message: string,
  ) {
    super(message);
  }
}

const BASE = import.meta.env.BASE_URL;
/** Recording length limits, in seconds. */
const MAX_SEC: Record<RecFormat, number> = { mp3: 30 * 60, wav: 12 * 60 };
/** Drum level in the recording, relative to the drum bus. */
const REC_DRUM_GAIN = 0.75;

function toMicError(err: unknown): MicError {
  const name = (err as { name?: string })?.name ?? '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return new MicError('denied', 'Microphone access was blocked.');
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return new MicError('notfound', 'No microphone was found.');
  if (name === 'NotReadableError' || name === 'AbortError') return new MicError('busy', 'The microphone is busy in another app.');
  return new MicError('other', String((err as Error)?.message ?? err));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Owns the audio: microphone, AudioContext, the tap worklet and the three
 * workers (timer, analysis, recorder), the drum bus and the sample bank.
 */
export class AudioEngine {
  readonly bank = new SampleBank(`${BASE}samples/`);
  private readonly timer = new Worker(new URL('../workers/timer.worker.ts', import.meta.url), { type: 'module' });
  private readonly analysis = new Worker(new URL('../workers/analysis.worker.ts', import.meta.url), { type: 'module' });
  private readonly encoder = new Worker(new URL('../workers/encoder.worker.ts', import.meta.url), { type: 'module' });
  ctx: AudioContext | null = null;
  scheduler: Scheduler | null = null;
  private stream: MediaStream | null = null;
  private tap: AudioWorkletNode | null = null;
  private volumeNode: GainNode | null = null;
  private nodes: AudioNode[] = [];
  private inputLatency = 0.012;
  private encoderWait: ((r: EncoderReply) => void) | null = null;
  private listeners = new Set<(events: AnalyzerEvent[]) => void>();
  recording = false;
  /** Resolves when every drum sample has loaded or failed (playing never waits for it). */
  samplesReady: Promise<{ ok: number; failed: number }> = Promise.resolve({ ok: 0, failed: 0 });
  onRecordingFull: () => void = () => {};
  /** The microphone was unplugged or taken by another app. */
  onMicLost: () => void = () => {};

  constructor() {
    this.analysis.onmessage = (e: MessageEvent<{ type: 'events'; events: AnalyzerEvent[] }>) => {
      for (const l of this.listeners) l(e.data.events);
    };
    this.encoder.onmessage = (e: MessageEvent<EncoderReply>) => {
      if (e.data.type === 'full') {
        this.onRecordingFull();
        return;
      }
      const w = this.encoderWait;
      this.encoderWait = null;
      w?.(e.data);
    };
    // Download the drum samples early, but on a first visit let the offline
    // cache fetch them first and read them from there, instead of downloading
    // everything twice. Start fetches whatever is still missing.
    const sw = navigator.serviceWorker;
    if (!sw || sw.controller) this.bank.prefetch();
    else sw.addEventListener('controllerchange', () => this.bank.prefetch(), { once: true });
  }

  /** Subscribe to analyzer events; returns an unsubscribe function. */
  listen(fn: (events: AnalyzerEvent[]) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Whether the microphone is on (the drum machine can play without it). */
  get hasMic(): boolean {
    return this.stream !== null;
  }

  get isOpen(): boolean {
    return !!this.ctx;
  }

  /** Opens the microphone and builds the audio graph. Call from a click or tap. */
  /** Opens the audio: with the microphone, or (withMic false) the drums alone. */
  async open(volume: number, withMic = true): Promise<void> {
    if (this.ctx) return;
    if (!window.isSecureContext) throw new MicError('insecure', 'The microphone needs a secure (https) page.');
    if ((withMic && !navigator.mediaDevices?.getUserMedia) || typeof AudioWorkletNode === 'undefined') {
      throw new MicError('unsupported', 'This browser cannot record audio here.');
    }
    // iOS 17+: keep playback on the loudspeaker while the microphone is on.
    const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
    try {
      if (session) session.type = 'play-and-record';
    } catch {
      /* not supported */
    }
    let stream: MediaStream | null = null;
    if (withMic) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          video: false,
        });
      } catch (err) {
        throw toMicError(err);
      }
    }
    // Made after the microphone opens: iOS settles its sample rate then.
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    try {
      await ctx.resume();
      await ctx.audioWorklet.addModule(`${BASE}worklets/tap-processor.js`);
    } catch (err) {
      stream?.getTracks().forEach((t) => t.stop());
      void ctx.close();
      throw new MicError('unsupported', `Audio could not start: ${String((err as Error)?.message ?? err)}`);
    }
    const mic = stream ? new MediaStreamAudioSourceNode(ctx, { mediaStream: stream }) : null;
    // Debug (?echo=150 or ?echo=150,-6): the speaker fed back into the
    // microphone, late and thin like a phone's, to test with a fake microphone.
    const sim = /[?&]echo=(\d+(?:\.\d+)?)(?:,(-?\d+(?:\.\d+)?))?/.exec(location.search);
    const simEcho = sim ? { delayMs: Number(sim[1]), gainDb: Number(sim[2] ?? 0) } : undefined;
    const tap = new AudioWorkletNode(ctx, 'tap-processor', {
      numberOfInputs: 3,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 2,
      channelCountMode: 'explicit',
      processorOptions: { blockFrames: 512, simEcho },
    });
    // The tap makes no sound, but must be pulled by the destination to run everywhere.
    const silent = new GainNode(ctx, { gain: 0 });
    tap.connect(silent).connect(ctx.destination);
    mic?.connect(tap, 0, 0);
    const drumBus = new GainNode(ctx, { gain: 1 });
    drumBus.connect(tap, 0, 1);
    const vol = new GainNode(ctx, { gain: volume });
    const limiter = new DynamicsCompressorNode(ctx, { threshold: -3, knee: 1, ratio: 16, attack: 0.002, release: 0.15 });
    drumBus.connect(vol).connect(limiter).connect(ctx.destination);
    // What the speaker plays, so that it can be taken out of what the microphone hears.
    limiter.connect(tap, 0, 2);

    // Worklet -> analysis (which cleans the microphone) -> recorder.
    const a = new MessageChannel();
    const r = new MessageChannel();
    tap.port.postMessage({ type: 'port', analysis: a.port1 }, [a.port1]);
    this.analysis.postMessage({ type: 'init', sampleRate: ctx.sampleRate, port: a.port2, recorder: r.port1 } satisfies AnalysisCommand, [
      a.port2,
      r.port1,
    ]);
    this.encoder.postMessage({ type: 'port', port: r.port2 } satisfies EncoderCommand, [r.port2]);

    const track = stream?.getAudioTracks()[0];
    const lat = (track?.getSettings() as (MediaTrackSettings & { latency?: number }) | undefined)?.latency;
    if (typeof lat === 'number' && lat > 0 && lat < 0.3) this.inputLatency = lat;
    track?.addEventListener('ended', () => this.onMicLost());

    this.ctx = ctx;
    this.stream = stream;
    this.tap = tap;
    this.volumeNode = vol;
    this.nodes = [...(mic ? [mic] : []), tap, silent, drumBus, vol, limiter];
    this.scheduler = new Scheduler(ctx, this.bank, drumBus, this.timer);
    this.samplesReady = this.bank.load(ctx);
    this.echoHint(this.estimateLatency());
  }

  /** The speaker-to-microphone delay in use (seconds): where to look for the drums coming back until it is measured. */
  echoHint(sec: number): void {
    this.analysis.postMessage({ type: 'echoHint', delay: sec } satisfies AnalysisCommand);
  }

  /** Releases the microphone and the audio context. */
  async close(): Promise<void> {
    this.setMode('idle');
    this.scheduler?.dispose();
    this.scheduler = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    for (const n of this.nodes) n.disconnect();
    this.nodes = [];
    this.tap = null;
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx) await ctx.close().catch(() => {});
  }

  /** `from`: onsets before this context time are not heard. */
  setMode(mode: AnalyzerMode, from?: number): void {
    this.analysis.postMessage({ type: 'mode', mode, from } satisfies AnalysisCommand);
  }

  /** Tells the listener the player came in at `time`, on a beep it skipped. */
  startedAt(time: number): void {
    this.analysis.postMessage({ type: 'startedAt', time } satisfies AnalysisCommand);
  }

  /**
   * A short count-in beep at context time `t`. It goes out with the drums'
   * volume but not into the recording.
   */
  beep(t: number, freq: number, gain: number, decay = 0.03): void {
    const ctx = this.ctx;
    const out = this.volumeNode;
    if (!ctx || !out) return;
    // A soft second partial makes it ring like a bell rather than a buzzer.
    const wave = new PeriodicWave(ctx, { real: [0, 0, 0], imag: [0, 1, 0.3] });
    const osc = new OscillatorNode(ctx, { type: 'custom', periodicWave: wave, frequency: freq });
    const env = new GainNode(ctx, { gain: 0 });
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(gain, t + 0.004);
    // Gone within about 0.25 s, so a strum on the last beep still rings clear of it.
    env.gain.setTargetAtTime(0, t + 0.004, decay);
    osc.connect(env).connect(out);
    osc.start(t);
    osc.stop(t + 0.3);
    osc.onended = () => env.disconnect();
  }

  setVolume(v: number): void {
    if (this.ctx && this.volumeNode) this.volumeNode.gain.setTargetAtTime(v, this.ctx.currentTime, 0.03);
  }

  /** Best guess of the round-trip delay when it hasn't been measured. */
  estimateLatency(): number {
    const ctx = this.ctx;
    if (!ctx) return 0.05;
    const out = (ctx.baseLatency || 0) + (ctx.outputLatency || 0.025);
    return Math.min(0.5, Math.max(0.01, out + this.inputLatency));
  }

  /** The context time of the sound reaching the speaker right now. */
  heardTime(): number {
    const ctx = this.ctx;
    if (!ctx) return 0;
    const ts = ctx.getOutputTimestamp?.();
    if (ts && ts.contextTime && ts.performanceTime) {
      return ts.contextTime + (performance.now() - ts.performanceTime) / 1000;
    }
    return ctx.currentTime - (ctx.baseLatency || 0) - (ctx.outputLatency || 0);
  }

  // ---- Recording ----

  /** `fromTime`: keep nothing from before this context time. */
  startRecording(o: { format: RecFormat; tracks: RecTracks; delaySec: number; fromTime?: number }): void {
    const ctx = this.ctx;
    if (!ctx || !this.tap) return;
    const sr = ctx.sampleRate;
    this.encoder.postMessage({
      type: 'start',
      format: o.format,
      opts: {
        sampleRate: sr,
        tracks: o.tracks,
        delayFrames: Math.round(o.delaySec * sr),
        drumGain: REC_DRUM_GAIN,
        maxFrames: Math.round(MAX_SEC[o.format] * sr),
        fromFrame: o.fromTime === undefined ? undefined : Math.round(o.fromTime * sr),
      },
    } satisfies EncoderCommand);
    this.tap.port.postMessage({ type: 'record', on: true });
    this.recording = true;
  }

  /** Starts the kept recording at `startTime` (context seconds) with the guitar level known. */
  commitRecording(startTime: number, guitarGain: number): void {
    if (!this.ctx) return;
    this.encoder.postMessage({ type: 'commit', startFrame: Math.round(startTime * this.ctx.sampleRate), guitarGain } satisfies EncoderCommand);
  }

  setRecordingDelay(sec: number): void {
    if (!this.ctx) return;
    this.encoder.postMessage({ type: 'delay', frames: Math.round(sec * this.ctx.sampleRate) } satisfies EncoderCommand);
  }

  /** Leaves what the microphone hears from context time `time` on out of the recording. */
  pauseRecording(time: number): void {
    if (!this.ctx || !this.recording) return;
    this.encoder.postMessage({ type: 'pause', frame: Math.round(time * this.ctx.sampleRate) } satisfies EncoderCommand);
  }

  /** Records again from context time `time` on. */
  resumeRecording(time: number): void {
    if (!this.ctx || !this.recording) return;
    this.encoder.postMessage({ type: 'resume', frame: Math.round(time * this.ctx.sampleRate) } satisfies EncoderCommand);
  }

  async stopRecording(): Promise<{ tracks: RecordedTrack[]; full: boolean }> {
    if (!this.recording) return { tracks: [], full: false };
    this.recording = false;
    const done = new Promise<EncoderReply>((resolve) => (this.encoderWait = resolve));
    this.tap?.port.postMessage({ type: 'record', on: false });
    this.encoder.postMessage({ type: 'finish' } satisfies EncoderCommand);
    const reply = await done;
    if (reply.type === 'error') throw new Error(reply.message);
    if (reply.type !== 'done') return { tracks: [], full: false };
    return { tracks: reply.tracks, full: reply.full };
  }

  // ---- Latency measurement ----

  /**
   * Plays clicks through the speaker and listens for them. Returns the round-trip
   * delay in seconds, or null if the clicks couldn't be heard clearly.
   */
  async measureLatency(): Promise<number | null> {
    const ctx = this.ctx;
    if (!ctx) return null;
    const onsets: Onset[] = [];
    const off = this.listen((evs) => {
      for (const e of evs) if (e.type === 'onset') onsets.push(e.onset);
    });
    this.setMode('calibrate');
    const n = Math.round(0.03 * ctx.sampleRate);
    const click = new AudioBuffer({ length: n, numberOfChannels: 1, sampleRate: ctx.sampleRate });
    const d = click.getChannelData(0);
    for (let i = 0; i < n; i++) {
      const t = i / ctx.sampleRate;
      d[i] = (Math.random() * 2 - 1) * Math.exp(-t / 0.004) * 0.8 + Math.sin(2 * Math.PI * 1500 * t) * Math.exp(-t / 0.01) * 0.4;
    }
    const t0 = ctx.currentTime + 0.4;
    const times = Array.from({ length: 8 }, (_, i) => t0 + i * 0.5 + (i % 3) * 0.04);
    for (const t of times) {
      const s = new AudioBufferSourceNode(ctx, { buffer: click });
      s.connect(ctx.destination);
      s.start(t);
    }
    await sleep((times[times.length - 1] - ctx.currentTime + 0.8) * 1000);
    this.setMode('idle');
    off();
    const diffs: number[] = [];
    for (const t of times) {
      let best: Onset | null = null;
      for (const o of onsets) if (o.time > t + 0.003 && o.time < t + 0.4 && (!best || o.strength > best.strength)) best = o;
      if (best) diffs.push(best.time - t);
    }
    if (diffs.length < 5) return null;
    const m = median(diffs);
    const spread = median(diffs.map((x) => Math.abs(x - m)));
    return spread < 0.012 ? m : null;
  }
}
