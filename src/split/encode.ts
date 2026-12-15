// Encodes stems to MP3 (see src/stems.ts), in the worker or in Node for the tests.

import { createEncoder } from 'wasm-media-encoders';
import { KBPS, makeMark, type Mp3Stem } from '../stems.ts';

type Encoder = Awaited<ReturnType<typeof createEncoder<'audio/mpeg'>>>;
let encoder: Promise<Encoder> | undefined;

/** Encodes one stem. `wasm` is the encoder's mp3.wasm: a URL, or its bytes. */
export async function encodeStem(chs: (Float32Array | Int16Array)[], sampleRate: number, wasm: string | Uint8Array): Promise<Mp3Stem> {
  if (chs.length < 1 || chs.length > 2) throw new Error(`can't encode ${chs.length} channels`);
  const enc = await (encoder ??= createEncoder('audio/mpeg', wasm).catch((e) => { encoder = undefined; throw e; }));
  enc.configure({ sampleRate, channels: chs.length as 1 | 2, bitrate: KBPS, outputSampleRate: sampleRate as 44100 });
  const n = chs[0].length;
  const BLOCK = 1 << 16;
  const scratch = chs.map(() => new Float32Array(BLOCK));
  const parts: Uint8Array[] = [];
  const keep = (b: Uint8Array) => b.length && parts.push(b.slice()); // the encoder owns b
  for (let i = 0; i < n; i += BLOCK) {
    const m = Math.min(BLOCK, n - i);
    keep(enc.encode(chs.map((c, k) => toFloat(c.subarray(i, i + m), scratch[k]))));
  }
  keep(enc.finalize());
  const mp3 = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  parts.reduce((at, p) => (mp3.set(p, at), at + p.length), 0);
  return { mp3, length: n, mark: makeMark(chs) };
}

/** As floats in -1…1 (the encoder wants nothing outside that). */
function toFloat(src: Float32Array | Int16Array, dst: Float32Array) {
  if (src instanceof Int16Array) for (let i = 0; i < src.length; i++) dst[i] = src[i] / 0x8000;
  else for (let i = 0; i < src.length; i++) dst[i] = Math.max(-1, Math.min(1, src[i]));
  return dst.subarray(0, src.length);
}

