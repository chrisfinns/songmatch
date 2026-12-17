// Piano mode: when each note of the piano roll is struck while the song plays.
// Pure: the app feeds the events to the piano a little ahead of time.
//
// A run is one stretch of playback, timed like StemPlayer.play: song time
// `from` is heard at AudioContext time `when`, and song time `from + x * rate`
// at `when + x`. It ends at song time `to`, or with `loop` goes round [a, b)
// until stopped.

import type { Note } from '../melody/analyze.ts';

export type Run = { when: number; from: number; to: number; rate: number; loop?: { a: number; b: number }; level: number };
/** Strike key `midi` at ctx time `when` and hold it `hold` seconds, at `level`. */
export type NoteEvent = { midi: number; when: number; hold: number; level: number };

/** Song seconds a note already under way must have left to be struck where playback starts. */
export const MIN_LEFT = 0.15;

/** Events of a run that start in ctx time [c0, c1). Consecutive windows give every event once. */
export function eventsBetween(notes: Note[], run: Run, c0: number, c1: number): NoteEvent[] {
  const out: NoteEvent[] = [];
  const { when, from, rate, loop, level } = run;
  // Song time [s0, s1), heard from ctx time c.
  const pass = (s0: number, s1: number, c: number) => {
    for (const n of notes) {
      if (n.t1 <= s0 || n.t0 >= s1) continue;
      const a = Math.max(n.t0, s0), b = Math.min(n.t1, s1);
      if (n.t0 < s0 && b - a < MIN_LEFT) continue; // nearly over before this starts
      const at = c + (a - s0) / rate;
      if (at >= c0 && at < c1) out.push({ midi: Math.round(n.midi), when: at, hold: (b - a) / rate, level });
    }
  };
  if (!loop) { pass(from, run.to, when); return out; }
  const { a, b } = loop;
  pass(from, b, when);
  const first = when + (b - from) / rate, len = (b - a) / rate; // the second time round starts at `first`
  if (!(len > 0)) return out;
  // Time round k (from 1) is heard over [first + (k − 1)·len, first + k·len).
  for (let k = Math.max(1, Math.floor((c0 - first) / len) + 1); first + (k - 1) * len < c1; k++) pass(a, b, first + (k - 1) * len);
  return out;
}

/** Ctx time a run ends (Infinity while it loops). */
export const runEnd = (r: Run) => (r.loop ? Infinity : r.when + (r.to - r.from) / r.rate);
