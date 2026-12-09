import { Mp3Encoder } from '@breezystack/lamejs';
import { Decimator, type TrackWriter } from './mixdown';

const FRAME = 1152;
/** Sample rates the MP3 encoder accepts. */
const MP3_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];

/** Streams audio into an MP3 (lamejs, LGPL) as it is recorded. */
export class Mp3Writer implements TrackWriter {
  readonly mime = 'audio/mpeg';
  readonly ext = 'mp3';
  readonly sampleRate: number;
  frames = 0;
  private readonly enc: Mp3Encoder;
  private readonly parts: Uint8Array[] = [];
  private readonly stage: Int16Array[];
  private fill = 0;
  private readonly decimators: Decimator[][];

  constructor(
    private readonly channels: 1 | 2,
    inputRate: number,
    kbps: number,
  ) {
    let rate = inputRate;
    let halvings = 0;
    while (rate > 48000 && halvings < 3) {
      rate /= 2;
      halvings++;
    }
    if (!MP3_RATES.includes(rate)) {
      throw new Error(`MP3 cannot be made at ${inputRate} Hz`);
    }
    this.sampleRate = rate;
    this.enc = new Mp3Encoder(channels, rate, kbps);
    this.stage = Array.from({ length: channels }, () => new Int16Array(FRAME * 8));
    this.decimators = Array.from({ length: channels }, () => Array.from({ length: halvings }, () => new Decimator()));
  }

  write(ch: Float32Array[], n: number): void {
    let data = ch.map((c) => c.subarray(0, n));
    for (let k = 0; k < (this.decimators[0]?.length ?? 0); k++) {
      data = data.map((c, i) => this.decimators[i][k].process(c, c.length));
    }
    const len = data[0].length;
    for (let i = 0; i < len; i++) {
      for (let c = 0; c < this.channels; c++) {
        const v = Math.max(-1, Math.min(1, data[c][i]));
        this.stage[c][this.fill] = v < 0 ? v * 0x8000 : v * 0x7fff;
      }
      this.fill++;
      if (this.fill === this.stage[0].length) this.encodeStage();
    }
    this.frames += len;
  }

  private encodeStage(): void {
    if (!this.fill) return;
    const l = this.stage[0].subarray(0, this.fill);
    const r = this.channels === 2 ? this.stage[1].subarray(0, this.fill) : undefined;
    const out = r ? this.enc.encodeBuffer(l, r) : this.enc.encodeBuffer(l);
    // The encoder reuses its output buffer: copy it.
    if (out.length) this.parts.push(new Uint8Array(out.buffer, out.byteOffset, out.length).slice());
    this.fill = 0;
  }

  finish(): Uint8Array {
    this.encodeStage();
    const tail = this.enc.flush();
    if (tail.length) this.parts.push(new Uint8Array(tail.buffer, tail.byteOffset, tail.length).slice());
    const total = this.parts.reduce((s, p) => s + p.length, 0);
    const out = new Uint8Array(total);
    let o = 0;
    for (const p of this.parts) {
      out.set(p, o);
      o += p.length;
    }
    this.parts.length = 0;
    return out;
  }
}
