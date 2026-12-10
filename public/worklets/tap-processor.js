/**
 * Strummer Drummer audio tap (AudioWorklet).
 *
 * Input 0: the microphone. Input 1: the drum bus (for the recording).
 * Input 2: the speaker feed, all the app plays (drums and count-in, after
 * volume and limiter), so the analysis can take it out of the microphone.
 * Sends the microphone (mono) and the speaker feed to the analysis worker,
 * with the drum bus while recording; the analysis worker passes the cleaned
 * microphone and the drums on to the recorder. Blocks carry the context frame
 * of their first sample so everything downstream shares one clock.
 *
 * Debug: processorOptions.simEcho = { delayMs, gainDb } feeds the speaker
 * back into the microphone the way a phone's own speaker would (late, thin,
 * a little overdriven, with two reflections), to test with a fake microphone.
 */
class TapProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.size = o.blockFrames || 512;
    this.analysis = null;
    this.recording = false;
    this.mic = new Float32Array(this.size);
    this.spk = new Float32Array(this.size);
    this.dl = new Float32Array(this.size);
    this.dr = new Float32Array(this.size);
    this.fill = 0;
    this.start = 0;
    this.sim = null;
    if (o.simEcho) {
      const fc = 300;
      this.sim = {
        delay: Math.round((o.simEcho.delayMs / 1000) * sampleRate),
        r1: Math.round(0.0042 * sampleRate),
        r2: Math.round(0.0117 * sampleRate),
        gain: Math.pow(10, (o.simEcho.gainDb || 0) / 20),
        a: 1 / (1 + (2 * Math.PI * fc) / sampleRate),
        ring: new Float32Array(1 << 17),
        w: 0,
        x1: 0,
        y1: 0,
      };
    }
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'port') {
        this.analysis = m.analysis;
      } else if (m.type === 'record') {
        if (m.on === this.recording) return;
        // A block is either all recorded or not at all.
        this.flush();
        if (!m.on && this.analysis) this.analysis.postMessage({ type: 'end' });
        this.recording = m.on;
      }
    };
  }

  flush() {
    const n = this.fill;
    this.fill = 0;
    if (!n || !this.analysis) return;
    const rec = this.recording;
    const d = new Float32Array(n * (rec ? 4 : 2));
    d.set(this.mic.subarray(0, n), 0);
    d.set(this.spk.subarray(0, n), n);
    if (rec) {
      d.set(this.dl.subarray(0, n), 2 * n);
      d.set(this.dr.subarray(0, n), 3 * n);
    }
    this.analysis.postMessage({ type: 'block', frame: this.start, n, rec, data: d }, [d.buffer]);
  }

  echo(x) {
    const s = this.sim;
    const mask = s.ring.length - 1;
    s.ring[s.w & mask] = x;
    const at = (d) => s.ring[(s.w - d) & mask];
    const v = at(s.delay) + 0.35 * at(s.delay + s.r1) - 0.2 * at(s.delay + s.r2);
    s.w++;
    const y = s.a * (s.y1 + v - s.x1);
    s.x1 = v;
    s.y1 = y;
    return (s.gain * Math.tanh(1.4 * y)) / 1.4;
  }

  process(inputs) {
    const mic = inputs[0] || [];
    const drums = inputs[1] || [];
    const out = inputs[2] || [];
    const n = (mic[0] && mic[0].length) || (drums[0] && drums[0].length) || (out[0] && out[0].length) || 128;
    const mc = mic.length;
    const dL = drums[0];
    const dR = drums[1] || drums[0];
    const oL = out[0];
    const oR = out[1] || out[0];
    if (this.fill === 0) this.start = currentFrame;
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let c = 0; c < mc; c++) s += mic[c][i];
      const k = this.fill + i;
      const o = oL ? 0.5 * (oL[i] + oR[i]) : 0;
      let m = mc ? s / mc : 0;
      if (this.sim) m += this.echo(o);
      this.mic[k] = m;
      this.spk[k] = o;
      this.dl[k] = dL ? dL[i] : 0;
      this.dr[k] = dR ? dR[i] : 0;
    }
    this.fill += n;
    if (this.fill + 128 > this.size) this.flush();
    return true;
  }
}

registerProcessor('tap-processor', TapProcessor);
