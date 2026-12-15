// Grading a sung take against a phrase's melody. Pure.
//
// Only the order of pitches counts, not the rhythm: repeated notes on one
// pitch are collapsed on both sides (you may sing them legato), then the
// sequences are lined up by edit distance (pitchmatch's matchPattern), so
// one missed or extra note doesn't shift the rest. Singing an octave down or
// up is fine. A held note counts as hit within ±50¢; a glide (a slide that
// never settled) within ±150¢.

import type { Note } from '../melody/analyze.ts';

export type Graded = {
  target: Note;
  sung: Note | null;
  cents: number | null; // after the octave shift
  hit: boolean;
};
export type Grade = {
  notes: Graded[];
  hits: number;
  total: number;
  score: number; // hits / total
  extra: number; // sung notes with no target
  octave: number; // semitones the take was shifted by (0, ±12, ±24)
};

/** Merge neighbours on the same semitone. */
export function collapse(notes: Note[]): Note[] {
  const out: Note[] = [];
  for (const n of notes) {
    const prev = out[out.length - 1];
    if (prev && !prev.glide && !n.glide && Math.round(prev.midi) === Math.round(n.midi)) {
      out[out.length - 1] = { ...prev, t1: n.t1, midi: (prev.midi + n.midi) / 2 };
    } else out.push({ ...n });
  }
  return out;
}

function align(targets: Note[], sung: Note[], shift: number) {
  const MISS = 1.5;
  const EXTRA = 1;
  const n = targets.length, k = sung.length;
  const cost = Array.from({ length: n + 1 }, () => new Float64Array(k + 1));
  const step = Array.from({ length: n + 1 }, () => new Uint8Array(k + 1)); // 0 match, 1 miss, 2 extra
  for (let i = 1; i <= n; i++) { cost[i][0] = i * MISS; step[i][0] = 1; }
  for (let j = 1; j <= k; j++) { cost[0][j] = j * EXTRA; step[0][j] = 2; }
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= k; j++) {
      const c = Math.abs(sung[j - 1].midi + shift - targets[i - 1].midi);
      const match = cost[i - 1][j - 1] + Math.min(c, 3);
      const miss = cost[i - 1][j] + MISS;
      const extra = cost[i][j - 1] + EXTRA;
      const best = Math.min(match, miss, extra);
      cost[i][j] = best;
      step[i][j] = best === match ? 0 : best === miss ? 1 : 2;
    }
  }
  const notes: Graded[] = new Array(n);
  let extra = 0;
  for (let i = n, j = k; i > 0 || j > 0; ) {
    const s = step[i][j];
    if (i > 0 && j > 0 && s === 0) {
      const t = targets[i - 1];
      const cents = 100 * (sung[j - 1].midi + shift - t.midi);
      notes[i - 1] = { target: t, sung: sung[j - 1], cents, hit: Math.abs(cents) <= (t.glide ? 150 : 50) };
      i--; j--;
    } else if (i > 0 && (s === 1 || j === 0)) {
      notes[i - 1] = { target: targets[i - 1], sung: null, cents: null, hit: false };
      i--;
    } else { extra++; j--; }
  }
  return { notes, cost: cost[n][k], extra };
}

export function gradeTake(target: Note[], sung: Note[]): Grade {
  const t = collapse(target);
  const s = collapse(sung);
  let best: ReturnType<typeof align> & { octave: number } = { ...align(t, s, 0), octave: 0 };
  for (const shift of [-24, -12, 12, 24]) {
    const a = align(t, s, shift);
    if (a.cost < best.cost - 1e-9) best = { ...a, octave: shift };
  }
  const hits = best.notes.filter((n) => n.hit).length;
  return { notes: best.notes, hits, total: t.length, score: t.length ? hits / t.length : 0, extra: best.extra, octave: best.octave };
}

// ---------------------------------------------------------------- line grading
//
// Graded on the pitch line itself, not on note estimates. Every frame of the
// melody where the singer is voiced earns credit for the closest pitch you
// sang near that moment, in any octave. Strong frames count more than weak
// ones (phrase tails, breaths). The take may be shifted as a whole (we find
// the best shift and tell you), then each moment may be off by a little
// more. How close counts as a match, and how much timing slack there is,
// depends on the level (LEVELS).

export type LineGrade = {
  score: number; // 0–1, strength-weighted share of the line you matched
  shift: number; // seconds you were late (+) or early (−) overall
  /** Credit per melody frame from `first` (NaN where the melody is silent). */
  credit: Float32Array;
  first: number;
  sungAny: boolean;
};

export type Strictness = 'easy' | 'normal' | 'strict' | 'pro';
/** full: semitones off that still earn full credit; zero: where credit runs
 *  out; slack: ± seconds per moment; maxShift: ± seconds for the whole take. */
export type Level = { full: number; zero: number; slack: number; maxShift: number };
export const LEVELS: Record<Strictness, Level & { label: string }> = {
  easy: { label: 'Easy', full: 0.5, zero: 1.25, slack: 0.25, maxShift: 0.5 },
  normal: { label: 'Normal', full: 0.35, zero: 0.8, slack: 0.12, maxShift: 0.3 },
  strict: { label: 'Strict', full: 0.25, zero: 0.6, slack: 0.06, maxShift: 0.15 },
  pro: { label: 'Pro', full: 0.15, zero: 0.4, slack: 0.04, maxShift: 0.08 },
};

/** Semitones between two pitches, ignoring octave (0–6). */
export function foldDist(a: number, b: number): number {
  const d = (((a - b) % 12) + 12) % 12;
  return Math.min(d, 12 - d);
}

/**
 * target: melody pitch per frame (`hop` s apart, NaN = silent) and its
 * strength (0–1); frames [i0, i1) are the phrase. sung: your pitch per frame
 * (`sungHop` s apart, frame 0 at song time `sungStart`).
 */
export function gradeLine(
  target: Float32Array, strength: Float32Array | undefined, hop: number, i0: number, i1: number,
  sung: Float32Array, sungHop: number, sungStart: number, level: Strictness | Level = 'normal',
): LineGrade {
  const L = typeof level === 'string' ? LEVELS[level] : level;
  const credit = (d: number) => (d <= L.full ? 1 : d >= L.zero ? 0 : 1 - (d - L.full) / (L.zero - L.full));
  const LINE_SLACK = L.slack, MAX_SHIFT = L.maxShift;
  const pts: { t: number; m: number }[] = [];
  for (let k = 0; k < sung.length; k++) if (!Number.isNaN(sung[k])) pts.push({ t: sungStart + k * sungHop, m: sung[k] });
  const frames: number[] = [];
  for (let i = Math.max(0, i0); i < Math.min(target.length, i1); i++) if (!Number.isNaN(target[i])) frames.push(i);
  const w = (i: number) => 0.15 + 0.85 * (strength?.[i] ?? 1);
  const out = new Float32Array(Math.max(0, i1 - i0)).fill(NaN);
  if (!frames.length) return { score: 0, shift: 0, credit: out, first: i0, sungAny: pts.length > 0 };

  // Best credit for melody frame i if the take is shifted by `shift`.
  const best = (i: number, shift: number, slack = LINE_SLACK) => {
    const t = i * hop + shift;
    let lo = 0, hi = pts.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (pts[mid].t < t - slack) lo = mid + 1; else hi = mid; }
    let c = 0;
    for (let j = lo; j < pts.length && pts[j].t <= t + slack; j++) {
      c = Math.max(c, credit(foldDist(pts[j].m, target[i])));
      if (c === 1) break;
    }
    return c;
  };
  const total = frames.reduce((s, i) => s + w(i), 0);
  const scoreAt = (shift: number, slack = LINE_SLACK) => frames.reduce((s, i) => s + w(i) * best(i, shift, slack), 0) / total;

  // How late or early you were overall: the shift that fits with tight timing.
  let shift = 0, tight = scoreAt(0, 0.03);
  for (let s = -MAX_SHIFT; s <= MAX_SHIFT + 1e-9; s += 0.02) {
    const v = scoreAt(s, 0.03);
    if (v > tight + 0.01) { tight = v; shift = s; }
  }
  const score = Math.max(scoreAt(shift), scoreAt(0));
  for (const i of frames) out[i - i0] = best(i, shift);
  return { score, shift: Math.abs(shift) < 0.05 ? 0 : shift, credit: out, first: i0, sungAny: pts.length > 0 };
}
