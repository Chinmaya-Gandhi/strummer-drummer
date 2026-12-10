/// <reference lib="webworker" />
import { Analyzer, type AnalyzerMode } from '../dsp/analyzer';
import { EchoCanceller, RecFeed } from '../dsp/echo';

declare const self: DedicatedWorkerGlobalScope;

export type AnalysisCommand =
  | { type: 'init'; sampleRate: number; port: MessagePort; recorder: MessagePort }
  | { type: 'mode'; mode: AnalyzerMode; from?: number }
  | { type: 'startedAt'; time: number }
  /** A guess of the speaker-to-microphone delay (seconds), until it is measured. */
  | { type: 'echoHint'; delay: number }
  | { type: 'reset' };

/**
 * From the tap worklet: `n` frames of microphone and speaker feed (what the
 * app plays), then, while recording, the drum bus left and right.
 */
export type TapBlock = { type: 'block'; frame: number; n: number; rec: boolean; data: Float32Array } | { type: 'end' };

let analyzer: Analyzer | null = null;
let echo: EchoCanceller | null = null;
let port: MessagePort | null = null;
let recorder: MessagePort | null = null;

/**
 * Takes the app's own sound out of the microphone (EchoCanceller), then
 * listens to what is left, and passes it on, with the drums, to the recorder.
 */
self.onmessage = (e: MessageEvent<AnalysisCommand>) => {
  const m = e.data;
  switch (m.type) {
    case 'init': {
      port?.close();
      recorder?.close();
      const a = new Analyzer(m.sampleRate);
      const ec = new EchoCanceller(m.sampleRate, a.fx.frameSize);
      a.fx.echoFloor = (start) => ec.floorAt(start);
      ec.onDelay = (delay, confidence) => {
        self.postMessage({ type: 'events', events: [{ type: 'echo', time: a.currentTime, delay, confidence }] });
      };
      const rec = m.recorder;
      const feed = new RecFeed((frame, n, data) => rec.postMessage({ type: 'block', frame, n, data }, [data.buffer]));
      let heard = 0;
      analyzer = a;
      echo = ec;
      recorder = rec;
      port = m.port;
      port.onmessage = (ev: MessageEvent<TapBlock>) => {
        const b = ev.data;
        if (b.type === 'end') {
          feed.finish();
          rec.postMessage({ type: 'end' });
          return;
        }
        const { n, data } = b;
        const mic = data.subarray(0, n);
        // Everything the microphone hears, drums and all, for the mic bar.
        let ss = 0;
        for (let i = 0; i < n; i++) ss += mic[i] * mic[i];
        heard = 0.8 * heard + 0.2 * (ss / Math.max(1, n));
        a.heardRms = Math.sqrt(heard);
        if (b.rec) feed.drums(b.frame, n, data.subarray(2 * n, 3 * n), data.subarray(3 * n, 4 * n));
        const clean = ec.process(mic, data.subarray(n, 2 * n), b.frame);
        if (!clean.length) return;
        feed.clean(ec.outFrame, clean);
        const events = a.process(clean, ec.outFrame);
        if (events.length) self.postMessage({ type: 'events', events });
      };
      break;
    }
    case 'mode':
      analyzer?.setMode(m.mode, m.from ?? -Infinity);
      break;
    case 'startedAt':
      analyzer?.startedAt(m.time);
      break;
    case 'echoHint':
      echo?.hint(m.delay);
      break;
    case 'reset':
      analyzer?.resetListen();
      break;
  }
};
