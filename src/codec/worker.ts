// The MP3 encoder (src/codec/mp3.ts): LAME, compiled to WebAssembly by
// wasm-media-encoders (MIT; LAME is LGPL). mp3.wasm sits next to this file in dist/.
//
//   in:  { id, channels: Int16Array[], sampleRate }
//   out: { id, stem: Mp3Stem } or { id, error }

import { createEncoder } from 'wasm-media-encoders';
import { pickSync, type Mp3Stem } from './mp3.ts';

const VBR_QUALITY = 2; // LAME -V2: about 190 kb/s, transparent for practice
const CHUNK = 1152 * 256; // samples per encode() call

const encoder = createEncoder('audio/mpeg', new URL('mp3.wasm', location.href).href);

self.onmessage = async (e: MessageEvent) => {
  const { id, channels, sampleRate } = e.data as { id: number; channels: Int16Array[]; sampleRate: number };
  try {
    const enc = await encoder;
    // From here on it all runs at once, so two stems never share the encoder.
    enc.configure({ sampleRate, channels: channels.length as 1 | 2, vbrQuality: VBR_QUALITY });
    const n = channels[0].length;
    const parts: Uint8Array[] = [];
    const f = channels.map(() => new Float32Array(CHUNK));
    for (let s = 0; s < n; s += CHUNK) {
      const len = Math.min(CHUNK, n - s);
      channels.forEach((c, k) => { for (let i = 0; i < len; i++) f[k][i] = c[s + i] / 0x8000; });
      parts.push(enc.encode(f.map((x) => x.subarray(0, len))).slice()); // the encoder owns what it returns
    }
    parts.push(enc.finalize().slice());
    const mp3 = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
    let at = 0;
    for (const p of parts) { mp3.set(p, at); at += p.length; }
    const stem: Mp3Stem = { mp3, length: n, sync: pickSync(channels) };
    postMessage({ id, stem }, [mp3.buffer, stem.sync.ref.buffer] as any);
  } catch (err: any) {
    postMessage({ id, error: err?.message || String(err) });
  }
};
