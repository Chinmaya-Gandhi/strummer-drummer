/// <reference lib="webworker" />
// Ticks for the drum scheduler. Worker timers keep running when the page's own timers are throttled.
declare const self: DedicatedWorkerGlobalScope;

let id = 0;
self.onmessage = (e: MessageEvent<'start' | 'stop'>) => {
  self.clearInterval(id);
  if (e.data === 'start') id = self.setInterval(() => self.postMessage('tick'), 20);
};

export {};
