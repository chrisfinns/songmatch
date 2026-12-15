import test from 'node:test';
import assert from 'node:assert/strict';
import { isSongFile, readSongFile, songFile, songFileName } from '../src/transfer.ts';
import type { SongMeta } from '../src/store.ts';
import type { Mp3Stem, PcmStem } from '../src/stems.ts';

const ch = (n: number, k: number) => Int16Array.from({ length: n }, (_, i) => ((i * k) % 65536) - 32768);

function song(): { meta: SongMeta; stems: { vocals: PcmStem; instrumental: PcmStem } } {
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
    stems: { vocals: { channels: [ch(4411, 3), ch(4411, 5)] }, instrumental: { channels: [ch(4411, 7), ch(4411, 11)] } },
  };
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
  for (const s of ['vocals', 'instrumental'] as const) {
    const chs = (back.stems[s] as PcmStem).channels;
    assert.equal(chs.length, 2);
    chs.forEach((c, i) => assert.deepEqual(c, stems[s].channels[i]));
  }
  assert.equal(back.meta.bytes, 4 * 4411 * 2);
  assert.equal(back.meta.codec, undefined);
  // Each array owns its buffer (storing a view would store the whole file).
  assert.equal((back.stems.vocals as PcmStem).channels[0].buffer.byteLength, 4411 * 2);
});

test('MP3 stems survive export and import', async () => {
  const { meta } = song();
  const mp3 = (k: number): Mp3Stem => ({
    mp3: Uint8Array.from({ length: 1001 }, (_, i) => (i * k) & 255),
    length: 4411,
    mark: k === 3 ? null : { at: 17, samples: ch(64, k) },
  });
  const stems = { vocals: mp3(3), instrumental: mp3(7) };
  const back = await readSongFile(songFile({ ...meta, codec: 'mp3' }, stems));
  assert.deepEqual(back.stems, stems);
  assert.equal(back.meta.codec, 'mp3');
  assert.equal(back.meta.bytes, 1001 + 1001 + 64 * 2);
});

test('a version 1 file (stems as bare channels) still imports', async () => {
  const { meta, stems } = song();
  const v1 = songFile(meta, { vocals: stems.vocals.channels, instrumental: stems.instrumental.channels } as any);
  const head = new Uint8Array(await v1.slice(0, 16).arrayBuffer());
  new DataView(head.buffer).setUint32(8, 1, true);
  const back = await readSongFile(new Blob([head, v1.slice(16)]));
  assert.deepEqual((back.stems.instrumental as PcmStem).channels, stems.instrumental.channels);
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
