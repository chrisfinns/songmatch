// Moving a split song between browsers, e.g. split on a computer and practise
// on a phone, which hasn't the memory to split. One song per .songmatch file:
//
//   0   "SONGMTCH"            magic
//   8   u32 LE                format version
//   12  u32 LE                header length H
//   16  H bytes of JSON       { meta, stems, blobs }, typed arrays as { $blob: i }
//   …   each blob, 8-byte aligned, at blobs[i].offset
//
// Version 2 keeps each stem as MP3 (src/codec/mp3.ts), about 9 MB for a
// 3-minute song; version 1 files (16-bit stems, about 60 MB) still import.
//
// Pure apart from Blob/File, so it's tested in Node.

import type { Mp3Stem } from './codec/mp3.ts';
import { STEMS, stemBytes, type SongMeta, type Stem, type StoredStem } from './store.ts';

export const EXT = '.songmatch';
const MAGIC = 'SONGMTCH';
const VERSION = 2;
const TYPES = { Int16Array, Float32Array, Uint8Array } as const;
type BlobType = keyof typeof TYPES;
type BlobRef = { type: BlobType; offset: number; length: number };
type Header = { meta: unknown; stems: Record<Stem, unknown>; blobs: BlobRef[] };

const pad8 = (n: number) => (8 - (n % 8)) % 8;

export function songFile(meta: SongMeta, stems: Record<Stem, Mp3Stem>): Blob {
  const arrays: (Int16Array | Float32Array | Uint8Array)[] = [];
  const replacer = (_k: string, v: unknown) => {
    if (v instanceof Int16Array || v instanceof Float32Array || v instanceof Uint8Array) return { $blob: arrays.push(v) - 1 };
    if (ArrayBuffer.isView(v)) throw new Error(`can't store a ${v.constructor.name}`);
    return v;
  };
  // Typed arrays become refs; their offsets are filled in once the header's size is known.
  const draft = JSON.parse(JSON.stringify({ meta, stems }, replacer));
  const blobs: BlobRef[] = arrays.map((a) => ({ type: a.constructor.name as BlobType, offset: 0, length: a.length }));
  // The offsets are written in the header, so its size moves them: lay out
  // until the size stops changing (two or three rounds).
  let header = new Uint8Array(0);
  for (let size = -1, round = 0; header.length !== size; round++) {
    if (round > 10) throw new Error('could not lay out the song file');
    size = header.length;
    let at = 16 + size;
    at += pad8(at);
    for (let i = 0; i < arrays.length; i++) {
      blobs[i].offset = at;
      at += arrays[i].byteLength;
      at += pad8(at);
    }
    header = new TextEncoder().encode(JSON.stringify({ ...draft, blobs } satisfies Header));
  }
  const head = new Uint8Array(16);
  head.set(new TextEncoder().encode(MAGIC));
  const dv = new DataView(head.buffer);
  dv.setUint32(8, VERSION, true);
  dv.setUint32(12, header.length, true);
  const parts: BlobPart[] = [head, header];
  let at = 16 + header.length;
  for (let i = 0; i < arrays.length; i++) {
    parts.push(new Uint8Array(blobs[i].offset - at));
    parts.push(arrays[i] as BlobPart);
    at = blobs[i].offset + arrays[i].byteLength;
  }
  return new Blob(parts, { type: 'application/octet-stream' });
}

/** True if the file starts like a .songmatch file (whatever it's called). */
export async function isSongFile(file: Blob): Promise<boolean> {
  const b = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  return new TextDecoder().decode(b) === MAGIC;
}

/** Reads a .songmatch file. Each array gets its own buffer, read straight from
 *  the file, so a big song never sits in memory twice. */
export async function readSongFile(file: Blob): Promise<{ meta: SongMeta; stems: Record<Stem, StoredStem> }> {
  if (!(await isSongFile(file))) throw new Error(`not a SongMatch song file (${EXT})`);
  const dv = new DataView(await file.slice(8, 16).arrayBuffer());
  const version = dv.getUint32(0, true);
  if (version > VERSION) throw new Error('this song was exported by a newer SongMatch: reload the page to update it, then try again');
  const len = dv.getUint32(4, true);
  if (16 + len > file.size) throw new Error('the file is cut short');
  const header: Header = JSON.parse(new TextDecoder().decode(await file.slice(16, 16 + len).arrayBuffer()));
  const arrays = await Promise.all(
    header.blobs.map(async (b) => {
      const T = TYPES[b.type];
      if (!T) throw new Error(`unknown data type ${b.type}`);
      const end = b.offset + b.length * T.BYTES_PER_ELEMENT;
      if (end > file.size) throw new Error('the file is cut short');
      return new T(await file.slice(b.offset, end).arrayBuffer());
    }),
  );
  const revive = (_k: string, v: any) => {
    if (v && typeof v === 'object' && typeof v.$blob === 'number') {
      const a = arrays[v.$blob];
      if (!a) throw new Error('the file is damaged');
      return a;
    }
    return v;
  };
  const { meta, stems: raw } = JSON.parse(JSON.stringify({ meta: header.meta, stems: header.stems }), revive) as {
    meta: SongMeta;
    stems: Record<Stem, any>;
  };
  // Enough to know the app won't trip over it.
  const pcm = (c: unknown) => Array.isArray(c) && c.length > 0 && c.every((x) => x instanceof Int16Array && x.length === c[0].length);
  const mp3 = (s: any) =>
    s && s.mp3 instanceof Uint8Array && s.mp3.length > 0 && s.length > 0 &&
    s.sync && Number.isInteger(s.sync.at) && s.sync.ref instanceof Int16Array;
  const ok =
    meta && typeof meta.id === 'string' && typeof meta.title === 'string' && meta.duration > 0 && meta.sampleRate > 0 &&
    meta.pitch instanceof Float32Array && Array.isArray(meta.notes) &&
    STEMS.every((s) => (version === 1 ? pcm(raw?.[s]) : mp3(raw?.[s])));
  if (!ok) throw new Error('the file is damaged or not a song');
  const stems = Object.fromEntries(STEMS.map((s) => [s, version === 1 ? { channels: raw[s] } : raw[s]])) as Record<Stem, StoredStem>;
  if (version === 1) delete meta.stemFormat;
  else meta.stemFormat = 'mp3';
  meta.bytes = stemBytes(stems);
  return { meta, stems };
}

/** A file name for the song: its title, minus characters file systems refuse. */
export const songFileName = (title: string) => `${title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim() || 'song'}${EXT}`;
