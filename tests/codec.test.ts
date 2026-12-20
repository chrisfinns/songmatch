import test from 'node:test';
import assert from 'node:assert/strict';
import { align, findLag, offsets, pickSync, SYNC_LEN } from '../src/codec/mp3.ts';

// A few seconds of something song-like: quiet, then louder tones and noise.
function stereo(n: number): Int16Array[] {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);
  return [0, 1].map((c) =>
    Int16Array.from({ length: n }, (_, i) => {
      const loud = i > n / 2 ? 1 : 0.05;
      return Math.round(loud * (6000 * Math.sin((2 * Math.PI * (220 + 110 * c) * i) / 44100) + 4000 * rnd()));
    }),
  );
}

// What a decoder hands back: the audio `delay` samples late, a little off.
const decoded = (chs: Int16Array[], delay: number, extra = 1500) =>
  chs.map((c) => {
    const d = new Float32Array(c.length + delay + extra);
    for (let i = 0; i < c.length; i++) d[i + delay] = c[i] / 0x8000 + (Math.sin(i * 0.37) * 50) / 0x8000;
    return d;
  });

test('the sync slice is taken from where the song is loud', () => {
  const chs = stereo(44100 * 3);
  const { at, ref } = pickSync(chs);
  assert.equal(ref.length, SYNC_LEN);
  assert.ok(at > 44100 * 1.5, `at ${at}`);
  assert.equal(ref[10], (chs[0][at + 10] + chs[1][at + 10]) >> 1);
});

test('decoded audio is lined up again, whatever the decoder delay', () => {
  const chs = stereo(44100 * 3);
  const sync = pickSync(chs);
  for (const delay of [0, 529, 576, 1105, 2000]) {
    const d = decoded(chs, delay);
    const { lag, score } = findLag(d, sync);
    assert.equal(lag, delay);
    assert.ok(score > 0.95, `score ${score}`);
    const back = align(d, lag, chs[0].length);
    assert.equal(back[0].length, chs[0].length);
    for (const i of [0, 1000, 70000, chs[0].length - 1]) assert.ok(Math.abs(back[1][i] - chs[1][i]) <= 60, `sample ${i}`);
  }
});

test('a decoder that trims too much is lined up too', () => {
  const chs = stereo(44100 * 2);
  const d = chs.map((c) => Float32Array.from(c.subarray(300), (v) => v / 0x8000));
  const { lag } = findLag(d, pickSync(chs));
  assert.equal(lag, -300);
  const back = align(d, lag, chs[0].length);
  assert.equal(back[0][299], 0); // nothing to give back there
  assert.equal(back[0][5000], chs[0][5000]);
});

test('silence gives no lag to trust', () => {
  const chs = [new Int16Array(30000), new Int16Array(30000)];
  assert.equal(findLag(decoded(chs, 1105), pickSync(chs)).score, 0);
});

test('short audio still gets a sync slice', () => {
  const chs = stereo(3000);
  const { at, ref } = pickSync(chs);
  assert.ok(at >= 0 && at + ref.length <= 3000);
});

test('lined-up audio checks out at the start, middle and end; shifted or drifting audio doesn’t', () => {
  const chs = stereo(44100 * 6);
  const shifted = (k: number) => align(decoded(chs, 1105), 1105 - k, chs[0].length);
  assert.deepEqual(offsets(chs, shifted(0)), [0, 0, 0]);
  assert.deepEqual(offsets(chs, shifted(3)), [3, 3, 3]);
  // Drift: the later half runs late.
  const drift = chs.map((c) => Int16Array.from(c, (_, i) => (i < c.length / 2 ? c[i] : c[i - 40] ?? 0)));
  const o = offsets(chs, drift);
  assert.equal(o[0], 0);
  assert.equal(o[2], 40);
});

test('silence can’t be checked', () => {
  const chs = [new Int16Array(44100 * 2), new Int16Array(44100 * 2)];
  assert.deepEqual(offsets(chs, chs), [null, null, null]);
});
