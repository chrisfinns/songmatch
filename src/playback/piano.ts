// A small synthesised piano for hearing a note's pitch: a few decaying partials
// through a low-pass that closes as the note dies away, higher notes dying
// faster. Nothing to download. One note at a time: a new one damps the last.

type Voice = { oscs: OscillatorNode[]; damper: GainNode };

export class Piano {
  private wave: PeriodicWave;
  private voice: Voice | null = null;

  constructor(private ctx: AudioContext, private out: AudioNode) {
    // Partials of a struck string, roughly: a strong fundamental, falling away.
    const amps = [0, 1, 0.55, 0.32, 0.22, 0.14, 0.09, 0.06, 0.04, 0.025, 0.015];
    this.wave = ctx.createPeriodicWave(new Float32Array(amps.length), Float32Array.from(amps));
  }

  /** Plays MIDI note `midi` (rounded to a key) for `dur` seconds, starting now. */
  play(midi: number, dur = 0.6) {
    const ctx = this.ctx, t = ctx.currentTime + 0.005;
    this.damp(t);
    const m = Math.round(midi);
    const f = 440 * 2 ** ((m - 69) / 12);

    const lp = new BiquadFilterNode(ctx, { type: 'lowpass', Q: 0.7 });
    lp.frequency.setValueAtTime(Math.min(16000, f * 12), t);
    lp.frequency.setTargetAtTime(Math.min(16000, f * 3), t, 0.3);
    const env = ctx.createGain();
    const decay = Math.max(0.25, 1.2 * 2 ** (-(m - 60) / 24));
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(0.35, t + 0.004);
    env.gain.setTargetAtTime(0, t + 0.004, decay); // the string dies away
    env.gain.setTargetAtTime(0, t + dur, 0.06); // key up: the damper falls
    const damper = ctx.createGain();
    lp.connect(env).connect(damper).connect(this.out);

    // Two strings, a few cents apart, for a little shimmer.
    const oscs = [-3, 3].map((detune) => {
      const o = new OscillatorNode(ctx, { frequency: f, detune });
      o.setPeriodicWave(this.wave);
      o.connect(new GainNode(ctx, { gain: 0.5 })).connect(lp);
      o.start(t);
      o.stop(t + dur + 0.5);
      return o;
    });
    this.voice = { oscs, damper };
  }

  /** Damps whatever is sounding. */
  stop() { this.damp(this.ctx.currentTime); }

  private damp(t: number) {
    const v = this.voice;
    if (!v) return;
    this.voice = null;
    v.damper.gain.setTargetAtTime(0, t, 0.012);
    for (const o of v.oscs) try { o.stop(t + 0.1); } catch {}
  }
}
