/// <reference lib="webworker" />
import { Analyzer, type AnalyzerMode } from '../dsp/analyzer';

declare const self: DedicatedWorkerGlobalScope;

export type AnalysisCommand =
  | { type: 'init'; sampleRate: number; port: MessagePort }
  | { type: 'mode'; mode: AnalyzerMode; from?: number }
  | { type: 'startedAt'; time: number }
  | { type: 'reset' };

let analyzer: Analyzer | null = null;
let port: MessagePort | null = null;

self.onmessage = (e: MessageEvent<AnalysisCommand>) => {
  const m = e.data;
  switch (m.type) {
    case 'init': {
      port?.close();
      analyzer = new Analyzer(m.sampleRate);
      port = m.port;
      const a = analyzer;
      port.onmessage = (ev: MessageEvent<{ frame: number; data: Float32Array }>) => {
        const events = a.process(ev.data.data, ev.data.frame);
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
    case 'reset':
      analyzer?.resetListen();
      break;
  }
};
