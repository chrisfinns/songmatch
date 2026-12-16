// Hand edits to the note estimates: pitch, moving, start/end, split, delete. Pure: each
// returns a new list and leaves the one passed in alone. The pitch line they
// were found from is never touched.
// Notes stay in time order and never overlap, so an edge can't pass a neighbour.

import type { Note } from './analyze.ts';

export const MIN_NOTE = 0.05; // s: shortest note an edit can leave

const replace = (notes: Note[], i: number, n: Note) => notes.map((m, k) => (k === i ? n : m));

/** Sets note i to a whole semitone. A slide set to one pitch is a plain note. */
export function setPitch(notes: Note[], i: number, midi: number): Note[] {
  const { glide, ...n } = notes[i];
  return replace(notes, i, { ...n, midi: Math.round(midi) });
}

const JOINED = 0.002; // s: notes this close meet, e.g. the two halves of a split

/**
 * Moves note i's start or end to t, kept at least MIN_NOTE long. A neighbour it
 * meets moves with it (so the point where a note was split can be slid either
 * way, and the neighbour gives way down to MIN_NOTE); one it doesn't meet stops it.
 */
export function moveEdge(notes: Note[], i: number, edge: 't0' | 't1', t: number, duration = Infinity): Note[] {
  const n = notes[i];
  const out = notes.slice();
  if (edge === 't0') {
    const p = notes[i - 1];
    const joined = p && n.t0 - p.t1 < JOINED;
    const min = !p ? 0 : joined ? p.t0 + MIN_NOTE : p.t1;
    const t0 = Math.max(min, Math.min(n.t1 - MIN_NOTE, t));
    out[i] = { ...n, t0 };
    if (joined) out[i - 1] = { ...p, t1: t0 };
    return out;
  }
  const q = notes[i + 1];
  const joined = q && q.t0 - n.t1 < JOINED;
  const max = !q ? duration : joined ? q.t1 - MIN_NOTE : q.t0;
  const t1 = Math.min(max, Math.max(n.t0 + MIN_NOTE, t));
  out[i] = { ...n, t1 };
  if (joined) out[i + 1] = { ...q, t0: t1 };
  return out;
}

/** Moves note i by dt seconds, keeping its length, stopping at its neighbours and the song's ends. */
export function moveNote(notes: Note[], i: number, dt: number, duration = Infinity): Note[] {
  const n = notes[i], len = n.t1 - n.t0;
  const min = i > 0 ? notes[i - 1].t1 : 0;
  const max = (i < notes.length - 1 ? notes[i + 1].t0 : duration) - len;
  const t0 = Math.max(min, Math.min(max, n.t0 + dt));
  return replace(notes, i, { ...n, t0, t1: t0 + len });
}

/** Splits note i in two at t; null if t is too close to either end. */
export function splitAt(notes: Note[], i: number, t: number): Note[] | null {
  const n = notes[i];
  if (t - n.t0 < MIN_NOTE || n.t1 - t < MIN_NOTE) return null;
  return [...notes.slice(0, i), { ...n, t1: t }, { ...n, t0: t }, ...notes.slice(i + 1)];
}

export const removeNote = (notes: Note[], i: number): Note[] => notes.filter((_, k) => k !== i);

/**
 * The note at song time t and pitch row midi (fractional, as under the pointer),
 * or -1. `slackT` widens each note in time, `slackMidi` is how many rows away
 * still counts. The nearest row wins.
 */
export function noteAt(notes: Note[], t: number, midi: number, slackT = 0, slackMidi = 0.5): number {
  let best = -1, bestD = Infinity;
  notes.forEach((n, i) => {
    if (t < n.t0 - slackT || t > n.t1 + slackT) return;
    const d = Math.abs(midi - Math.round(n.midi));
    if (d <= slackMidi && d < bestD) { best = i; bestD = d; }
  });
  return best;
}
