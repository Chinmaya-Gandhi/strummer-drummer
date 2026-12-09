import { SAMPLE_MANIFEST } from './sample-manifest';
import { synthVoice } from './synth';
import { VOICE_IDS, type VoiceId } from '../music/voices';

export interface Pick {
  buffer: AudioBuffer;
  /** Playback gain for the requested velocity (before the voice's mix gain). */
  gain: number;
}

/** Loudness for a velocity: soft notes fall off faster than linear, like a real drummer's touch. */
export const velocityCurve = (v: number) => Math.pow(Math.max(0, Math.min(1, v)), 1.6);

/**
 * The sample library: velocity layers and round robins per voice, with
 * synthesised stand-ins for anything that fails to load.
 */
export class SampleBank {
  private bytes = new Map<string, Promise<ArrayBuffer | null>>();
  private buffers = new Map<string, AudioBuffer>();
  private synth = new Map<VoiceId, AudioBuffer>();
  private rr = new Map<string, number>();
  private decoding = new Map<string, Promise<boolean>>();

  constructor(private readonly base: string) {}

  /** Start downloading every sample not yet downloaded (no AudioContext needed). */
  prefetch(): void {
    for (const v of VOICE_IDS) {
      for (const layer of SAMPLE_MANIFEST[v].layers) {
        for (const f of layer.files) {
          if (this.bytes.has(f) || this.buffers.has(f)) continue;
          this.bytes.set(
            f,
            fetch(this.base + f)
              .then((r) => (r.ok ? r.arrayBuffer() : null))
              .catch(() => null),
          );
        }
      }
    }
  }

  /**
   * Decodes each sample as soon as it arrives; until then its voice plays a
   * synthesised stand-in, so nothing waits on a slow connection. AudioBuffers
   * work in any later AudioContext, so this happens once.
   */
  load(ctx: BaseAudioContext): Promise<{ ok: number; failed: number }> {
    this.prefetch();
    const jobs = [...this.bytes.keys()].map((name) => this.decodeOne(ctx, name));
    return Promise.all(jobs).then((r) => ({ ok: r.filter(Boolean).length, failed: r.filter((x) => !x).length }));
  }

  private decodeOne(ctx: BaseAudioContext, name: string): Promise<boolean> {
    if (this.buffers.has(name)) return Promise.resolve(true);
    let job = this.decoding.get(name);
    if (!job) {
      job = (async () => {
        try {
          const data = await this.bytes.get(name);
          if (!data) {
            this.bytes.delete(name); // download it again next time
            return false;
          }
          this.buffers.set(name, await ctx.decodeAudioData(data.slice(0)));
          this.bytes.delete(name);
          return true;
        } catch {
          return false; // e.g. the context closed mid-way: keep the bytes, decode next time
        } finally {
          this.decoding.delete(name);
        }
      })();
      this.decoding.set(name, job);
    }
    return job;
  }

  private synthBuffer(voice: VoiceId, sampleRate: number): AudioBuffer {
    let b = this.synth.get(voice);
    if (!b) {
      const data = synthVoice(voice, sampleRate);
      b = new AudioBuffer({ length: data.length, numberOfChannels: 1, sampleRate });
      b.copyToChannel(data, 0);
      this.synth.set(voice, b);
    }
    return b;
  }

  pick(voice: VoiceId, vel: number, sampleRate: number): Pick {
    const layers = SAMPLE_MANIFEST[voice].layers;
    const li = Math.max(0, layers.findIndex((l) => vel <= l.maxVel + 1e-6));
    const layer = layers[li] ?? layers[layers.length - 1];
    const key = `${voice}:${li}`;
    const loaded = layer.files.filter((f) => this.buffers.has(f));
    if (!loaded.length) return { buffer: this.synthBuffer(voice, sampleRate), gain: 0.8 * velocityCurve(vel) };
    const n = (this.rr.get(key) ?? Math.floor(Math.random() * loaded.length)) + 1;
    this.rr.set(key, n);
    const buffer = this.buffers.get(loaded[n % loaded.length])!;
    return { buffer, gain: Math.min(4, velocityCurve(vel) / Math.max(0.05, layer.level)) };
  }
}
