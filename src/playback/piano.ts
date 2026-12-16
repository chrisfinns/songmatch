// Plays a note on a sampled grand piano (Salamander Grand Piano V3, CC BY 3.0,
// see web/piano/LICENSE.md): one sample every minor third from A1 to A6, each
// pitched to the nearest note. The key is held for `hold` seconds, then the
// damper falls. The samples are close-miked and die fast (C4 drops ~24 dB in
// its first second), so while the key is down the level is lifted, like a
// compressor would, and a small room reverb gives it a tail.
// play(): one note at a time, now; a new one damps the last. schedule(): notes
// at set times, each with its own key length, for playing the roll back.
// Samples load on first use (or ahead with preload); if one isn't there, a small
// synthesised piano plays.
// Or an electric piano: FM, in the manner of the classic tine sound (a 1:1 body
// with a bark that settles, plus a 14:1 tine that clicks and fades), slightly
// chorused and gently panned side to side. No samples, and in tune everywhere.

const FIRST = 33, LAST = 93, STEP = 3; // MIDI: A1 to A6, every minor third
const GAIN = 2; // the samples peak around -10 dBFS
const RELEASE = 0.3; // s, time constant of the damper after the key comes up
const LIFT = 3.2, LIFT_TIME = 1.2; // ×(≈ +10 dB), reached this many seconds into the note
const WET = 0.35; // room reverb level
const EP_GAIN = 0.5;
const EP_RELEASE = 0.15; // s: electric piano dampers bite quicker

type Voice = { cut: GainNode; srcs: AudioScheduledSourceNode[] };
export type PianoSound = 'grand' | 'electric';

export class Piano {
  private buffers = new Map<number, Promise<AudioBuffer | null>>();
  private ready = new Map<number, AudioBuffer>();
  private wave: PeriodicWave;
  private voice: Voice | null = null;
  private queued = new Set<Voice>(); // from schedule(), until they end
  private seq = 0;
  private bus: GainNode; // dry, and on through the room
  sound: PianoSound = 'grand';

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
    this.stop(); // the last note stops now, even while this one loads
    const go = () => { this.voice = this.voiceAt(m, this.ctx.currentTime + 0.005, hold); };
    if (this.sound === 'electric' || this.ready.has(root)) return go();
    this.sample(root).then(() => { if (id === this.seq) go(); }); // unless another note was asked for meanwhile
  }

  /** Plays MIDI note `midi` at ctx time `when`, holding the key for `hold` seconds.
   *  It overlaps whatever else sounds; stopScheduled() damps them all. */
  schedule(midi: number, when: number, hold: number) {
    const v = this.voiceAt(Math.round(midi), Math.max(when, this.ctx.currentTime), hold);
    this.queued.add(v);
    v.srcs[0].addEventListener('ended', () => this.queued.delete(v));
  }

  /** Damps every scheduled note; ones that haven't started yet never sound. */
  stopScheduled() {
    for (const v of this.queued) damp(v, this.ctx.currentTime);
    this.queued.clear();
  }

  /** Damps whatever play() is sounding. */
  stop() {
    if (this.voice) damp(this.voice, this.ctx.currentTime);
    this.voice = null;
  }

  /** Builds note m, starting at t: the chosen sound, or the stand-in while its sample loads. */
  private voiceAt(m: number, t: number, hold: number): Voice {
    if (this.sound === 'electric') return this.electric(m, t, hold);
    const root = rootOf(m), buf = this.ready.get(root);
    if (buf) return this.start(buf, m - root, t, hold);
    this.sample(root); // there next time
    return this.synth(m, t, hold);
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

  private start(buf: AudioBuffer, shift: number, t: number, hold: number): Voice {
    const ctx = this.ctx;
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
    return { cut, srcs: [src] };
  }

  /** The electric piano: three FM pairs into one amp envelope, then a slow autopan. */
  private electric(m: number, t: number, hold: number): Voice {
    const ctx = this.ctx;
    const f = 440 * 2 ** ((m - 69) / 12);
    const end = t + hold + EP_RELEASE * 6;
    const soft = 2 ** (-(m - 60) / 30); // high notes: less bark and tine, as on the real thing
    const srcs: AudioScheduledSourceNode[] = [];
    const osc = (freq: number, detune = 0) => {
      const o = new OscillatorNode(ctx, { frequency: freq, detune });
      o.start(t);
      o.stop(end);
      srcs.push(o);
      return o;
    };
    // Key down: a quick bark that settles, then the tine rings on, dying slowly. Key up: dampers.
    const amp = new GainNode(ctx, { gain: 0 });
    amp.gain.setValueAtTime(0, t);
    amp.gain.linearRampToValueAtTime(EP_GAIN, t + 0.003);
    amp.gain.setTargetAtTime(EP_GAIN * 0.5, t + 0.003, 0.12);
    amp.gain.setTargetAtTime(0, t + 0.35, Math.max(0.8, 3.5 * 2 ** (-(m - 60) / 24)));
    amp.gain.setTargetAtTime(0, t + hold, EP_RELEASE);
    /** A sine carrier at f, frequency-modulated by a sine at f·ratio, its index going from i0 to i1. */
    const pair = (ratio: number, i0: number, i1: number, tau: number, level: number, detune: number, fade?: number) => {
      const mf = f * ratio;
      if (mf > 15000) return; // past this the tine only aliases
      const car = osc(f, detune), mod = osc(mf, detune);
      const idx = new GainNode(ctx, { gain: 0 });
      idx.gain.setValueAtTime(i0 * mf, t);
      idx.gain.setTargetAtTime(i1 * mf, t, tau);
      mod.connect(idx).connect(car.frequency);
      const lvl = new GainNode(ctx, { gain: level });
      if (fade) lvl.gain.setTargetAtTime(0, t + 0.003, fade);
      car.connect(lvl).connect(amp);
    };
    pair(1, 1.8 * soft, 0.25, 0.35, 0.8, -2); // body
    pair(1, 1.2 * soft, 0.12, 0.5, 0.16, 2); // a faint copy a few cents up: chorus, not wobble
    pair(14, 2.2 * soft, 0, 0.03, 0.35 * soft, 0, 0.18); // tine: a metallic click that fades fast
    // Suitcase-style autopan.
    const pan = new StereoPannerNode(ctx);
    const lfo = osc(4.2);
    lfo.connect(new GainNode(ctx, { gain: 0.3 })).connect(pan.pan);
    const cut = new GainNode(ctx);
    amp.connect(pan).connect(cut).connect(this.bus);
    return { cut, srcs };
  }

  /** The stand-in: a few decaying partials through a closing low-pass. */
  private synth(m: number, t: number, hold: number): Voice {
    const ctx = this.ctx;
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
    return { cut, srcs: oscs };
  }
}

/** Lets a note go at ctx time t: the damper falls fast. */
function damp(v: Voice, t: number) {
  v.cut.gain.setTargetAtTime(0, t, 0.05);
  for (const s of v.srcs) try { s.stop(t + 0.4); } catch {}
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
