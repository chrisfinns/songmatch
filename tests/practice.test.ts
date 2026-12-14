import test from 'node:test';
import assert from 'node:assert/strict';
import { gradeTake, collapse } from '../src/practice/grade.ts';
import { detectPhrases, record, status, notesIn } from '../src/practice/phrases.ts';

const N = (midi: number, t0: number, t1 = t0 + 0.3, glide = false) => ({ midi, t0, t1, ...(glide ? { glide } : {}) });
const line = [N(65, 0), N(67, 0.4), N(65, 0.8), N(62, 1.2), N(60, 1.6)];

test('a clean take scores 100%, rhythm ignored', () => {
  const sung = line.map((n, i) => ({ ...n, t0: i * 0.7 + 0.2, t1: i * 0.7 + 0.6, midi: n.midi + 0.2 }));
  const g = gradeTake(line, sung);
  assert.equal(g.score, 1);
  assert.equal(g.octave, 0);
});

test('an octave lower is fine', () => {
  const g = gradeTake(line, line.map((n) => ({ ...n, midi: n.midi - 12 })));
  assert.equal(g.score, 1);
  assert.equal(g.octave, 12);
});

test('a flat note and a missing note are misses, the rest still line up', () => {
  const sung = [N(65, 0), N(66.3, 0.4), /* 65 skipped */ N(62, 1.2), N(60, 1.6)];
  const g = gradeTake(line, sung);
  assert.deepEqual(g.notes.map((n) => n.hit), [true, false, false, true, true]);
  assert.equal(g.score, 3 / 5);
});

test('repeated notes may be sung legato', () => {
  const target = [N(60, 0), N(60, 0.3), N(60, 0.6), N(62, 0.9)];
  const sung = [N(60, 0, 0.85), N(62, 0.9)];
  assert.equal(collapse(target).length, 2);
  assert.equal(gradeTake(target, sung).score, 1);
});

test('glides are graded leniently', () => {
  const target = [N(60, 0), N(64, 0.4, 0.7, true)];
  assert.equal(gradeTake(target, [N(60, 0), N(65.2, 0.4)]).score, 1);
  assert.equal(gradeTake(target, [N(60, 0), N(66, 0.4)]).score, 0.5);
});

test('phrases split at rests, snap to beats, and track mastery', () => {
  const notes = [N(60, 1.0), N(62, 1.4), N(64, 1.8, 2.3), /* rest */ N(65, 3.5), N(64, 3.9), N(62, 4.3, 5.0)];
  const ps = detectPhrases(notes, { bpm: 120, first: 0 });
  assert.equal(ps.length, 2);
  assert.deepEqual([ps[0].t0, ps[0].t1, ps[1].t0, ps[1].t1], [0.5, 2.5, 3.0, 5.5]);
  assert.equal(notesIn(notes, ps[1]).length, 3);
  let p = ps[0];
  assert.equal(status(p), 'new');
  p = record(p, 0.9); p = record(p, 0.5);
  assert.equal(status(p), 'practice');
  p = record(p, 1); p = record(p, 0.8); p = record(p, 0.85);
  assert.equal(status(p), 'mastered');
});

test('a very short phrase joins its nearer neighbour', () => {
  const notes = [N(60, 0, 1.5), N(62, 2.2, 2.5), N(64, 4, 6)];
  const ps = detectPhrases(notes, null);
  assert.equal(ps.length, 2);
  assert.ok(ps[0].t1 > 2.5);
});
