// Song stems are kept as MP3 (LAME V2 VBR, about 190 kb/s): a 3-minute song
// takes about 9 MB instead of 60 MB as 16-bit audio, in the browser and in
// .songmatch files. Encoding runs in a worker (src/codec/worker.ts: LAME
// compiled to WebAssembly); decoding is the browser's own.
//
// Decoded MP3 starts late, by a delay that depends on the decoder (1105
// samples in Chromium; others trim some or all of it). The pitch track and
// notes were found on the original audio, so each stem keeps a short slice of
// its original and the decoded audio is lined up with that again.

export type Sync = { at: number; ref: Int16Array }; // mono mix of the original, from sample `at`
export type Mp3Stem = { mp3: Uint8Array; length: number; sync: Sync };

export const SYNC_LEN = 4096;
const MIN_LAG = -1024; // in case a decoder trims more than its own delay
const MAX_LAG = 3072;
const SURE = 0.8; // correlation needed to trust a lag
const LAG_KEY = 'songmatch-mp3-lag';

/** The loudest SYNC_LEN-sample stretch of the stem (mono mix), to line up
 *  by; only stretches starting in [from, to) if given. */
export function pickSync(chs: Int16Array[], from = 0, to = Infinity): Sync {
  const n = chs[0].length;
  const mono = (i: number) => (chs.length > 1 ? (chs[0][i] + chs[1][i]) >> 1 : chs[0][i]);
  const first = Math.max(-MIN_LAG, from);
  const last = Math.min(n - SYNC_LEN - MAX_LAG, to);
  let at = Math.max(0, Math.min(first, n - SYNC_LEN));
  let best = -1;
  for (let s = first; s <= last; s += SYNC_LEN / 2) {
    let e = 0;
    for (let i = s; i < s + SYNC_LEN; i += 4) e += mono(i) * mono(i);
    if (e > best) { best = e; at = s; }
  }
  const ref = new Int16Array(Math.min(SYNC_LEN, n - at));
  for (let i = 0; i < ref.length; i++) ref[i] = mono(at + i);
  return { at, ref };
}

/** Where the original's sync slice sits in the decoded audio, relative to
 *  where it was: the lag, and how alike they are there (correlation, 0–1). */
export function findLag(decoded: ArrayLike<number>[], sync: Sync): { lag: number; score: number } {
  const { at, ref } = sync;
  const L = ref.length;
  const from = Math.max(MIN_LAG, -at);
  const to = Math.min(MAX_LAG, decoded[0].length - L - at);
  if (!L || to < from) return { lag: 0, score: 0 };
  // The decoded mono mix over every place the slice could be.
  const lo = at + from, hi = at + to + L;
  const d = new Float32Array(hi - lo);
  for (let i = 0; i < d.length; i++) d[i] = decoded.length > 1 ? (decoded[0][lo + i] + decoded[1][lo + i]) / 2 : decoded[0][lo + i];
  let rr = 0;
  for (let i = 0; i < L; i++) rr += ref[i] * ref[i];
  let dd = 0; // energy of the decoded window, slid along
  for (let i = 0; i < L; i++) dd += d[i] * d[i];
  let best = { lag: 0, score: 0 };
  for (let k = 0; k <= to - from; k++) {
    if (k > 0) dd += d[k + L - 1] ** 2 - d[k - 1] ** 2;
    let s = 0;
    for (let i = 0; i < L; i++) s += ref[i] * d[k + i];
    const score = rr && dd > 1e-12 ? s / Math.sqrt(rr * dd) : 0;
    if (score > best.score) best = { lag: from + k, score };
  }
  return best;
}

/** Checks decoded audio against the original it came from, near the start,
 *  middle and end: how far off it is at each (in samples; 0 is lined up), or
 *  null where it's too quiet to tell. Off anywhere means it isn't lined up;
 *  off by more at the end than the start would mean it drifts. */
export function offsets(original: Int16Array[], decoded: Int16Array[]): (number | null)[] {
  const n = original[0].length;
  return [0, 1, 2].map((k) => {
    const sync = pickSync(original, Math.floor((k * n) / 3), Math.floor(((k + 1) * n) / 3));
    const { lag, score } = findLag(decoded, sync);
    return score >= SURE ? lag : null;
  });
}

/** The decoded audio moved back by `lag` samples, cut to `length`, as 16-bit. */
export function align(decoded: Float32Array[], lag: number, length: number): Int16Array[] {
  return decoded.map((d) => {
    const out = new Int16Array(length);
    for (let i = 0; i < length; i++) {
      const v = d[i + lag];
      if (v !== undefined) out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 0x8000)));
    }
    return out;
  });
}

/** Decodes a stem back to 16-bit audio, lined up with the original. */
export async function decodeStem(stem: Mp3Stem, sampleRate: number): Promise<Int16Array[]> {
  // decodeAudioData takes the buffer over, so it gets a copy.
  const buf = await new OfflineAudioContext(1, 1, sampleRate).decodeAudioData(stem.mp3.slice().buffer);
  const chs = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
  let { lag, score } = findLag(chs, stem.sync);
  // A near-silent stem has nothing to line up by: use this browser's lag from
  // a stem that had (it's the decoder's, the same for every song).
  if (score >= SURE) localStorage.setItem(LAG_KEY, String(lag));
  else lag = Number(localStorage.getItem(LAG_KEY) ?? 0);
  return align(chs, lag, stem.length);
}

// ---------------------------------------------------------------- encoding, in a worker

let worker: Worker | null = null;
let nextId = 0;
const waiting = new Map<number, { resolve: (s: Mp3Stem) => void; reject: (e: Error) => void }>();

/** Encodes a stem as MP3 in the codec worker. The audio is copied, not taken. */
export function encodeStem(chs: Int16Array[], sampleRate: number): Promise<Mp3Stem> {
  if (!worker) {
    worker = new Worker('codec-worker.js', { type: 'module' });
    worker.onmessage = (e) => {
      const { id, stem, error } = e.data;
      const w = waiting.get(id);
      waiting.delete(id);
      if (error) w?.reject(new Error(error));
      else w?.resolve(stem);
    };
    worker.onerror = (e) => {
      for (const w of waiting.values()) w.reject(new Error(e.message || 'the MP3 encoder failed to start'));
      waiting.clear();
      worker = null;
    };
  }
  const id = nextId++;
  const copy = chs.map((c) => c.slice());
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    worker!.postMessage({ id, channels: copy, sampleRate }, copy.map((c) => c.buffer));
  });
}
