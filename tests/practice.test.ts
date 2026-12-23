import test from 'node:test';
import assert from 'node:assert/strict';
import { gradeTake, collapse } from '../src/practice/grade.ts';
import { detectPhrases, MIN_PHRASE, movePhraseEdge, phraseRows, record, status, notesIn } from '../src/practice/phrases.ts';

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

test('gradeLine: matching contour scores high, even late, an octave down, or loose in time', async () => {
  const { gradeLine } = await import('../src/practice/grade.ts');
  const hop = 0.01;
  // Melody: 1 s at 60, slide to 64, 1 s at 64, then 0.5 s at 62 (frames 0–300).
  const target = new Float32Array(300).fill(NaN);
  for (let i = 0; i < 300; i++) target[i] = i < 100 ? 60 : i < 120 ? 60 + (i - 100) / 5 : i < 220 ? 64 : i < 250 ? 62 : NaN;
  const g0 = gradeLine(target, undefined, hop, 0, 300, target, hop, 0);
  assert.ok(g0.score > 0.99, `exact ${g0.score}`);
  const late = gradeLine(target, undefined, hop, 0, 300, target.map((m) => m - 12), hop, 0.3, 'easy');
  assert.ok(late.score > 0.95, `late+octave ${late.score}`);
  assert.ok(Math.abs(late.shift - 0.3) < 0.06, `shift ${late.shift}`);
  // Normal: 0.25 s late is fine; 0.6 s late is not.
  assert.ok(gradeLine(target, undefined, hop, 0, 300, target, hop, 0.25).score > 0.95);
  assert.ok(gradeLine(target, undefined, hop, 0, 300, target, hop, 0.6).score < 0.8);
  // 30 cents flat: full credit on Normal, partial on Strict.
  const flat30 = target.map((m) => m - 0.3);
  assert.ok(gradeLine(target, undefined, hop, 0, 300, flat30, hop, 0).score > 0.95);
  const st = gradeLine(target, undefined, hop, 0, 300, flat30, hop, 0, 'strict').score;
  assert.ok(st < 0.9 && st > 0.5, `strict 30c ${st}`);
  // 60 cents off: fails Normal.
  assert.ok(gradeLine(target, undefined, hop, 0, 300, target.map((m) => m + 0.6), hop, 0).score < 0.6);
  const sharp = gradeLine(target, undefined, hop, 0, 300, target.map((m) => m + 2), hop, 0, 'easy');
  assert.ok(sharp.score < 0.4, `a tone sharp ${sharp.score}`); // still crosses the right pitches in slides
  const flat = gradeLine(target, undefined, hop, 0, 300, new Float32Array(300).fill(67), hop, 0);
  assert.ok(flat.score < 0.05, `one wrong pitch throughout ${flat.score}`);
  // Sung 30 % slower: drifts up to 0.75 s by the end; slack + shift absorb most of it.
  // (Slides aren't graded, so the drift only shows on the level parts.)
  const slow = new Float32Array(390).fill(NaN);
  for (let k = 0; k < 390; k++) slow[k] = target[Math.floor(k / 1.3)];
  const s = gradeLine(target, undefined, hop, 0, 300, slow, hop, 0, 'easy');
  assert.ok(s.score > 0.85, `slower ${s.score}`);
  const sn = gradeLine(target, undefined, hop, 0, 300, slow, hop, 0).score;
  assert.ok(sn < s.score, `normal is stricter on drifting rhythm ${sn}`);
  const none = gradeLine(target, undefined, hop, 0, 300, new Float32Array(300).fill(NaN), hop, 0);
  assert.equal(none.score, 0);
  assert.equal(none.sungAny, false);
});

test('gradeLine: weak frames (phrase tails) count less', async () => {
  const { gradeLine } = await import('../src/practice/grade.ts');
  const target = new Float32Array(200).fill(62);
  const strength = Float32Array.from({ length: 200 }, (_, i) => (i < 150 ? 1 : 0));
  const sung = Float32Array.from({ length: 200 }, (_, i) => (i < 150 ? 62 : NaN)); // dropped the faded tail
  const g = gradeLine(target, strength, 0.01, 0, 200, sung, 0.01, 0);
  assert.ok(g.score > 0.9, `${g.score}`);
});

test('custom grading: tighter tolerance, pass mark and mastery count', async () => {
  const { gradeLine } = await import('../src/practice/grade.ts');
  const target = new Float32Array(100).fill(60);
  const flat20 = target.map((m) => m - 0.2);
  const loose = gradeLine(target, undefined, 0.01, 0, 100, flat20, 0.01, 0, 'normal').score;
  const tight = gradeLine(target, undefined, 0.01, 0, 100, flat20, 0.01, 0, { full: 0.1, zero: 0.3, slack: 0.04, maxShift: 0.08 }).score;
  assert.ok(loose > 0.99 && tight < 0.6, `${loose} ${tight}`);
  let p = detectPhrases([N(60, 0, 2)], null)[0];
  p = record(p, 0.85, 0.9);
  assert.equal(p.attempts[0].pass, false);
  p = record(p, 0.95, 0.9); p = record(p, 0.95, 0.9); p = record(p, 0.95, 0.9);
  assert.equal(status(p), 'mastered');
  assert.equal(status(p, 5), 'practice');
});

test('gradeLine: slides between notes are not graded, level parts and vibrato are', async () => {
  const { gradeLine, slideMask } = await import('../src/practice/grade.ts');
  const hop = 0.01;
  // 1 s at 60, a fast slide up to 64 in 0.1 s (40 st/s), 1 s at 64.
  const target = Float32Array.from({ length: 210 }, (_, i) => (i < 100 ? 60 : i < 110 ? 60 + (i - 100) * 0.4 : 64));
  // Sung: level parts right, the slide wrong (held low, then jumped late).
  const sung = Float32Array.from({ length: 210 }, (_, i) => (i < 108 ? 60 : i < 112 ? 67 : 64));
  const g = gradeLine(target, undefined, hop, 0, 210, sung, hop, 0, 'strict');
  assert.ok(g.score > 0.99, `slide skipped ${g.score}`);
  assert.ok(g.skipped > 0.03 && g.skipped < 0.15, `skipped ${g.skipped}`);
  assert.ok(Number.isNaN(g.credit[105]) && g.credit[50] === 1, 'slide frames carry no credit');
  const all = gradeLine(target, undefined, hop, 0, 210, sung, hop, 0, { ...LEVELS_STRICT, slide: 0 });
  assert.ok(all.score < g.score && all.skipped === 0, `slide: 0 grades it all ${all.score}`);
  // A sung ±½-semitone vibrato at 5.5 Hz is a held note, not a slide.
  const vib = Float32Array.from({ length: 200 }, (_, i) => 62 + 0.5 * Math.sin(2 * Math.PI * 5.5 * i * hop));
  assert.equal(slideMask(vib, hop, 0, 200, 15).reduce((s, v) => s + v, 0), 0);
  // A phrase that is nearly all slide is graded whole.
  const ramp = Float32Array.from({ length: 40 }, (_, i) => 60 + i * 0.3);
  assert.equal(gradeLine(ramp, undefined, hop, 0, 40, ramp, hop, 0).skipped, 0);
});
const LEVELS_STRICT = { full: 0.25, zero: 0.6, slack: 0.06, maxShift: 0.15 };

const P = (id: string, t0: number, t1: number) => ({ id, t0, t1, streak: 2, attempts: [] });

test('moving a phrase end leaves the others alone, even where they overlap', () => {
  const ps = [P('a', 0, 4), P('b', 4, 8)];
  const out = movePhraseEdge(ps, 'a', 't1', 6);
  assert.deepEqual(out, [P('a', 0, 6), P('b', 4, 8)]);
  assert.deepEqual(ps[0], P('a', 0, 4)); // the list passed in is untouched
});

test('a phrase end stops short of the other end and at the ends of the song', () => {
  const ps = [P('a', 2, 4)];
  assert.equal(movePhraseEdge(ps, 'a', 't0', 9)[0].t0, 4 - MIN_PHRASE);
  assert.equal(movePhraseEdge(ps, 'a', 't1', 0)[0].t1, 2 + MIN_PHRASE);
  assert.equal(movePhraseEdge(ps, 'a', 't0', -3)[0].t0, 0);
  assert.equal(movePhraseEdge(ps, 'a', 't1', 99, 10)[0].t1, 10);
});

test('phrases stay in song order when a start passes another', () => {
  const out = movePhraseEdge([P('a', 0, 4), P('b', 4, 8)], 'a', 't0', 3);
  assert.deepEqual(movePhraseEdge(out, 'b', 't0', 1).map((p) => p.id), ['b', 'a']);
});

test('overlapping phrases get rows of their own; a shared beat does not count', () => {
  assert.deepEqual(phraseRows([P('a', 0, 4), P('b', 3.5, 8), P('c', 8, 12)]), [{ row: 0, of: 1 }, { row: 0, of: 1 }, { row: 0, of: 1 }]);
  assert.deepEqual(
    phraseRows([P('a', 0, 8), P('b', 2, 4), P('c', 5, 7), P('d', 10, 12)]),
    [{ row: 0, of: 2 }, { row: 1, of: 2 }, { row: 1, of: 2 }, { row: 0, of: 1 }],
  );
});
