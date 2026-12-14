// Melody from the vocal stem: a pitch track (one value every 10 ms) and the
// notes it breaks into. Pure: no DOM, no audio APIs, so it runs in a worker
// and under node for tests.

import { PitchDetector } from './pitch.js';
import { segmentNotes } from './notes.js';

/** glide: a slide or swoop that never settled; midi is where the voice lingered longest. */
export type Note = { t0: number; t1: number; midi: number; glide?: boolean };
export type Melody = {
  hop: number; // seconds between pitch frames
  pitch: Float32Array; // MIDI note per frame (fractional), NaN where nothing is sung
  /** 0–1 per frame: how strongly it's sung (loudness × clarity). Fades at phrase tails. */
  strength: Float32Array;
  notes: Note[];
};

export const HOP = 0.01;
/** Bump when analysis changes enough that stored songs should be re-analysed. */
export const ANALYSIS_VERSION = 4;

export type Sensitivity = 'standard' | 'sensitive' | 'very';
export const SENSITIVITY: Record<Sensitivity, { label: string; clarity: number; gate: number; edgeClarity: number; edgeGate: number }> = {
  // clarity: YIN periodicity (0–1). gate: loudness relative to the song's
  // singing (95th percentile). Frames passing clarity+gate are singing for
  // sure; frames passing only the looser edge values count when they join on
  // to singing, so quiet, breathy onsets and tails come through without
  // letting stray noise in.
  standard: { label: 'Standard', clarity: 0.75, gate: 0.06, edgeClarity: 0.75, edgeGate: 0.06 },
  sensitive: { label: 'Sensitive', clarity: 0.7, gate: 0.04, edgeClarity: 0.45, edgeGate: 0.012 },
  very: { label: 'Very sensitive', clarity: 0.6, gate: 0.025, edgeClarity: 0.3, edgeGate: 0.006 },
};
const FACTOR = 3; // 44.1 kHz → 14.7 kHz: plenty for a voice, ~9× less work for YIN
const WINDOW = 768; // ~52 ms at 14.7 kHz, enough for a 65 Hz fundamental

/** Low-pass (windowed sinc, cutoff just under the new Nyquist) and keep every `factor`th sample. */
export function decimate(x: Float32Array, factor: number): Float32Array {
  const taps = 16 * factor + 1;
  const mid = (taps - 1) / 2;
  const fc = 0.45 / factor;
  const h = new Float32Array(taps);
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const n = i - mid;
    const sinc = n === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * n) / (Math.PI * n);
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (taps - 1));
    h[i] = sinc * w;
    sum += h[i];
  }
  for (let i = 0; i < taps; i++) h[i] /= sum;
  const out = new Float32Array(Math.floor(x.length / factor));
  for (let o = 0; o < out.length; o++) {
    const c = o * factor;
    let acc = 0;
    for (let k = 0; k < taps; k++) {
      const j = c + k - mid;
      if (j >= 0 && j < x.length) acc += h[k] * x[j];
    }
    out[o] = acc;
  }
  return out;
}

const percentile = (xs: Float32Array | number[], p: number) => {
  const s = Array.from(xs).sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : 0;
};

export function analyzeVocal(
  channels: Float32Array[],
  sampleRate: number,
  onProgress?: (done: number) => void,
  sensitivity: Sensitivity = 'sensitive',
): Melody {
  const sens = SENSITIVITY[sensitivity];
  const n = channels[0].length;
  const mono = new Float32Array(n);
  for (const ch of channels) for (let i = 0; i < n; i++) mono[i] += ch[i] / channels.length;

  const x = decimate(mono, FACTOR);
  const sr = sampleRate / FACTOR;
  const det = new PitchDetector(sr, WINDOW, { minFreq: 65, maxFreq: 1100, threshold: 0.15 });
  const hop = Math.round(sr * HOP);
  const count = Math.floor(x.length / hop);
  const freq = new Float32Array(count);
  const clarity = new Float32Array(count);
  const rms = new Float32Array(count);
  const win = new Float32Array(WINDOW);

  for (let i = 0; i < count; i++) {
    // Window centred on the frame time.
    const start = i * hop - WINDOW / 2;
    for (let k = 0; k < WINDOW; k++) {
      const j = start + k;
      win[k] = j >= 0 && j < x.length ? x[j] : 0;
    }
    const r = det.detect(win);
    freq[i] = r.freq;
    clarity[i] = r.clarity;
    rms[i] = r.rms;
    if (onProgress && i % 2000 === 0) onProgress(i / count);
  }

  // The stem is near-silent between lines, so gate relative to how loud the singing is.
  const loud = percentile(rms.filter((v) => v > 1e-4), 0.95);
  const strong = (i: number) => freq[i] > 0 && clarity[i] >= sens.clarity && rms[i] >= Math.max(0.002, loud * sens.gate);
  const edge = (i: number) => freq[i] > 0 && clarity[i] >= sens.edgeClarity && rms[i] >= Math.max(0.0008, loud * sens.edgeGate);
  // Hysteresis: a run of edge frames is singing if it holds at least one strong frame.
  const pitch = new Float32Array(count).fill(NaN);
  for (let i = 0; i < count; ) {
    if (!edge(i)) { i++; continue; }
    const a = i;
    let anyStrong = false;
    while (i < count && edge(i)) { if (strong(i)) anyStrong = true; i++; }
    if (anyStrong) for (let k = a; k < i; k++) pitch[k] = 69 + 12 * Math.log2(freq[k] / 440);
  }
  cleanPitch(pitch);
  const frames: { t: number; freq: number }[] = [];
  for (let i = 0; i < count; i++) {
    if (!Number.isNaN(pitch[i])) frames.push({ t: i * HOP, freq: 440 * Math.pow(2, (pitch[i] - 69) / 12) });
  }
  onProgress?.(1);
  const notes: Note[] = segmentNotes(frames, { gap: 0.08 });
  const db = Float32Array.from(rms, (r) => 20 * Math.log10(r + 1e-9));
  const shaped = addGlides(includeScoops(refineBoundaries(notes, pitch), pitch), pitch);
  const loudDb = 20 * Math.log10(loud + 1e-9);
  const strength = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    if (Number.isNaN(pitch[i])) continue;
    const l = Math.min(1, Math.max(0, (db[i] - (loudDb - 30)) / 26)); // −30 dB → 0, −4 dB → 1
    const c = Math.min(1, Math.max(0, (clarity[i] - 0.35) / 0.55));
    strength[i] = l * (0.4 + 0.6 * c);
  }
  return { hop: HOP, pitch, strength, notes: extendOnsets(splitSyllables(shaped, pitch, db), db, loudDb) };
}

/**
 * A line often starts breathy, on a consonant or with a quick pickup: you hear
 * the voice before its pitch is clear enough to track. Where a note follows a
 * rest, start it where the voice gets loud (within 20 dB of the singing,
 * continuously, up to 0.35 s earlier) so it lines up with what you hear.
 */
export function extendOnsets(notes: Note[], db: Float32Array, loudDb: number): Note[] {
  const out = notes.map((n) => ({ ...n }));
  const floor = loudDb - 20;
  for (let i = 0; i < out.length; i++) {
    const n = out[i];
    const prevEnd = i > 0 ? out[i - 1].t1 : -1;
    if (n.t0 - prevEnd < 0.1) continue; // joined to the note before: not a fresh start
    const i0 = Math.round(n.t0 / HOP);
    const limit = Math.max(0, Math.round((prevEnd + 0.05) / HOP), i0 - Math.round(0.35 / HOP));
    let k = i0;
    while (k - 1 >= limit && db[k - 1] >= floor) k--;
    // Loudness frames use a window centred on the frame, so they rise ~25 ms early.
    n.t0 = Math.min(n.t0, k * HOP + 0.025);
  }
  return out;
}

/**
 * Drop octave slips and other glitches: frames more than 4 semitones away from
 * the median of the voiced frames around them (±80 ms). In place; returns it.
 */
export function cleanPitch(pitch: Float32Array): Float32Array {
  const src = pitch.slice();
  const near: number[] = [];
  for (let i = 0; i < src.length; i++) {
    if (Number.isNaN(src[i])) continue;
    near.length = 0;
    for (let k = Math.max(0, i - 8); k <= Math.min(src.length - 1, i + 8); k++) if (!Number.isNaN(src[k])) near.push(src[k]);
    if (near.length < 5) continue;
    near.sort((a, b) => a - b);
    if (Math.abs(src[i] - near[near.length >> 1]) > 4) pitch[i] = NaN;
  }
  return pitch;
}

/**
 * segmentNotes finds a step to the next note from a smoothed pitch trend,
 * which lags the real change, and drops the short fragment it leaves in the
 * middle of the step. Where two notes are joined by sung frames (no rest),
 * give those frames (short unvoiced blips allowed) to whichever note they are nearer, so the boundary sits
 * where the pitch actually changes.
 */
function refineBoundaries(notes: Note[], pitch: Float32Array): Note[] {
  const out = notes.map((n) => ({ ...n }));
  const fr = (t: number) => Math.round(t / HOP);
  for (let i = 1; i < out.length; i++) {
    const prev = out[i - 1];
    const cur = out[i];
    const a = fr(prev.t1);
    const b = fr(cur.t0);
    if (b - a > 20) continue; // a rest, not a step
    // Joined = no unvoiced stretch longer than the gap segmentNotes allows (80 ms).
    let quiet = 0;
    let joined = true;
    for (let f = a + 1; f < b; f++) {
      quiet = Number.isNaN(pitch[f]) ? quiet + 1 : 0;
      if (quiet > 8) joined = false;
    }
    if (!joined) continue;
    const from = Math.max(fr(prev.t0) + 1, Math.min(a + 1, b - 10));
    for (let f = from; f <= b; f++) {
      const p = pitch[f];
      if (Number.isNaN(p)) continue;
      if (Math.abs(p - cur.midi) < Math.abs(p - prev.midi)) {
        cur.t0 = f * HOP;
        let last = f - 1;
        while (last > fr(prev.t0) && Number.isNaN(pitch[last])) last--;
        prev.t1 = Math.max(prev.t0, last * HOP);
        break;
      }
    }
  }
  return out;
}

/**
 * A sung note usually starts with a scoop or slide into the pitch, which
 * segmentNotes drops as a glide, so the block would start where the pitch
 * settles: after the voice is already heard. Give the voiced frames just
 * before a note (up to 0.4 s, not belonging to the previous note) to that
 * note, so it starts when the voice does. Its pitch stays the settled one.
 * Safe to run again on notes it already extended.
 */
export function includeScoops(notes: Note[], pitch: Float32Array, hop = HOP): Note[] {
  const out = notes.map((n) => ({ ...n }));
  out.forEach((n, i) => {
    const floor = i ? Math.round(out[i - 1].t1 / hop) : -1;
    const limit = Math.round(n.t0 / hop) - Math.round(0.4 / hop);
    let f = Math.round(n.t0 / hop);
    while (f - 1 > floor && f - 1 >= limit && f - 1 >= 0 && !Number.isNaN(pitch[f - 1])) f--;
    n.t0 = f * hop;
  });
  return out;
}

/**
 * Slides and swoops never hold a pitch long enough for segmentNotes, so a sung
 * stretch can end up with no note at all. Every uncovered voiced run of at
 * least 120 ms that stands alone gets a glide note, pitched where the voice
 * lingers longest (the 60 ms with the least pitch movement). A run touching a
 * note is that note's scoop or fall-off and stretches it. Safe to run again.
 */
export function addGlides(notes: Note[], pitch: Float32Array, hop = HOP): Note[] {
  const covered = new Uint8Array(pitch.length);
  for (const n of notes) {
    for (let f = Math.round(n.t0 / hop); f <= Math.min(pitch.length - 1, Math.round(n.t1 / hop)); f++) covered[f] = 1;
  }
  const out = notes.map((n) => ({ ...n }));
  const minRun = Math.round(0.12 / hop);
  const dwell = Math.max(3, Math.round(0.06 / hop));
  for (let f = 0; f < pitch.length; ) {
    if (covered[f] || Number.isNaN(pitch[f])) { f++; continue; }
    const a = f;
    // A run may hold a couple of unvoiced frames (consonants) without ending.
    let gap = 0;
    while (f < pitch.length && !covered[f] && gap <= 3) {
      gap = Number.isNaN(pitch[f]) ? gap + 1 : 0;
      f++;
    }
    let b = f - gap; // exclusive, trailing unvoiced frames trimmed
    if (b - a < minRun) continue;
    let best = Infinity;
    let midi = NaN;
    for (let w = a; w + dwell <= b; w++) {
      const xs: number[] = [];
      for (let k = w; k < w + dwell; k++) if (!Number.isNaN(pitch[k])) xs.push(pitch[k]);
      if (xs.length < dwell - 1) continue;
      const spread = Math.max(...xs) - Math.min(...xs);
      if (spread < best) { best = spread; xs.sort((p, q) => p - q); midi = xs[xs.length >> 1]; }
    }
    if (Number.isNaN(midi)) continue;
    // Touching a note: it's that note's fall-off (after it) or scoop (before
    // it), not a note of its own. Stretch the note over it.
    const touch = Math.round(0.03 / hop);
    const before = out.find((n) => !n.glide && a - Math.round(n.t1 / hop) >= 0 && a - Math.round(n.t1 / hop) <= touch + 1);
    const after = out.find((n) => !n.glide && Math.round(n.t0 / hop) - b >= 0 && Math.round(n.t0 / hop) - b <= touch);
    if (before) before.t1 = (b - 1) * hop;
    else if (after) after.t0 = a * hop;
    else out.push({ t0: a * hop, t1: (b - 1) * hop, midi, glide: true });
  }
  return out.sort((p, q) => p.t0 - q.t0);
}

/**
 * Repeated notes on one pitch are told apart by the dip in loudness between
 * syllables (the consonant), not by the pitch. Split a note where its
 * loudness falls 9 dB+ below the peaks on both sides, when each part would
 * still be at least 80 ms long.
 */
export function splitSyllables(notes: Note[], pitch: Float32Array, db: Float32Array, hop = HOP): Note[] {
  const minPart = Math.round(0.08 / hop);
  const out: Note[] = [];
  const split = (n: Note) => {
    const a = Math.round(n.t0 / hop);
    const b = Math.min(db.length - 1, Math.round(n.t1 / hop));
    // A short part whose pitch slides (≥ 1.5 semitones, middle 80%) is a
    // scoop or fall-off of the other part, not a syllable of its own.
    const slides = (from: number, to: number) => {
      if ((to - from) * hop >= 0.2) return false;
      const xs: number[] = [];
      for (let k = from; k <= to; k++) if (!Number.isNaN(pitch[k])) xs.push(pitch[k]);
      if (xs.length < 3) return true;
      xs.sort((p, q) => p - q);
      return xs[Math.floor(xs.length * 0.9)] - xs[Math.floor(xs.length * 0.1)] >= 1.5;
    };
    let best = -1;
    let depth = 9;
    for (let m = a + minPart; m <= b - minPart; m++) {
      const v = (db[m - 1] + db[m] + db[m + 1]) / 3;
      let left = -Infinity, right = -Infinity;
      for (let k = a; k < m; k++) left = Math.max(left, db[k]);
      for (let k = m + 1; k <= b; k++) right = Math.max(right, db[k]);
      const d = Math.min(left, right) - v;
      if (d >= depth && !slides(a, m - 1) && !slides(m, b)) { depth = d; best = m; }
    }
    if (best < 0) { out.push(n); return; }
    const level = (from: number, to: number) => {
      const xs: number[] = [];
      for (let k = from; k <= to; k++) if (!Number.isNaN(pitch[k])) xs.push(pitch[k]);
      xs.sort((p, q) => p - q);
      return xs.length ? xs[xs.length >> 1] : n.midi;
    };
    split({ ...n, t1: (best - 1) * hop, midi: n.glide ? n.midi : level(a, best - 1) });
    split({ ...n, t0: best * hop, midi: n.glide ? n.midi : level(best, b) });
  };
  notes.forEach(split);
  return out;
}
