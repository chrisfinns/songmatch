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
