// Plays the vocal and instrumental stems in step, at any speed, without
// changing pitch. At 100% the stems play as they are. Slower, both go through
// one Signalsmith Stretch node (4 channels: vocal L/R, instrumental L/R), so they
// stay locked together.
//
// Times in: song seconds for what to play, AudioContext seconds for when.
// Song time `from + x * speed` is heard at ctx time `when + x`.

import type { Stem } from '../store.ts';

type StretchNode = AudioWorkletNode & {
  addBuffers(channels: Float32Array[]): Promise<number>;
  dropBuffers(): Promise<unknown>;
  schedule(change: Record<string, number | boolean>): Promise<unknown>;
  latency(): Promise<number>;
};

const STEMS: Stem[] = ['vocals', 'instrumental'];
// Built from node_modules into dist/ by scripts/stretch.mjs; a variable so esbuild leaves it alone.
const STRETCH_URL = './signalsmith-stretch.mjs';

export class StemPlayer {
  /** One output per stem. Each play() sets its level from its start time. */
  readonly out: Record<Stem, GainNode>;
  private _speed = 1;
  private buffers: Record<Stem, AudioBuffer> | null = null;
  private sources: AudioBufferSourceNode[] = [];
  private stretch: StretchNode | null = null;
  private loaded: Record<Stem, AudioBuffer> | null = null; // what the stretcher holds
  private loading: Promise<void> | null = null;
  private latency = 0.12;
  private timers: number[] = [];

  constructor(private ctx: AudioContext) {
    this.out = { vocals: ctx.createGain(), instrumental: ctx.createGain() };
  }

  get speed() { return this._speed; }
  /** Change it while stopped; it applies from the next play(). */
  set speed(s: number) { this._speed = s; }

  setBuffers(b: Record<Stem, AudioBuffer> | null) {
    this.stop();
    this.buffers = b;
    if (this.loaded && this.loaded !== b) { this.loaded = null; this.stretch?.dropBuffers(); } // free the last song
  }

  /** True when play() can start at the current speed. */
  get ready() { return this.canPlay(this._speed); }
  private canPlay(rate: number) { return !!this.buffers && (rate === 1 || this.loaded === this.buffers); }

  /** How far ahead of now to start, so the stretcher has the audio in time. */
  lead(rate = this._speed) { return rate === 1 ? 0.03 : this.latency + 0.03; }

  /** Loads the stretcher with the current song (first time: the library too). */
  async prepare(): Promise<void> {
    while (this.buffers && this.loaded !== this.buffers) {
      this.loading ??= this.load(this.buffers).finally(() => { this.loading = null; });
      await this.loading;
    }
  }

  private async load(b: Record<Stem, AudioBuffer>) {
    await this.ctx.resume(); // the worklet only answers while the context runs
    if (!this.stretch) {
      const { default: SignalsmithStretch } = await import(STRETCH_URL);
      // One input, left unconnected: Chrome never runs a worklet that has none.
      const node: StretchNode = await SignalsmithStretch(this.ctx, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [4] });
      const split = this.ctx.createChannelSplitter(4);
      node.connect(split);
      STEMS.forEach((stem, i) => {
        const merge = this.ctx.createChannelMerger(2);
        split.connect(merge, 2 * i, 0);
        split.connect(merge, 2 * i + 1, 1);
        merge.connect(this.out[stem]);
      });
      this.latency = await node.latency();
      this.stretch = node;
    }
    // The stretcher reads samples at the context's rate, unlike a buffer source,
    // so a 44.1 kHz stem in a 48 kHz context would play fast and sharp.
    const [voc, inst] = await Promise.all([this.atCtxRate(b.vocals), this.atCtxRate(b.instrumental)]);
    const chans = (a: AudioBuffer) => [a.getChannelData(0), a.getChannelData(Math.min(1, a.numberOfChannels - 1))];
    await this.stretch.dropBuffers();
    await this.stretch.addBuffers([...chans(voc), ...chans(inst)]);
    this.loaded = b;
  }

  private async atCtxRate(a: AudioBuffer): Promise<AudioBuffer> {
    const rate = this.ctx.sampleRate;
    if (a.sampleRate === rate) return a;
    const off = new OfflineAudioContext(a.numberOfChannels, Math.ceil(a.duration * rate), rate);
    const src = off.createBufferSource();
    src.buffer = a;
    src.connect(off.destination);
    src.start();
    return off.startRendering();
  }

  /** Plays song time [from, from + dur) from ctx time `when`, each stem at its
   *  level, at `rate` (default: the speed). Returns the ctx time it ends; `onEnd`
   *  runs then, unless stopped first. With `loop` it repeats song time [a, b)
   *  until stopped, and `dur` is ignored. */
  play(when: number, from: number, dur: number, level: Record<Stem, number>,
    opts: { rate?: number; loop?: { a: number; b: number }; onEnd?: () => void } = {}): number {
    const rate = opts.rate ?? this._speed;
    const loop = opts.loop;
    if (!this.buffers || !this.canPlay(rate)) throw new Error('StemPlayer: not ready');
    const end = loop ? Infinity : when + dur / rate;
    for (const stem of STEMS) this.out[stem].gain.setValueAtTime(level[stem], when);
    if (rate === 1) {
      for (const stem of STEMS) {
        const s = this.ctx.createBufferSource();
        s.buffer = this.buffers[stem];
        if (loop) { s.loop = true; s.loopStart = loop.a; s.loopEnd = loop.b; }
        s.connect(this.out[stem]);
        if (loop) s.start(when, from); else s.start(when, from, dur);
        this.sources.push(s);
      }
    } else if (loop) {
      this.stretch!.schedule({ output: when, active: true, input: from, rate, loopStart: loop.a, loopEnd: loop.b });
    } else {
      this.stretch!.schedule({ output: when, active: true, input: from, rate, loopStart: 0, loopEnd: 0 });
      this.stretch!.schedule({ output: end, active: false });
      // The stretcher reads a little past the end, so a cut can carry a blip of
      // what comes next. Fade it out instead.
      const fade = Math.max(when, end - 0.03);
      for (const stem of STEMS) {
        this.out[stem].gain.setValueAtTime(level[stem], fade);
        this.out[stem].gain.linearRampToValueAtTime(0, end);
      }
    }
    if (opts.onEnd && !loop) this.timers.push(window.setTimeout(opts.onEnd, Math.max(0, end - this.ctx.currentTime) * 1000));
    return end;
  }

  /** Stops everything, including anything scheduled. */
  stop() {
    for (const s of this.sources) try { s.stop(); } catch {}
    this.sources = [];
    this.timers.forEach(clearTimeout);
    this.timers = [];
    this.stretch?.schedule({ output: this.ctx.currentTime, active: false });
    for (const stem of STEMS) this.out[stem].gain.cancelScheduledValues(this.ctx.currentTime);
  }
}
