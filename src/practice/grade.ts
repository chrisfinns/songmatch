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
//
// Slides between notes aren't graded: where the melody line climbs or falls
// faster than `slide` semitones a second it's moving between pitches, and
// nobody lands those exactly the same. Only where it sits roughly level counts.

export type LineGrade = {
  score: number; // 0–1, strength-weighted share of the line you matched
  shift: number; // seconds you were late (+) or early (−) overall
  /** Credit per melody frame from `first` (NaN where the melody is silent or
   *  slides, i.e. isn't graded). */
  credit: Float32Array;
  first: number;
  sungAny: boolean;
  skipped: number; // share of the voiced line left ungraded as slides (0–1)
};

export type Strictness = 'easy' | 'normal' | 'strict' | 'pro';
/** full: semitones off that still earn full credit; zero: where credit runs
 *  out; slack: ± seconds per moment; maxShift: ± seconds for the whole take;
 *  slide: semitones a second past which the line is a slide and isn't graded
 *  (0 = grade it all; unset = SLIDE_DEFAULT). */
export type Level = { full: number; zero: number; slack: number; maxShift: number; slide?: number };

/** ~66° on the roll at the default zoom. A 2-semitone step in 60 ms (~25/s)
 *  is well over. */
export const SLIDE_DEFAULT = 15;
const SLOPE_HALF = 0.05; // slope is fitted over ±50 ms, so jitter averages out
// A slide also has to get somewhere: the line's level over the 100 ms after
// differs from the 100 ms before by more than this. Vibrato swings fast but
// stays around one pitch, so even a wide one (±0.8 semitone) is graded.
const MOVE_HALF = 0.1;
const MOVE_MIN = 1.25;
const SLIDE_PAD = 0.01; // ±10 ms either side of a slide go with it
const MIN_GRADED = 0.25; // a phrase that's nearly all slides is graded whole

/** Per frame in [i0, i1): 1 where the line moves faster than `slide`
 *  semitones a second to a new pitch (measured within each voiced run). */
export function slideMask(target: Float32Array, hop: number, i0: number, i1: number, slide: number): Uint8Array {
  const n = Math.max(0, i1 - i0);
  const mask = new Uint8Array(n);
  if (!(slide > 0)) return mask;
  const half = Math.max(1, Math.round(SLOPE_HALF / hop)), mhalf = Math.max(2, Math.round(MOVE_HALF / hop));
  const pad = Math.round(SLIDE_PAD / hop);
  const at = (i: number) => (i >= 0 && i < target.length ? target[i] : NaN);
  const steep = new Uint8Array(n);
  for (let i = i0; i < i1; i++) {
    if (Number.isNaN(at(i))) continue;
    // Within the voiced run around i, not across a rest.
    let a = i, b = i;
    while (a > i - mhalf && !Number.isNaN(at(a - 1))) a--;
    while (b < i + mhalf && !Number.isNaN(at(b + 1))) b++;
    // Least-squares slope over ±SLOPE_HALF.
    const sa = Math.max(a, i - half), sb = Math.min(b, i + half);
    if (sb - sa < 2) continue;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    const c = sb - sa + 1;
    for (let k = sa; k <= sb; k++) { const x = (k - i) * hop; sx += x; sy += target[k]; sxx += x * x; sxy += x * target[k]; }
    const slope = (c * sxy - sx * sy) / (c * sxx - sx * sx);
    if (!(Math.abs(slope) > slide)) continue;
    // And a move: mean level after vs before.
    let before = 0, after = 0;
    for (let k = a; k <= i; k++) before += target[k];
    for (let k = i; k <= b; k++) after += target[k];
    if (Math.abs(after / (b - i + 1) - before / (i - a + 1)) > MOVE_MIN) steep[i - i0] = 1;
  }
  for (let j = 0; j < n; j++) if (steep[j]) for (let d = -pad; d <= pad; d++) if (j + d >= 0 && j + d < n) mask[j + d] = 1;
  return mask;
}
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
  const w = (i: number) => 0.15 + 0.85 * (strength?.[i] ?? 1);
  return gradeFrames(target, w, hop, i0, i1, sung, sungHop, sungStart, L, L.slide ?? SLIDE_DEFAULT);
}

/** gradeLine with each frame's weight given, and slides past `slide` st/s left out (0: none). */
function gradeFrames(
  target: Float32Array, w: (i: number) => number, hop: number, i0: number, i1: number,
  sung: Float32Array, sungHop: number, sungStart: number, L: Level, slide: number,
): LineGrade {
  const credit = (d: number) => (d <= L.full ? 1 : d >= L.zero ? 0 : 1 - (d - L.full) / (L.zero - L.full));
  const LINE_SLACK = L.slack, MAX_SHIFT = L.maxShift;
  const pts: { t: number; m: number }[] = [];
  for (let k = 0; k < sung.length; k++) if (!Number.isNaN(sung[k])) pts.push({ t: sungStart + k * sungHop, m: sung[k] });
  const voiced: number[] = [];
  for (let i = Math.max(0, i0); i < Math.min(target.length, i1); i++) if (!Number.isNaN(target[i])) voiced.push(i);
  const slides = slideMask(target, hop, i0, i1, slide);
  let frames = voiced.filter((i) => !slides[i - i0]);
  const weight = (fs: number[]) => fs.reduce((s, i) => s + w(i), 0);
  if (weight(frames) < MIN_GRADED * weight(voiced)) frames = voiced;
  const skipped = voiced.length ? 1 - frames.length / voiced.length : 0;
  const out = new Float32Array(Math.max(0, i1 - i0)).fill(NaN);
  if (!frames.length) return { score: 0, shift: 0, credit: out, first: i0, sungAny: pts.length > 0, skipped };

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
  const total = weight(frames);
  const scoreAt = (shift: number, slack = LINE_SLACK) => frames.reduce((s, i) => s + w(i) * best(i, shift, slack), 0) / total;

  // How late or early you were overall: the shift that fits with tight timing.
  let shift = 0, tight = scoreAt(0, 0.03);
  for (let s = -MAX_SHIFT; s <= MAX_SHIFT + 1e-9; s += 0.02) {
    const v = scoreAt(s, 0.03);
    if (v > tight + 0.01) { tight = v; shift = s; }
  }
  const atShift = scoreAt(shift), atZero = scoreAt(0);
  // Credit per frame from whichever lining-up gave the score, so the two agree.
  const used = atZero > atShift + 1e-9 ? 0 : shift;
  for (const i of frames) out[i - i0] = best(i, used);
  return { score: Math.max(atShift, atZero), shift: Math.abs(shift) < 0.05 ? 0 : shift, credit: out, first: i0, sungAny: pts.length > 0, skipped };
}

// ---------------------------------------------------------------- note grading
//
// Piano mode: graded on the notes of the piano roll instead of the pitch line.
// The notes become a line of their own (each note's key, held for its length,
// nothing between notes) and that is graded like the pitch line: any octave,
// the same tolerances, timing slack and whole-take shift. But every note counts
// the same, short or long (a long note doesn't drown out the quick ones), and
// all of each note is graded: the notes step from key to key, so there are no
// slides to leave out; the timing slack covers getting from one to the next.

/** Mean credit at or above this: the note was hit. */
export const NOTE_HIT = 0.75;

export type NoteResult = { t0: number; t1: number; midi: number; credit: number };
export type NotesGrade = LineGrade & { notes: NoteResult[]; hits: number };

/** Frames [k0, k1) of a note: those whose time (k·hop) falls inside it. */
const noteFrames = (n: Note, hop: number): [number, number] => [Math.ceil(n.t0 / hop - 1e-6), Math.ceil(n.t1 / hop - 1e-6)];

/** The notes as a pitch line, `length` frames `hop` s apart: each note's key (as
 *  drawn and played, a whole semitone), NaN between notes. */
export function noteLine(notes: Note[], hop: number, length: number): Float32Array {
  const out = new Float32Array(length).fill(NaN);
  for (const n of notes) {
    const [k0, k1] = noteFrames(n, hop);
    out.fill(Math.round(n.midi), Math.max(0, k0), Math.min(length, k1));
  }
  return out;
}

/**
 * Grades a take against the notes over song time [t0, t1). A note counts if at
 * least half of it is inside; the score is the mean of their credits. sung: as
 * for gradeLine.
 */
export function gradeNotes(
  notes: Note[], hop: number, t0: number, t1: number,
  sung: Float32Array, sungHop: number, sungStart: number, level: Strictness | Level = 'normal',
): NotesGrade {
  const L = typeof level === 'string' ? LEVELS[level] : level;
  const i0 = Math.max(0, Math.floor(t0 / hop)), i1 = Math.max(i0, Math.ceil(t1 / hop));
  const target = new Float32Array(i1).fill(NaN);
  const weight = new Float32Array(i1);
  const graded: { n: Note; k0: number; k1: number }[] = [];
  for (const n of notes) {
    const [k0, k1] = noteFrames(n, hop);
    const a = Math.max(k0, i0), b = Math.min(k1, i1);
    if (k1 <= k0 || 2 * (b - a) < k1 - k0) continue;
    target.fill(Math.round(n.midi), a, b);
    weight.fill(1 / (k1 - k0), a, b);
    graded.push({ n, k0: a, k1: b });
  }
  const g = gradeFrames(target, (i) => weight[i], hop, i0, i1, sung, sungHop, sungStart, L, 0);
  const results = graded.map(({ n, k0, k1 }) => {
    let s = 0;
    for (let k = k0; k < k1; k++) s += g.credit[k - i0];
    return { t0: n.t0, t1: n.t1, midi: Math.round(n.midi), credit: s / (k1 - k0) };
  });
  return { ...g, notes: results, hits: results.filter((r) => r.credit >= NOTE_HIT).length };
}
