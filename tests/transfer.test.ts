import test from 'node:test';
import assert from 'node:assert/strict';
import { isSongFile, readSongFile, songFile, songFileName } from '../src/transfer.ts';
import type { Mp3Stem } from '../src/codec/mp3.ts';
import type { SongMeta } from '../src/store.ts';

const ch = (n: number, k: number) => Int16Array.from({ length: n }, (_, i) => ((i * k) % 65536) - 32768);

const fakeMp3 = (n: number, k: number): Mp3Stem => ({
  mp3: Uint8Array.from({ length: n }, (_, i) => (i * k) % 256),
  length: 4411,
  sync: { at: 1024, ref: ch(333, k) },
});

function song(): { meta: SongMeta; stems: { vocals: Mp3Stem; instrumental: Mp3Stem } } {
  const pitch = Float32Array.from({ length: 101 }, (_, i) => (i % 7 === 0 ? NaN : 60 + i / 10));
  return {
    meta: {
      id: 'abc', title: 'Test “song”', addedAt: 1, duration: 0.1, sampleRate: 44100, bytes: 0, hop: 0.01,
      pitch, strength: new Float32Array(101).fill(0.5),
      notes: [{ t0: 0, t1: 0.05, midi: 60 }, { t0: 0.05, t1: 0.1, midi: 62, glide: true }],
      analysis: { version: 5, sensitivity: 'sensitive' },
      tempo: null,
      phrases: [{ id: 'p1', t0: 0, t1: 0.1, streak: 2, attempts: [{ at: 5, score: 0.9, pass: true }] }],
    },
    // Odd lengths, so the 8-byte padding between blobs gets used.
    stems: { vocals: fakeMp3(1001, 3), instrumental: fakeMp3(777, 7) },
  };
}

// A version 1 file (16-bit stems), as SongMatch exported them before MP3.
async function v1File(meta: SongMeta, stems: { vocals: Int16Array[]; instrumental: Int16Array[] }): Promise<Blob> {
  const b = new Uint8Array(await songFile(meta, stems as any).arrayBuffer()); // same layout, other stems
  new DataView(b.buffer).setUint32(8, 1, true);
  return new Blob([b]);
}

test('a song survives export and import', async () => {
  const { meta, stems } = song();
  const file = songFile(meta, stems);
  assert.ok(await isSongFile(file));
  const back = await readSongFile(file);
  assert.equal(back.meta.title, meta.title);
  assert.deepEqual(back.meta.notes, meta.notes);
  assert.deepEqual(back.meta.phrases, meta.phrases);
  assert.equal(back.meta.tempo, null);
  assert.ok(back.meta.pitch instanceof Float32Array);
  assert.deepEqual([...back.meta.pitch].map(String), [...meta.pitch].map(String)); // NaN included
  assert.deepEqual(back.meta.strength, meta.strength);
  assert.equal(back.meta.stemFormat, 'mp3');
  for (const s of ['vocals', 'instrumental'] as const) assert.deepEqual(back.stems[s], stems[s]);
  assert.equal(back.meta.bytes, 1001 + 777);
  // Each array owns its buffer (storing a view would store the whole file).
  assert.equal((back.stems.vocals as Mp3Stem).mp3.buffer.byteLength, 1001);
});

test('a version 1 song (16-bit stems) still imports', async () => {
  const { meta } = song();
  const stems = { vocals: [ch(4411, 3), ch(4411, 5)], instrumental: [ch(4411, 7), ch(4411, 11)] };
  const back = await readSongFile(await v1File({ ...meta, stemFormat: 'mp3' }, stems));
  assert.equal(back.meta.stemFormat, undefined); // to be compressed
  assert.deepEqual(back.meta.notes, meta.notes);
  for (const s of ['vocals', 'instrumental'] as const) assert.deepEqual(back.stems[s], { channels: stems[s] });
  assert.equal(back.meta.bytes, 4 * 4411 * 2);
});

test('a song whose stems are missing is refused', async () => {
  const { meta, stems } = song();
  await assert.rejects(readSongFile(songFile(meta, { ...stems, vocals: { ...stems.vocals, mp3: new Uint8Array(0) } })), /damaged/);
});

test('other files are refused', async () => {
  await assert.rejects(readSongFile(new Blob(['ID3 not a song at all'])), /not a SongMatch song file/);
  assert.equal(await isSongFile(new Blob(['ID3'])), false);
});

test('a cut-short file is refused', async () => {
  const { meta, stems } = song();
  const file = songFile(meta, stems);
  await assert.rejects(readSongFile(file.slice(0, file.size - 100)), /cut short/);
});

test('file names lose characters file systems refuse', () => {
  assert.equal(songFileName('AC/DC: Back?'), 'AC_DC_ Back_.songmatch');
  assert.equal(songFileName('  '), 'song.songmatch');
});
