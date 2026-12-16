// Plays a note on a sampled grand piano (Salamander Grand Piano V3, CC BY 3.0,
// see web/piano/LICENSE.md): one sample every minor third from A1 to A6, each
// pitched to the nearest note. The key is held for `hold` seconds, then the
// damper falls. The samples are close-miked and die fast (C4 drops ~24 dB in
// its first second), so while the key is down the level is lifted, like a
// compressor would, and a small room reverb gives it a tail.
// One note at a time: a new one damps the last. Samples load on first use (or
// ahead with preload); if one can't be loaded, a small synthesised piano plays.

const FIRST = 33, LAST = 93, STEP = 3; // MIDI: A1 to A6, every minor third
const GAIN = 2; // the samples peak around -10 dBFS
const RELEASE = 0.3; // s, time constant of the damper after the key comes up
const LIFT = 3.2, LIFT_TIME = 1.2; // ×(≈ +10 dB), reached this many seconds into the note
const WET = 0.35; // room reverb level

type Voice = { cut: GainNode; srcs: AudioScheduledSourceNode[] };

export class Piano {
  private buffers = new Map<number, Promise<AudioBuffer | null>>();
  private ready = new Map<number, AudioBuffer>();
  private wave: PeriodicWave;
  private voice: Voice | null = null;
  private seq = 0;

  private bus: GainNode; // dry, and on through the room

  constructor(private ctx: BaseAudioContext, out: AudioNode, private base = 'piano/') {
    this.bus = new GainNode(ctx);
    this.bus.connect(out);
    this.bus.connect(new ConvolverNode(ctx, { buffer: roomIR(ctx) })).connect(new GainNode(ctx, { gain: WET })).connect(out);
    // For the stand-in: partials of a struck string, roughly.
    const amps = [0, 1, 0.55, 0.32, 0.22, 0.14, 0.09, 0.06, 0.04, 0.025, 0.015];
    this.wave = ctx.createPeriodicWave(new Float32Array(amps.length), Float32Array.from(amps));
  }

  /** Starts loading the samples that MIDI notes lo..hi need, so their first click plays at once. */
  preload(lo: number, hi: number) {
    for (let r = rootOf(lo); r <= rootOf(hi); r += STEP) this.sample(r);
  }

  /** Plays MIDI note `midi` (rounded to a key), holding the key for `hold` seconds. */
  play(midi: number, hold = 3) {
    const m = Math.round(midi), root = rootOf(m), id = ++this.seq;
    const buf = this.ready.get(root);
    if (buf) return this.start(buf, m - root, hold);
    this.stop(); // the last note stops now, even while this one loads
    this.sample(root).then((b) => {
      if (id !== this.seq) return; // another note was asked for meanwhile
      if (b) this.start(b, m - root, hold);
      else this.synth(m, hold);
    });
  }

  /** Damps whatever is sounding. */
  stop() {
    const v = this.voice;
    if (!v) return;
    this.voice = null;
    const t = this.ctx.currentTime;
    v.cut.gain.setTargetAtTime(0, t, 0.05);
    for (const s of v.srcs) try { s.stop(t + 0.4); } catch {}
  }

  private sample(root: number) {
    let p = this.buffers.get(root);
    if (!p) {
      p = fetch(`${this.base}${root}.mp3`)
        .then((r) => { if (!r.ok) throw new Error(`${r.status}`); return r.arrayBuffer(); })
        .then((b) => this.ctx.decodeAudioData(b))
        .then((b) => { this.ready.set(root, b); return b; })
        .catch(() => { this.buffers.delete(root); return null; }); // try again next time
      this.buffers.set(root, p);
    }
    return p;
  }

  private start(buf: AudioBuffer, shift: number, hold: number) {
    const ctx = this.ctx, t = ctx.currentTime + 0.005;
    this.stop();
    const src = new AudioBufferSourceNode(ctx, { buffer: buf, playbackRate: 2 ** (shift / 12) });
    const key = new GainNode(ctx, { gain: GAIN });
    // Lifted evenly in dB while the key is down, so it sings on instead of dying away.
    const up = Math.min(LIFT_TIME, hold);
    key.gain.setValueAtTime(GAIN, t);
    key.gain.exponentialRampToValueAtTime(GAIN * LIFT ** (up / LIFT_TIME), t + up);
    key.gain.setTargetAtTime(0, t + hold, RELEASE); // key up: the damper falls
    const cut = new GainNode(ctx);
    src.connect(key).connect(cut).connect(this.bus);
    src.start(t);
    src.stop(t + hold + RELEASE * 6);
    this.voice = { cut, srcs: [src] };
  }

  /** The stand-in: a few decaying partials through a closing low-pass. */
  private synth(m: number, hold: number) {
    const ctx = this.ctx, t = ctx.currentTime + 0.005;
    this.stop();
    const f = 440 * 2 ** ((m - 69) / 12);
    const lp = new BiquadFilterNode(ctx, { type: 'lowpass', Q: 0.7 });
    lp.frequency.setValueAtTime(Math.min(16000, f * 12), t);
    lp.frequency.setTargetAtTime(Math.min(16000, f * 3), t, 0.3);
    const env = ctx.createGain();
    const decay = Math.max(0.4, 2 * 2 ** (-(m - 60) / 24)); // higher notes die away faster
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(0.35, t + 0.004);
    env.gain.setTargetAtTime(0, t + 0.004, decay);
    env.gain.setTargetAtTime(0, t + hold, RELEASE);
    const cut = ctx.createGain();
    lp.connect(env).connect(cut).connect(this.bus);
    const oscs = [-3, 3].map((detune) => { // two strings, a few cents apart
      const o = new OscillatorNode(ctx, { frequency: f, detune });
      o.setPeriodicWave(this.wave);
      o.connect(new GainNode(ctx, { gain: 0.5 })).connect(lp);
      o.start(t);
      o.stop(t + hold + RELEASE * 6);
      return o;
    });
    this.voice = { cut, srcs: oscs };
  }
}

/** A small room: stereo noise dying away over `seconds` (−60 dB), darker as it goes, after a short gap. */
function roomIR(ctx: BaseAudioContext, seconds = 2): AudioBuffer {
  const sr = ctx.sampleRate, pre = Math.round(0.012 * sr), n = pre + Math.round(seconds * sr);
  const b = ctx.createBuffer(2, n, sr);
  for (let c = 0; c < 2; c++) {
    const d = b.getChannelData(c);
    let lp = 0;
    for (let i = pre; i < n; i++) {
      const t = (i - pre) / sr;
      lp += (Math.random() * 2 - 1 - lp) * (0.25 + 0.6 * Math.exp(-t * 2.5)); // one-pole low-pass, closing
      d[i] = lp * Math.exp((-6.9 * t) / seconds);
    }
  }
  return b;
}

/** The sampled note nearest to m. */
const rootOf = (m: number) => Math.max(FIRST, Math.min(LAST, FIRST + Math.round((m - FIRST) / STEP) * STEP));
