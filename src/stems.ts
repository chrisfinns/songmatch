// How a stem is stored: as an MP3 at 320 kbps, about 2.4 MB a minute against
// 10.6 MB as 16-bit PCM. Songs stored before that hold 16-bit PCM
// ({ channels }) until they're converted.
//
// MP3 decoders don't agree on how much they add at the start (encoder delay,
// priming, a skipped first frame), and the stems have to line up with the melody
// to the millisecond. So each stem keeps a short piece of its own audio, the
// mark, and where it was. After decoding, the mark is found again and the audio
// is shifted back into place, whatever the decoder did.
//
// Encoding (src/split/encode.ts) runs in a worker; decoding needs Web Audio.

export const KBPS = 320;
export type Mark = { at: number; samples: Int16Array };
export type Mp3Stem = { mp3: Uint8Array; length: number; mark: Mark | null };
export type PcmStem = { channels: Int16Array[] };
export type StoredStem = Mp3Stem | PcmStem;

const MARK = 4096; // samples in the mark
const SEARCH = 4096; // how far a decoder may have moved the audio, either way

export const isMp3 = (s: StoredStem): s is Mp3Stem => 'mp3' in s;
export const stemBytes = (s: StoredStem) =>
  isMp3(s) ? s.mp3.byteLength + (s.mark?.samples.byteLength ?? 0) : s.channels.reduce((a, c) => a + c.byteLength, 0);

const mono = (chs: ArrayLike<number>[], i: number) => {
  let s = 0;
  for (const c of chs) s += c[i];
  return s / chs.length;
};

/** The mark: the busiest stretch of the stem (most high-frequency energy, so it
 *  can't be mistaken for a copy of itself a pitch period away), as mono 16-bit,
 *  scaled to full level so a quiet stem marks as well as a loud one. null if the
 *  stem is too short or silent (below about -100 dBFS). */
export function makeMark(chs: (Float32Array | Int16Array)[]): Mark | null {
  const scale = chs[0] instanceof Int16Array ? 1 / 0x8000 : 1;
  const n = chs[0].length;
  let best = -1;
  let bestE = 0;
  for (let at = SEARCH; at + MARK + SEARCH <= n; at += MARK / 2) {
    let e = 0;
    let prev = mono(chs, at - 1);
    for (let i = at; i < at + MARK; i++) {
      const x = mono(chs, i);
      e += (x - prev) * (x - prev);
      prev = x;
    }
    if (e > bestE) { bestE = e; best = at; }
  }
  if (best < 0 || bestE * scale * scale < MARK * 1e-10) return null;
  let peak = 0;
  for (let i = 0; i < MARK; i++) peak = Math.max(peak, Math.abs(mono(chs, best + i)));
  const samples = new Int16Array(MARK);
  for (let i = 0; i < MARK; i++) samples[i] = Math.round((mono(chs, best + i) / peak) * 0x7fff);
  return { at: best, samples };
}

/** How many samples later than the original the mark sits in `chs`. */
export function findShift(chs: Float32Array[], mark: Mark): number {
  const m = Float32Array.from(mark.samples, (v) => v / 0x8000);
  const n = chs[0].length;
  const lo = Math.max(-SEARCH, -mark.at);
  const hi = Math.min(SEARCH, n - MARK - mark.at);
  if (hi < lo) return 0;
  // Mono of the decoded audio over the whole search range.
  const x = new Float32Array(hi - lo + MARK);
  for (let i = 0; i < x.length; i++) x[i] = mono(chs, mark.at + lo + i);
  let energy = 0;
  for (let i = 0; i < MARK; i++) energy += x[i] * x[i];
  let best = 0;
  let bestScore = -Infinity;
  for (let d = lo; d <= hi; d++) {
    const o = d - lo;
    if (d > lo) energy += x[o + MARK - 1] ** 2 - x[o - 1] ** 2;
    let dot = 0;
    for (let i = 0; i < MARK; i++) dot += m[i] * x[o + i];
    const score = dot / Math.sqrt(Math.max(energy, 1e-12));
    if (score > bestScore) { bestScore = score; best = d; }
  }
  return best;
}

/** Copies `src` into `out` moved `shift` samples earlier; the rest of `out` stays silent. */
export function place(src: Float32Array, out: Float32Array, shift: number) {
  const from = Math.max(0, shift);
  const to = Math.max(0, -shift);
  out.set(src.subarray(from, from + out.length - to), to);
}

function pcmBuffer(s: PcmStem, sampleRate: number): AudioBuffer {
  const b = new AudioBuffer({ numberOfChannels: s.channels.length, length: s.channels[0].length, sampleRate });
  s.channels.forEach((c, i) => {
    const out = b.getChannelData(i);
    for (let k = 0; k < c.length; k++) out[k] = c[k] / 0x8000;
  });
  return b;
}

/** Decodes a song's stored stems for playback, lined up with the melody. A
 *  stem with no mark (a silent one) is moved as far as the others were: the
 *  same decoder shifts them alike. One at a time, to keep memory down. */
export async function decodeStems(stems: StoredStem[], sampleRate: number): Promise<AudioBuffer[]> {
  const out: AudioBuffer[] = [];
  let shift: number | null = null;
  const order = stems.map((_, i) => i).sort((a, b) => Number(!(stems[a] as Mp3Stem).mark) - Number(!(stems[b] as Mp3Stem).mark));
  for (const i of order) {
    const s = stems[i];
    if (!isMp3(s)) { out[i] = pcmBuffer(s, sampleRate); continue; }
    // decodeAudioData takes the buffer away, so give it a copy.
    const decoded = await new OfflineAudioContext(1, 1, sampleRate).decodeAudioData(s.mp3.slice().buffer);
    const chs = Array.from({ length: decoded.numberOfChannels }, (_, c) => decoded.getChannelData(c));
    const d: number = s.mark ? findShift(chs, s.mark) : (shift ?? 0);
    shift ??= s.mark ? d : null;
    const b = new AudioBuffer({ numberOfChannels: chs.length, length: s.length, sampleRate });
    chs.forEach((c, k) => place(c, b.getChannelData(k), d));
    out[i] = b;
  }
  return out;
}
