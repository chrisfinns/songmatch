import test from 'node:test';
import assert from 'node:assert/strict';
import { eventsBetween, runEnd, type Run } from '../src/playback/notes.ts';
import { gradeNotes, noteLine, NOTE_HIT } from '../src/practice/grade.ts';

const N = (midi: number, t0: number, t1: number) => ({ midi, t0, t1 });
const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;
const notes = [N(60.2, 1, 1.5), N(62, 1.5, 2), N(64, 2.5, 3.5), N(65, 4, 4.2)];

/** Every event, fed in windows of `step` s as the app's scheduler does. */
function feed(run: Run, until: number, step = 0.05) {
  const out = [];
  for (let c = run.when; c < until; c += step) out.push(...eventsBetween(notes, run, c, c + step));
  return out;
}

test('a run strikes each note at its time, held for its length, on its key', () => {
  const ev = feed({ when: 10, from: 0, to: 5, rate: 1, level: 0.5 }, 16);
  assert.deepEqual(ev.map((e) => e.midi), [60, 62, 64, 65]);
  assert.ok(ev.every((e, i) => close(e.when, 10 + notes[i].t0) && close(e.hold, notes[i].t1 - notes[i].t0) && e.level === 0.5));
});

test('windows never repeat or drop a note, however they fall', () => {
  const run: Run = { when: 3, from: 0.7, to: 4.1, rate: 0.8, level: 1 };
  for (const step of [0.013, 0.05, 0.3, 7]) assert.equal(feed(run, 9, step).length, 4, `step ${step}`); // the F cut short at 4.1 s
});

test('slowed down: later and longer, same keys', () => {
  const ev = feed({ when: 0, from: 1, to: 3, rate: 0.5, level: 1 }, 6);
  assert.deepEqual(ev.map((e) => [e.midi, e.when, e.hold]), [[60, 0, 1], [62, 1, 1], [64, 3, 1]]); // the last cut at song 3 s
});

test('starting inside a note sounds the rest of it, unless almost none is left', () => {
  const mid = feed({ when: 0, from: 2.7, to: 5, rate: 1, level: 1 }, 3);
  assert.ok(close(mid[0].when, 0) && close(mid[0].hold, 0.8) && mid[0].midi === 64);
  const tail = feed({ when: 0, from: 3.4, to: 5, rate: 1, level: 1 }, 3);
  assert.deepEqual(tail.map((e) => e.midi), [65]); // 0.1 s of the E left: not struck
});

test('a loop goes round, striking the notes each time', () => {
  // Loop song [0.9, 2.2) starting from 1.6: first 1.6–2.2, then 0.9–2.2 again and again.
  const run: Run = { when: 0, from: 1.6, to: Infinity, rate: 1, loop: { a: 0.9, b: 2.2 }, level: 1 };
  assert.equal(runEnd(run), Infinity);
  const ev = feed(run, 3.2);
  // Pass 0: D (from 1.6, 0.4 s left). Pass 1 at 0.6: C at 0.7, D at 1.2. Pass 2 at 1.9: C at 2.0, D at 2.5.
  assert.deepEqual(ev.map((e) => e.midi), [62, 60, 62, 60, 62]);
  assert.deepEqual(ev.map((e) => +e.when.toFixed(6)), [0, 0.7, 1.2, 2, 2.5]);
  // Jumping straight to a window far on finds the right time round.
  const far = eventsBetween(notes, run, 0.6 + 100 * 1.3, 0.6 + 101 * 1.3);
  assert.deepEqual(far.map((e) => +(e.when - 0.6 - 100 * 1.3).toFixed(6)), [0.1, 0.6]);
});

test('noteLine: each note its key, NaN between', () => {
  const l = noteLine(notes, 0.01, 500);
  assert.equal(l[100], 60); // 60.2 is drawn and played as C
  assert.equal(l[149], 60);
  assert.equal(l[150], 62);
  assert.ok(Number.isNaN(l[200]) && Number.isNaN(l[249]));
  assert.equal(l[250], 64);
  assert.ok(Number.isNaN(l[499]));
});

test('gradeNotes: on the notes scores 100%, any octave', () => {
  const hop = 0.01;
  const sung = noteLine(notes, hop, 450).map((m) => m - 12);
  const g = gradeNotes(notes, hop, 0.9, 4.3, sung, hop, 0);
  assert.ok(g.score > 0.99, `${g.score}`);
  assert.equal(g.notes.length, 4);
  assert.equal(g.hits, 4);
});

test('gradeNotes: every note counts the same, short or long', () => {
  const hop = 0.01;
  // The long E sung a tone sharp, the rest right: 3 of 4 notes.
  const sung = noteLine(notes, hop, 450).map((m, i) => (i >= 250 && i < 350 ? m + 2 : m));
  const g = gradeNotes(notes, hop, 0.9, 4.3, sung, hop, 0);
  assert.ok(Math.abs(g.score - 0.75) < 0.02, `${g.score}`);
  assert.deepEqual(g.notes.map((r) => r.credit >= NOTE_HIT), [true, true, false, true]);
  assert.equal(g.hits, 3);
  // Only the short F wrong instead: still a whole note's worth.
  const f = noteLine(notes, hop, 450).map((m, i) => (i >= 400 ? m - 2 : m));
  const gf = gradeNotes(notes, hop, 0.9, 4.3, f, hop, 0);
  assert.ok(gf.score < 0.8 && gf.score > 0.7, `${gf.score}`);
});

test('gradeNotes: gliding between notes inside the timing slack still hits them', () => {
  const hop = 0.01;
  // Singer reaches each new key 80 ms late, sliding over from the last one.
  const exact = noteLine(notes, hop, 450);
  const sung = exact.map((m, i) => (i >= 150 && i < 158 ? 60 + (i - 150) / 4 : m));
  const g = gradeNotes(notes, hop, 0.9, 4.3, sung, hop, 0);
  assert.equal(g.hits, 4);
  assert.ok(g.score > 0.97, `${g.score}`);
});

test('gradeNotes: notes mostly outside the phrase are left out; none at all scores 0', () => {
  const hop = 0.01;
  const sung = noteLine(notes, hop, 450);
  // [1.4, 3.0): the C is 80% outside, the D inside, the E half inside.
  const g = gradeNotes(notes, hop, 1.4, 3.0, sung, hop, 0);
  assert.deepEqual(g.notes.map((r) => r.midi), [62, 64]);
  const none = gradeNotes(notes, hop, 5, 6, sung, hop, 0);
  assert.equal(none.notes.length, 0);
  assert.equal(none.score, 0);
});
