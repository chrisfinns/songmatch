import test from 'node:test';
import assert from 'node:assert/strict';
import { MIN_NOTE, moveEdge, moveNote, noteAt, removeNote, setPitch, splitAt } from '../src/melody/edit.ts';

const notes = () => [
  { t0: 0, t1: 0.5, midi: 60.2 },
  { t0: 0.6, t1: 1.2, midi: 62.4, glide: true },
  { t0: 1.5, t1: 2, midi: 64 },
];

test('pitch snaps to a semitone and a slide becomes a plain note', () => {
  const ns = notes();
  const out = setPitch(ns, 1, 65.4);
  assert.deepEqual(out[1], { t0: 0.6, t1: 1.2, midi: 65 });
  assert.equal(ns[1].midi, 62.4); // the original is untouched
});

test('an edge stops at its neighbour and at the shortest note', () => {
  const ns = notes();
  assert.equal(moveEdge(ns, 1, 't0', 0.2)[1].t0, 0.5);
  assert.equal(moveEdge(ns, 1, 't1', 1.8)[1].t1, 1.5);
  assert.equal(moveEdge(ns, 1, 't1', 0.4)[1].t1, 0.6 + MIN_NOTE);
  assert.equal(moveEdge(ns, 0, 't0', -1)[0].t0, 0);
  assert.equal(moveEdge(ns, 2, 't1', 9, 3)[2].t1, 3);
  assert.equal(moveEdge(ns, 1, 't0', 0.55)[1].t0, 0.55);
});

test('split makes two notes that meet; too near an end does nothing', () => {
  const out = splitAt(notes(), 1, 0.9)!;
  assert.equal(out.length, 4);
  assert.deepEqual(out[1], { t0: 0.6, t1: 0.9, midi: 62.4, glide: true });
  assert.deepEqual(out[2], { t0: 0.9, t1: 1.2, midi: 62.4, glide: true });
  assert.equal(splitAt(notes(), 1, 0.62), null);
  assert.equal(splitAt(notes(), 1, 1.19), null);
});

test('delete drops one note', () => {
  assert.deepEqual(removeNote(notes(), 1).map((n) => n.midi), [60.2, 64]);
});

test('hit test: by time and row, nearest row wins, slack widens', () => {
  const ns = notes();
  assert.equal(noteAt(ns, 0.3, 60.3), 0);
  assert.equal(noteAt(ns, 0.3, 61), -1);
  assert.equal(noteAt(ns, 0.55, 60), -1); // in the gap
  assert.equal(noteAt(ns, 0.55, 60, 0.06), 0);
  assert.equal(noteAt(ns, 1, 62.2), 1); // shown on row 62
  assert.equal(noteAt(ns, 1, 63.5, 0, 2), 1);
});

test('a split point slides both halves; the neighbour keeps MIN_NOTE', () => {
  const ns = splitAt(notes(), 1, 0.9)!; // [0.6-0.9][0.9-1.2]
  let out = moveEdge(ns, 1, 't1', 1.0);
  assert.deepEqual([out[1].t1, out[2].t0], [1.0, 1.0]);
  out = moveEdge(ns, 2, 't0', 0.7);
  assert.deepEqual([out[1].t1, out[2].t0], [0.7, 0.7]);
  out = moveEdge(ns, 1, 't1', 5);
  assert.equal(out[1].t1, 1.2 - MIN_NOTE);
  assert.equal(out[2].t0, 1.2 - MIN_NOTE);
  assert.equal(out.length, 4);
});

test('moving a note keeps its length and stops at its neighbours', () => {
  const ns = notes();
  assert.deepEqual(moveNote(ns, 1, 0.2).slice(1, 2).map((n) => [n.t0, n.t1]), [[0.8, 1.4]]);
  const r = moveNote(ns, 1, 1)[1];
  assert.ok(Math.abs(r.t0 - 0.9) < 1e-9 && Math.abs(r.t1 - 1.5) < 1e-9);
  assert.equal(moveNote(ns, 1, -1)[1].t0, 0.5);
  assert.equal(moveNote(ns, 0, -1)[0].t0, 0);
  assert.equal(moveNote(ns, 2, 5, 2.5)[2].t1, 2.5);
  assert.equal(ns[1].t0, 0.6);
});
