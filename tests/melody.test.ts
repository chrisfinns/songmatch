import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeVocal } from '../src/melody/analyze.ts';

const SR = 44100;
const midiToFreq = (m: number) => 440 * Math.pow(2, (m - 69) / 12);

/** A voice-like line: harmonics, 5.5 Hz vibrato (±30¢), short gaps between notes, a rest. */
function sing(line: { midi: number | null; dur: number }[]) {
  const total = line.reduce((s, n) => s + n.dur, 0);
  const out = new Float32Array(Math.ceil(total * SR));
  let t0 = 0;
  let phase = 0;
  for (const n of line) {
    const len = Math.floor(n.dur * SR);
    const sung = Math.floor(len * 0.9); // small breath before the next note
    if (n.midi !== null) {
      for (let i = 0; i < sung; i++) {
        const t = i / SR;
        const f = midiToFreq(n.midi + 0.3 * Math.sin(2 * Math.PI * 5.5 * t));
        phase += (2 * Math.PI * f) / SR;
        const env = Math.min(1, i / 400, (sung - i) / 400);
        let s = 0;
        for (let h = 1; h <= 10; h++) s += Math.sin(h * phase) / h;
        out[Math.floor(t0 * SR) + i] = 0.15 * env * s + 0.002 * (Math.random() * 2 - 1);
      }
    }
    t0 += n.dur;
  }
  return out;
}

test('finds the notes of a sung line, with timing', () => {
  const line = [
    { midi: 60, dur: 0.5 }, { midi: 62, dur: 0.5 }, { midi: 64, dur: 0.25 }, { midi: 67, dur: 0.75 },
    { midi: null, dur: 0.6 },
    { midi: 69, dur: 0.4 }, { midi: 67, dur: 0.4 }, { midi: 57, dur: 0.8 }, { midi: 74, dur: 0.6 },
  ];
  const x = sing(line);
  const { notes, pitch, hop } = analyzeVocal([x, x], SR);
  const want = line.filter((n) => n.midi !== null).map((n) => n.midi);
  assert.deepEqual(notes.map((n) => Math.round(n.midi)), want, JSON.stringify(notes));
  // Onsets within 40 ms.
  let t = 0;
  const starts: number[] = [];
  for (const n of line) { if (n.midi !== null) starts.push(t); t += n.dur; }
  notes.forEach((n, i) => assert.ok(Math.abs(n.t0 - starts[i]) < 0.04, `note ${i} starts at ${n.t0}, want ${starts[i]}`));
  // Rest is unvoiced.
  const restFrame = Math.round(2.3 / hop);
  assert.ok(Number.isNaN(pitch[restFrame]));
});

test('a 3-minute song analyses in reasonable time', () => {
  const x = sing(Array.from({ length: 360 }, (_, i) => ({ midi: 55 + (i % 12), dur: 0.5 })));
  const t = performance.now();
  analyzeVocal([x, x], SR);
  const ms = performance.now() - t;
  console.log(`3 min of vocal analysed in ${(ms / 1000).toFixed(1)} s`);
  assert.ok(ms < 20000);
});

test('cleanPitch drops short octave slips but keeps real leaps', async () => {
  const { cleanPitch } = await import('../src/melody/analyze.ts');
  const p = new Float32Array(100).fill(60);
  for (let i = 40; i < 44; i++) p[i] = 72; // 40 ms octave slip
  for (let i = 70; i < 100; i++) p[i] = 67; // a real leap that holds
  cleanPitch(p);
  for (let i = 40; i < 44; i++) assert.ok(Number.isNaN(p[i]));
  assert.equal(p[39], 60);
  for (let i = 70; i < 100; i++) assert.equal(p[i], 67);
});

test('a note starts where the voice starts, scoop included', () => {
  // Silence, then a 150 ms scoop from G3 up to C4, then C4 held.
  const n = Math.round(1.5 * SR);
  const x = new Float32Array(n);
  let phase = 0;
  for (let i = Math.round(0.5 * SR); i < n; i++) {
    const t = i / SR - 0.5;
    const midi = t < 0.15 ? 55 + (5 * t) / 0.15 : 60 + 0.2 * Math.sin(2 * Math.PI * 5.5 * t);
    phase += (2 * Math.PI * midiToFreq(midi)) / SR;
    let s = 0;
    for (let h = 1; h <= 10; h++) s += Math.sin(h * phase) / h;
    x[i] = 0.15 * Math.min(1, (i - 0.5 * SR) / 300) * s;
  }
  const { notes } = analyzeVocal([x, x], SR);
  assert.equal(notes.length, 1, JSON.stringify(notes));
  assert.equal(Math.round(notes[0].midi), 60);
  assert.ok(Math.abs(notes[0].t0 - 0.5) < 0.03, `starts at ${notes[0].t0}`);
});

function swoop(shape: (t: number) => number, dur: number) {
  const n = Math.round((dur + 1) * SR);
  const x = new Float32Array(n);
  let phase = 0;
  for (let i = Math.round(0.5 * SR); i < Math.round((0.5 + dur) * SR); i++) {
    const t = i / SR - 0.5;
    phase += (2 * Math.PI * midiToFreq(shape(t))) / SR;
    let s = 0;
    for (let h = 1; h <= 10; h++) s += Math.sin(h * phase) / h;
    x[i] = 0.15 * Math.min(1, (i - 0.5 * SR) / 300, ((0.5 + dur) * SR - i) / 300) * s;
  }
  return x;
}

test('a swoop that never settles gets a glide note where it lingers', () => {
  // F3 up to C4 and straight back down, no held pitch at all.
  const x = swoop((t) => (t < 0.18 ? 53 + (7 * t) / 0.18 : 60 - (7 * (t - 0.18)) / 0.18), 0.36);
  const { notes } = analyzeVocal([x, x], SR);
  assert.equal(notes.length, 1, JSON.stringify(notes));
  assert.ok(Math.abs(notes[0].midi - 60) < 1.5, `lingers at ${notes[0].midi}`);
  assert.ok(notes[0].t0 < 0.53, `starts at ${notes[0].t0}`);
});

test('a fall-off after a note belongs to that note', () => {
  // Scoop up to C4, a brief touch, then a long fall: one note, at C4, covering the fall.
  const x = swoop((t) => (t < 0.25 ? 53 + (7 * t) / 0.25 : t < 0.3 ? 60 : 60 - (6 * (t - 0.3)) / 0.2), 0.5);
  const { notes } = analyzeVocal([x, x], SR);
  assert.equal(notes.length, 1, JSON.stringify(notes));
  assert.equal(Math.round(notes[0].midi), 60);
  assert.ok(notes[0].t0 < 0.56 && notes[0].t1 > 0.9, JSON.stringify(notes[0]));
});

test('repeated notes on one pitch are split at the syllable dip', () => {
  // C4 sung twice with a quick, quiet consonant between (loudness dips ~15 dB, pitch never stops).
  const n = Math.round(2 * SR);
  const x = new Float32Array(n);
  let phase = 0;
  for (let i = Math.round(0.5 * SR); i < Math.round(1.5 * SR); i++) {
    const t = i / SR;
    phase += (2 * Math.PI * midiToFreq(60 + 0.2 * Math.sin(2 * Math.PI * 5.5 * t))) / SR;
    const dip = Math.abs(t - 1.0) < 0.03 ? 0.18 : 1;
    let s = 0;
    for (let h = 1; h <= 10; h++) s += Math.sin(h * phase) / h;
    x[i] = 0.15 * dip * Math.min(1, (i - 0.5 * SR) / 300, (1.5 * SR - i) / 300) * s;
  }
  const { notes } = analyzeVocal([x, x], SR);
  assert.equal(notes.length, 2, JSON.stringify(notes));
  assert.ok(notes.every((q) => Math.round(q.midi) === 60));
  assert.ok(Math.abs(notes[1].t0 - 1.0) < 0.04, `second starts at ${notes[1].t0}`);
});

test('a note after a rest starts where the voice gets loud, not where pitch is clear', async () => {
  const { analyzeVocal } = await import('../src/melody/analyze.ts');
  const sr = 44100;
  const x = new Float32Array(sr * 2);
  // 0.5 s silence, 0.15 s breathy noise, then a clean 220 Hz tone.
  let seed = 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  for (let i = Math.round(0.5 * sr); i < Math.round(0.65 * sr); i++) x[i] = 0.25 * rnd();
  for (let i = Math.round(0.65 * sr); i < Math.round(1.6 * sr); i++) x[i] = 0.4 * Math.sin((2 * Math.PI * 220 * i) / sr);
  const { notes } = analyzeVocal([x], sr);
  assert.ok(notes.length >= 1);
  assert.ok(Math.abs(notes[0].t0 - 0.5) < 0.05, `starts at ${notes[0].t0}`);
  assert.ok(Math.abs(notes[0].midi - 57) < 0.5);
});
