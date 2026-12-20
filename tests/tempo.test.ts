import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateTempo, snapBeat, beatsBetween, beatLoop } from '../src/melody/tempo.ts';

const SR = 44100;
/** Drum-machine loop: kick on 1 and 3, snare on 2 and 4, hats on 8ths, plus a sustained pad. */
function groove(bpm: number, dur: number, start: number) {
  const x = new Float32Array(Math.round(dur * SR));
  const beat = 60 / bpm;
  const hit = (t: number, f: number, decay: number, amp: number, noise: boolean) => {
    const i0 = Math.round(t * SR);
    for (let i = 0; i < SR * 0.25 && i0 + i < x.length; i++) {
      const e = amp * Math.exp(-i / (decay * SR));
      x[i0 + i] += e * (noise ? Math.random() * 2 - 1 : Math.sin((2 * Math.PI * f * i) / SR));
    }
  };
  for (let k = 0; start + k * beat / 2 < dur; k++) {
    const t = start + (k * beat) / 2;
    if (k % 2 === 0) hit(t, (k / 2) % 2 === 0 ? 55 : 180, (k / 2) % 2 === 0 ? 0.08 : 0.05, (k / 2) % 2 === 0 ? 0.8 : 0.5, (k / 2) % 2 === 1);
    hit(t, 0, 0.01, 0.15, true);
  }
  for (let i = 0; i < x.length; i++) x[i] += 0.05 * Math.sin((2 * Math.PI * 220 * i) / SR);
  return x;
}

for (const bpm of [72, 96, 120, 140]) {
  test(`finds ${bpm} BPM and the beat phase`, () => {
    const start = 0.37;
    const x = groove(bpm, 20, start);
    const t = estimateTempo([x, x], SR)!;
    // Slow grooves with 8th-note hats read as double time: accepted (the UI has ½× / 2×).
    const ok = Math.abs(t.bpm - bpm) < 1.5 || (bpm < 80 && Math.abs(t.bpm - 2 * bpm) < 3);
    assert.ok(ok, `got ${t.bpm}`);
    const p = 60 / bpm;
    // Some beat of the grid lands on a real beat (half-beat hats may win the phase; then it's off by p/2).
    const off = (((t.first - start) % p) + p) % p;
    assert.ok(Math.min(off, p - off) < 0.03, `phase off by ${off.toFixed(3)} s`);
  });
}

test('snapping and listing beats', () => {
  const t = { bpm: 120, first: 0.25 };
  assert.equal(snapBeat(t, 1.0, 'floor'), 0.75);
  assert.equal(snapBeat(t, 1.0, 'ceil'), 1.25);
  assert.equal(snapBeat(t, 0.75, 'floor'), 0.75);
  assert.deepEqual(beatsBetween(t, 0.5, 1.8), [0.75, 1.25, 1.75]);
});

test('beatLoop: a loop that lands back on the beat', () => {
  const t = { bpm: 120, first: 0.25 }; // beats every 0.5 s from 0.25
  // 3-bar phrase on the grid, 1-bar pre-roll: exactly 4 bars, no overshoot.
  assert.deepEqual(beatLoop(t, 2.25, 8.25, 2), { a: 0.25, b: 8.25 });
  // Off-grid phrase: start on the beat before, end on the beat after.
  assert.deepEqual(beatLoop(t, 2.4, 7.9, 1), { a: 1.25, b: 8.25 });
  // Whole number of beats, so the pulse runs straight through the jump.
  const { a, b } = beatLoop(t, 3.1, 6.6, 1);
  assert.ok(Math.abs(((b - a) / 0.5) - Math.round((b - a) / 0.5)) < 1e-9);
  // No tempo: just the phrase plus pre-roll, no tail.
  assert.deepEqual(beatLoop(null, 2, 5, 1), { a: 1, b: 5 });
});
