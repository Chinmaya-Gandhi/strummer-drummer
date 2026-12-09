/**
 * Strummer Drummer audio tap (AudioWorklet).
 *
 * Input 0: the microphone. Input 1: the drum bus.
 * Sends the microphone (mono) to the analysis worker, and, while recording,
 * microphone + drums to the recorder worker. Blocks carry the context frame of
 * their first sample so everything downstream shares one clock.
 */
class TapProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.size = o.blockFrames || 512;
    this.analysis = null;
    this.recorder = null;
    this.recording = false;
    this.mic = new Float32Array(this.size);
    this.dl = new Float32Array(this.size);
    this.dr = new Float32Array(this.size);
    this.fill = 0;
    this.start = 0;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'ports') {
        this.analysis = m.analysis;
        this.recorder = m.recorder;
      } else if (m.type === 'record') {
        if (this.recording && !m.on && this.recorder) {
          this.flush();
          this.recorder.postMessage({ type: 'end' });
        }
        this.recording = m.on;
      }
    };
  }

  flush() {
    if (!this.fill) return;
    const n = this.fill;
    if (this.analysis) {
      const a = this.mic.slice(0, n);
      this.analysis.postMessage({ frame: this.start, data: a }, [a.buffer]);
    }
    if (this.recording && this.recorder) {
      const r = new Float32Array(n * 3);
      r.set(this.mic.subarray(0, n), 0);
      r.set(this.dl.subarray(0, n), n);
      r.set(this.dr.subarray(0, n), 2 * n);
      this.recorder.postMessage({ type: 'block', frame: this.start, n, data: r }, [r.buffer]);
    }
    this.fill = 0;
  }

  process(inputs) {
    const mic = inputs[0] || [];
    const drums = inputs[1] || [];
    const n = (mic[0] && mic[0].length) || (drums[0] && drums[0].length) || 128;
    const mc = mic.length;
    const dL = drums[0];
    const dR = drums[1] || drums[0];
    if (this.fill === 0) this.start = currentFrame;
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let c = 0; c < mc; c++) s += mic[c][i];
      const k = this.fill + i;
      this.mic[k] = mc ? s / mc : 0;
      this.dl[k] = dL ? dL[i] : 0;
      this.dr[k] = dR ? dR[i] : 0;
    }
    this.fill += n;
    if (this.fill + 128 > this.size) this.flush();
    return true;
  }
}

registerProcessor('tap-processor', TapProcessor);
