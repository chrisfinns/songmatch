// Tempo and beat grid from the instrumental stem. Pure.
//
// Onset strength = positive spectral flux (log magnitude) every 10 ms. The
// beat period is the autocorrelation peak of that envelope between 60 and
// 180 BPM, weighted toward ~110 BPM so a half/double-time guess loses to the
// likelier tempo. The phase is the offset whose beat comb collects the most
// onset strength. A fixed grid: fine for most pop/rock, not for rubato.

export type Tempo = { bpm: number; first: number }; // beats at first + k·60/bpm
export const TEMPO_VERSION = 1;

const HOP = 0.01;

function fftMag(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ar = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const ai = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k + len / 2] = re[i + k] - ar; im[i + k + len / 2] = im[i + k] - ai;
        re[i + k] += ar; im[i + k] += ai;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

/** Onset strength every 10 ms: all frequencies, and the low end only (kick, bass, snare body). */
export function onsetEnvelope(channels: Float32Array[], sampleRate: number): { full: Float32Array; low: Float32Array } {
  const n = channels[0].length;
  const D = 4; // ~11 kHz is plenty for onsets
  const sr = sampleRate / D;
  const len = Math.floor(n / D);
  const x = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    let s = 0;
    for (let k = 0; k < D; k++) for (const ch of channels) s += ch[i * D + k];
    x[i] = s / (D * channels.length);
  }
  const N = 512;
  const hop = sr * HOP;
  const frames = Math.floor(len / hop);
  const win = new Float64Array(N).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const re = new Float64Array(N), im = new Float64Array(N);
  let prev = new Float64Array(N / 2);
  const env = new Float32Array(frames);
  const envLow = new Float32Array(frames);
  const lowBins = Math.round((250 / sr) * N); // below ~250 Hz
  for (let f = 0; f < frames; f++) {
    const start = Math.round(f * hop - N / 2);
    for (let i = 0; i < N; i++) {
      const j = start + i;
      re[i] = j >= 0 && j < len ? x[j] * win[i] : 0;
      im[i] = 0;
    }
    fftMag(re, im);
    const mag = new Float64Array(N / 2);
    let flux = 0;
    let low = 0;
    for (let k = 1; k < N / 2; k++) {
      mag[k] = Math.log1p(100 * Math.hypot(re[k], im[k]));
      const d = mag[k] - prev[k];
      if (d > 0) { flux += d; if (k <= lowBins) low += d; }
    }
    prev = mag;
    env[f] = flux;
    envLow[f] = low;
  }
  return { full: detrend(env), low: detrend(envLow) };
}

function detrend(env: Float32Array): Float32Array {
  const frames = env.length;
  // Remove the slow trend so loud sections don't dominate.
  const out = new Float32Array(frames);
  const W = 50;
  let sum = 0;
  for (let f = 0; f < frames + W; f++) {
    if (f < frames) sum += env[f];
    if (f - 2 * W - 1 >= 0) sum -= env[f - 2 * W - 1];
    const c = f - W;
    if (c >= 0 && c < frames) {
      const lo = Math.max(0, c - W), hi = Math.min(frames - 1, c + W);
      out[c] = Math.max(0, env[c] - sum / (hi - lo + 1));
    }
  }
  return out;
}

export function estimateTempo(channels: Float32Array[], sampleRate: number): Tempo | null {
  const { full: env, low } = onsetEnvelope(channels, sampleRate);
  if (env.length < 400) return null;
  const lagOf = (bpm: number) => 60 / bpm / HOP;
  let best = 0, bestLag = 0;
  const score = new Map<number, number>();
  for (let lag = Math.floor(lagOf(180)); lag <= Math.ceil(lagOf(60)); lag++) {
    let ac = 0;
    for (let i = 0; i + lag < env.length; i++) ac += env[i] * env[i + lag];
    ac /= env.length - lag;
    const bpm = 60 / (lag * HOP);
    const w = Math.exp(-0.5 * (Math.log2(bpm / 110) / 0.9) ** 2);
    score.set(lag, ac);
    if (ac * w > best) { best = ac * w; bestLag = lag; }
  }
  if (!bestLag) return null;
  // Sub-frame period: parabola through the neighbouring lags.
  const a = score.get(bestLag - 1) ?? 0, b = score.get(bestLag)!, c = score.get(bestLag + 1) ?? 0;
  const d = a - 2 * b + c;
  const period = (bestLag + (d < 0 ? (0.5 * (a - c)) / d : 0)) * HOP; // seconds

  // Phase: offset whose comb of beats collects the most onset strength,
  // mostly from the low end: hi-hats on the off-beats would otherwise pull
  // the grid half a beat late.
  const lowMax = Math.max(...low) || 1, fullMax = Math.max(...env) || 1;
  const ph = Float32Array.from(env, (v, i) => low[i] / lowMax + 0.3 * (v / fullMax));
  const steps = Math.round(period / HOP);
  let bestPhase = 0, bestSum = -1;
  for (let p = 0; p < steps; p++) {
    let s = 0;
    for (let t = p * HOP; t / HOP < env.length; t += period) {
      const i = Math.round(t / HOP);
      s += Math.max(ph[i - 1] ?? 0, ph[i] ?? 0, ph[i + 1] ?? 0);
    }
    if (s > bestSum) { bestSum = s; bestPhase = p * HOP; }
  }
  return { bpm: Math.round((60 / period) * 10) / 10, first: Math.round(bestPhase * 1000) / 1000 };
}

/** Beat times of a grid within [from, to]. */
export function beatsBetween(t: Tempo, from: number, to: number): number[] {
  const p = 60 / t.bpm;
  const out: number[] = [];
  for (let k = Math.ceil((from - t.first) / p - 1e-9); t.first + k * p <= to + 1e-9; k++) out.push(t.first + k * p);
  return out;
}

/** Loop range for a phrase [t0, t1] with `pre` seconds of pre-roll: starts on
 *  the beat at or before the pre-roll and ends on the beat at or after the
 *  phrase, so the jump back lands in time. No tempo: the phrase as it is. */
export function beatLoop(t: Tempo | null | undefined, t0: number, t1: number, pre: number): { a: number; b: number } {
  const a = Math.max(0, t0 - pre);
  if (!t) return { a, b: t1 };
  return { a: snapBeat(t, a, 'floor'), b: snapBeat(t, t1, 'ceil') };
}

/** Nearest beat at or before `time` (floor) or at or after it (ceil). */
export function snapBeat(t: Tempo, time: number, dir: 'floor' | 'ceil' | 'round'): number {
  const p = 60 / t.bpm;
  const k = (time - t.first) / p;
  const r = dir === 'floor' ? Math.floor(k + 1e-6) : dir === 'ceil' ? Math.ceil(k - 1e-6) : Math.round(k);
  return Math.max(0, t.first + r * p);
}
