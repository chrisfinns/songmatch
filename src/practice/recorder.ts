// Microphone capture on the shared AudioContext timeline. Each block arrives
// with the context frame it was captured at, so "song time" of what you sang
// is exact up to the device latencies, which we subtract.

export class Recorder {
  private chunks: { frame: number; data: Float32Array }[] = [];
  private node?: AudioWorkletNode;
  private stream?: MediaStream;
  private workletAdded = false;
  recording = false;
  inputLatency = 0;

  constructor(private ctx: AudioContext) {}

  get ready() { return !!this.node; }

  async start() {
    if (this.node) return;
    this.stream = await navigator.mediaDevices.getUserMedia({
      // Raw voice: processing would bend the pitch and level.
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    const s = this.stream.getAudioTracks()[0].getSettings() as MediaTrackSettings & { latency?: number };
    this.inputLatency = typeof s.latency === 'number' ? s.latency : 0.01;
    if (!this.workletAdded) { await this.ctx.audioWorklet.addModule('capture-worklet.js'); this.workletAdded = true; }
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, 'songmatch-capture', { numberOfInputs: 1, numberOfOutputs: 0 });
    this.node.port.onmessage = (e) => { if (this.recording) this.chunks.push(e.data); };
    src.connect(this.node);
  }

  begin() { this.chunks = []; this.recording = true; }

  /** Stop and return the audio captured between context times `from` and `to`. */
  end(from: number, to: number): Float32Array {
    this.recording = false;
    const sr = this.ctx.sampleRate;
    const f0 = Math.round(from * sr), f1 = Math.round(to * sr);
    const out = new Float32Array(Math.max(0, f1 - f0));
    for (const c of this.chunks) {
      for (let i = 0; i < c.data.length; i++) {
        const k = c.frame + i - f0;
        if (k >= 0 && k < out.length) out[k] = c.data[i];
      }
    }
    this.chunks = [];
    return out;
  }

  /** The newest `n` samples and the context frame of the first one (null if too few yet). */
  latest(n: number): { frame: number; data: Float32Array } | null {
    const out = new Float32Array(n);
    let k = n;
    let frame = 0;
    for (let c = this.chunks.length - 1; c >= 0 && k > 0; c--) {
      const d = this.chunks[c].data;
      const take = Math.min(k, d.length);
      out.set(d.subarray(d.length - take), k - take);
      k -= take;
      frame = this.chunks[c].frame + d.length - take;
    }
    return k > 0 ? null : { frame, data: out };
  }

  /** Recent input level, 0–1, for a meter. */
  level(): number {
    const last = this.chunks[this.chunks.length - 1];
    if (!last) return 0;
    let m = 0;
    for (const v of last.data) m = Math.max(m, Math.abs(v));
    return m;
  }

  /** Closes the mic. On iPhone an open mic puts all audio in call mode (quiet,
   *  or out of the earpiece), so it's closed whenever practice stops. */
  stop() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = undefined;
    this.node?.disconnect();
    this.node = undefined;
    this.recording = false;
  }
}
