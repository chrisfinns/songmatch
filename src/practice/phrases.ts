// Phrases: the sung lines you practise one at a time. On screen they're called
// regions. They may overlap. Pure.

import type { Note } from '../melody/analyze.ts';
import { snapBeat, type Tempo } from '../melody/tempo.ts';

export type Attempt = { at: number; score: number; pass: boolean };
export type Phrase = {
  id: string;
  t0: number; // in point (song seconds)
  t1: number; // out point
  streak: number; // passes in a row
  attempts: Attempt[];
};

export const PASS = 0.8; // share of the phrase's notes to hit
export const MASTERED = 3; // passes in a row
export type Status = 'new' | 'practice' | 'mastered';
export const status = (p: Phrase, mastered = MASTERED): Status => (p.streak >= mastered ? 'mastered' : p.attempts.length ? 'practice' : 'new');

/**
 * Group notes into phrases at rests of at least `rest` seconds. Phrases
 * longer than `maxLen` split at their longest inner gap; ones shorter than
 * `minLen` join the nearer neighbour. With a tempo, in/out points snap
 * outward to beats.
 */
export function detectPhrases(
  notes: Note[],
  tempo: Tempo | null,
  { rest = 0.6, minLen = 1.2, maxLen = 12 } = {},
): Phrase[] {
  const ns = notes.filter((n) => n.t1 > n.t0).sort((a, b) => a.t0 - b.t0);
  let groups: Note[][] = [];
  for (const n of ns) {
    const g = groups[groups.length - 1];
    if (g && n.t0 - g[g.length - 1].t1 < rest) g.push(n);
    else groups.push([n]);
  }
  // Too long: split at the longest gap inside.
  const split = (g: Note[]): Note[][] => {
    if (g[g.length - 1].t1 - g[0].t0 <= maxLen || g.length < 2) return [g];
    let at = 1, gap = -1;
    for (let i = 1; i < g.length; i++) {
      const d = g[i].t0 - g[i - 1].t1;
      if (d > gap) { gap = d; at = i; }
    }
    return [...split(g.slice(0, at)), ...split(g.slice(at))];
  };
  groups = groups.flatMap(split);
  // Too short: join the closer neighbour.
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    if (groups.length < 2 || g[g.length - 1].t1 - g[0].t0 >= minLen) continue;
    const prevGap = i > 0 ? g[0].t0 - groups[i - 1].at(-1)!.t1 : Infinity;
    const nextGap = i < groups.length - 1 ? groups[i + 1][0].t0 - g[g.length - 1].t1 : Infinity;
    if (prevGap <= nextGap) groups[i - 1].push(...g);
    else groups[i + 1].unshift(...g);
    groups.splice(i, 1);
    i--;
  }
  return groups.map((g, i) => {
    let t0 = Math.max(0, g[0].t0 - 0.05);
    let t1 = g[g.length - 1].t1 + 0.1;
    if (tempo) {
      t0 = snapBeat(tempo, t0, 'floor');
      t1 = snapBeat(tempo, t1, 'ceil');
    }
    return { id: `p${i}-${Math.round(g[0].t0 * 1000)}`, t0, t1, streak: 0, attempts: [] };
  });
}

export const MIN_PHRASE = 0.3; // s: shortest phrase you can make by hand

/** In song order. */
export const byTime = (a: Phrase, b: Phrase) => a.t0 - b.t0 || a.t1 - b.t1;

/** Moves one end of phrase `id` to t, kept at least MIN_PHRASE long and inside the song. The others stay as they are. */
export function movePhraseEdge(ps: Phrase[], id: string, edge: 't0' | 't1', t: number, duration = Infinity): Phrase[] {
  return ps
    .map((p) => {
      if (p.id !== id) return p;
      return edge === 't0'
        ? { ...p, t0: Math.max(0, Math.min(p.t1 - MIN_PHRASE, t)) }
        : { ...p, t1: Math.min(duration, Math.max(p.t0 + MIN_PHRASE, t)) };
    })
    .sort(byTime);
}

/**
 * Where to draw each phrase (in song order) so overlapping ones can all be seen:
 * its row, and how many rows its group of overlapping phrases takes. An overlap
 * of up to `slack` seconds (detected phrases can share a beat) doesn't count.
 */
export function phraseRows(ps: Phrase[], slack = 0.75): { row: number; of: number }[] {
  const out: { row: number; of: number }[] = [];
  let ends: number[] = []; // where each row of the current group is taken up to
  let from = 0;
  const close = () => { for (let i = from; i < out.length; i++) out[i].of = ends.length; };
  for (const p of ps) {
    const t = p.t0 + Math.min(slack, (p.t1 - p.t0) / 2);
    if (ends.every((e) => e <= t)) { close(); from = out.length; ends = []; }
    let row = ends.findIndex((e) => e <= t);
    if (row < 0) row = ends.length;
    ends[row] = Math.max(ends[row] ?? 0, p.t1);
    out.push({ row, of: 1 });
  }
  close();
  return out;
}

/** Notes that belong to a phrase (start inside it). */
export const notesIn = (notes: Note[], p: { t0: number; t1: number }) =>
  notes.filter((n) => n.t0 >= p.t0 - 0.05 && n.t0 < p.t1);

export function record(p: Phrase, score: number, passMark = PASS): Phrase {
  const pass = score >= passMark;
  return {
    ...p,
    streak: pass ? p.streak + 1 : 0,
    attempts: [...p.attempts, { at: Date.now(), score, pass }].slice(-50),
  };
}
