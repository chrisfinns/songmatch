import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { findShift, makeMark, place } from '../src/stems.ts';
import { encodeStem } from '../src/split/encode.ts';

const RATE = 44100;
const WASM = new Uint8Array(readFileSync('node_modules/wasm-media-encoders/wasm/mp3.wasm'));

// A few seconds of "singing": a vibrato tone in bursts, plus a little noise.
function voice(n: number, seed = 1): Float32Array[] {
  let r = seed;
  const rnd = () => ((r = (r * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const l = new Float32Array(n);
  const rr = new Float32Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    ph += (2 * Math.PI * 220 * (1 + 0.01 * Math.sin(2 * Math.PI * 5 * t))) / RATE;
    const env = Math.sin(Math.PI * ((t * 1.3) % 1)) ** 2;
    l[i] = 0.4 * env * Math.sin(ph) + 0.02 * rnd();
    rr[i] = 0.4 * env * Math.sin(ph + 0.3) + 0.02 * rnd();
  }
  return [l, rr];
}

/** The stem as a decoder that added `delay` samples (and some noise) might give it back. */
function decoded(chs: Float32Array[], delay: number, noise = 0.003, seed = 7): Float32Array[] {
  let r = seed;
  const rnd = () => ((r = (r * 16807) % 2147483647) / 2147483647) * 2 - 1;
  return chs.map((c) => {
    const out = new Float32Array(c.length + Math.max(0, delay) + 1152);
    for (let i = 0; i < c.length; i++) {
      const j = i + delay;
      if (j >= 0 && j < out.length) out[j] = c[i] + noise * rnd();
    }
    return out;
  });
}

test('the mark finds how far a decoder moved the audio', () => {
  const chs = voice(RATE * 4);
  const mark = makeMark(chs)!;
  assert.ok(mark);
  for (const delay of [0, 529, 1105, 2257, -300, 4000]) assert.equal(findShift(decoded(chs, delay), mark), delay, `delay ${delay}`);
});

test('a quiet stem (-60 dB) marks and lines up as well as a loud one', () => {
  const chs = voice(RATE * 4).map((c) => c.map((v) => v * 0.001));
  const mark = makeMark(chs)!;
  assert.ok(mark);
  assert.ok(Math.max(...mark.samples) > 30000); // stored at full level
  assert.equal(findShift(decoded(chs, 1105, 0.000003), mark), 1105);
});

test('a silent or very short stem has no mark', () => {
  assert.equal(makeMark([new Float32Array(RATE * 3), new Float32Array(RATE * 3)]), null);
  assert.equal(makeMark(voice(5000)), null);
  // Int16 stems (songs stored before MP3) work the same.
  const i16 = voice(RATE * 3).map((c) => Int16Array.from(c, (v) => Math.round(v * 0x7fff)));
  assert.ok(makeMark(i16));
});

test('place moves audio back into place, padding with silence', () => {
  const src = Float32Array.from([1, 2, 3, 4, 5, 6]);
  const out = new Float32Array(4);
  place(src, out, 2);
  assert.deepEqual([...out], [3, 4, 5, 6]);
  place(src, out.fill(0), -1);
  assert.deepEqual([...out], [0, 1, 2, 3]);
  place(src, out.fill(0), 4);
  assert.deepEqual([...out], [5, 6, 0, 0]);
});

test('a stem encodes to 320 kbps MP3 with a mark', async () => {
  const chs = voice(RATE * 3);
  const s = await encodeStem(chs, RATE, WASM);
  assert.equal(s.length, chs[0].length);
  assert.ok(s.mark);
  assert.equal(s.mp3[0], 0xff); // an MPEG frame sync…
  assert.equal(s.mp3[1] & 0xe0, 0xe0);
  assert.equal(s.mp3[2] >> 4, 0b1110); // …at 320 kbps
  const kbps = (s.mp3.length * 8) / 3 / 1000;
  assert.ok(kbps > 310 && kbps < 335, `${kbps} kbps`);
  // Int16 input (converting an older song) gives the same size.
  const again = await encodeStem(chs.map((c) => Int16Array.from(c, (v) => Math.round(v * 0x7fff))), RATE, WASM);
  assert.ok(Math.abs(again.mp3.length - s.mp3.length) < 2000);
});
