/// <reference lib="webworker" />
import { RecorderCore, WavWriter, type RecFormat, type RecorderOptions, type RecordedTrack } from '../audio/mixdown';
import { Mp3Writer } from '../audio/mp3';

declare const self: DedicatedWorkerGlobalScope;

export type EncoderCommand =
  | { type: 'port'; port: MessagePort }
  | { type: 'start'; opts: RecorderOptions; format: RecFormat }
  | { type: 'commit'; startFrame: number; guitarGain: number }
  | { type: 'delay'; frames: number }
  | { type: 'pause'; frame: number }
  | { type: 'resume'; frame: number }
  | { type: 'finish' };

export type EncoderReply =
  | { type: 'done'; tracks: RecordedTrack[]; full: boolean }
  | { type: 'full' }
  | { type: 'error'; message: string };

let core: RecorderCore | null = null;
let port: MessagePort | null = null;
let finishing = false;
let ended = false;
let finishTimer = 0;
let reportedFull = false;

function finish(): void {
  clearTimeout(finishTimer);
  finishing = false;
  ended = false;
  const c = core;
  core = null;
  if (!c) {
    self.postMessage({ type: 'done', tracks: [], full: false } satisfies EncoderReply);
    return;
  }
  try {
    const tracks = c.finish();
    self.postMessage({ type: 'done', tracks, full: c.full } satisfies EncoderReply, tracks.map((t) => t.data.buffer as ArrayBuffer));
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err) } satisfies EncoderReply);
  }
}

self.onmessage = (e: MessageEvent<EncoderCommand>) => {
  const m = e.data;
  switch (m.type) {
    case 'port':
      port?.close();
      port = m.port;
      port.onmessage = (ev: MessageEvent<{ type: 'block'; frame: number; n: number; data: Float32Array } | { type: 'end' }>) => {
        const b = ev.data;
        if (b.type === 'end') {
          ended = true;
          if (finishing) finish();
          return;
        }
        if (!core) return;
        const n = b.n;
        core.push(b.frame, b.data.subarray(0, n), b.data.subarray(n, 2 * n), b.data.subarray(2 * n, 3 * n));
        if (core.full && !reportedFull) {
          reportedFull = true;
          self.postMessage({ type: 'full' } satisfies EncoderReply);
        }
      };
      break;
    case 'start': {
      const kbps = (ch: 1 | 2) => (ch === 2 ? 192 : 128);
      try {
        core = new RecorderCore(m.opts, (ch, sr) => (m.format === 'mp3' ? new Mp3Writer(ch, sr, kbps(ch)) : new WavWriter(ch, sr)));
      } catch {
        // MP3 can't be made at this sample rate: fall back to WAV.
        core = new RecorderCore(m.opts, (ch, sr) => new WavWriter(ch, sr));
      }
      finishing = false;
      ended = false;
      reportedFull = false;
      break;
    }
    case 'commit':
      core?.commit(m.startFrame, m.guitarGain);
      break;
    case 'delay':
      core?.setDelay(m.frames);
      break;
    case 'pause':
      core?.pause(m.frame);
      break;
    case 'resume':
      core?.resume(m.frame);
      break;
    case 'finish':
      finishing = true;
      if (ended) finish();
      // The tap's end marker can be lost if the audio graph already stopped.
      else finishTimer = self.setTimeout(finish, 600);
      break;
  }
};
