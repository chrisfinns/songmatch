// The song library, kept in the browser (IndexedDB). Each song is split once;
// after that its stems and melody load from here.
//
//   songs:  SongMeta, keyed by id
//   audio:  StoredStem, keyed by `${id}:vocals` / `${id}:instrumental`: MP3
//           (src/codec/mp3.ts), or 16-bit audio for songs from before, which
//           are compressed when the app starts

import { decodeStem, type Mp3Stem } from './codec/mp3.ts';
import type { Note, Sensitivity } from './melody/analyze.ts';
import type { Tempo } from './melody/tempo.ts';
import type { Phrase } from './practice/phrases.ts';

export type SongMeta = {
  id: string;
  title: string;
  addedAt: number;
  duration: number; // seconds
  sampleRate: number;
  bytes: number; // stem audio stored
  /** 'mp3' once the stems are kept as MP3; songs from before have 16-bit audio. */
  stemFormat?: 'mp3';
  hop: number;
  pitch: Float32Array;
  strength?: Float32Array;
  notes: Note[];
  /** Set once you've edited the notes by hand; a new analysis version then leaves them be. */
  notesEdited?: boolean;
  /** How the melody was found; songs from before this field are re-analysed. */
  analysis?: { version: number; sensitivity: Sensitivity };
  /** Beat grid; null if none was found. `tapped` once you've aligned it by hand. */
  tempo?: (Tempo & { version: number; tapped?: boolean }) | null;
  phrases?: Phrase[];
  /** Return point (song seconds): stopping playback goes back here. */
  marker?: number;
};
export type Stem = 'vocals' | 'instrumental';
export type StoredStem = Mp3Stem | { channels: Int16Array[] };
export const isMp3 = (s: StoredStem): s is Mp3Stem => 'mp3' in s;
export const stemBytes = (stems: Record<Stem, StoredStem>) =>
  STEMS.reduce((a, s) => {
    const x = stems[s];
    return a + (isMp3(x) ? x.mp3.byteLength : x.channels.reduce((b, c) => b + c.byteLength, 0));
  }, 0);
export const STEMS: Stem[] = ['vocals', 'instrumental'];
export const MODEL_CACHE = 'songmatch-model-v1';

const DB = 'songmatch';
let dbp: Promise<IDBDatabase> | undefined;

function db(): Promise<IDBDatabase> {
  dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('songs', { keyPath: 'id' });
      req.result.createObjectStore('audio');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

function get<T>(store: string, key: IDBValidKey): Promise<T | undefined> {
  return db().then(
    (d) =>
      new Promise((resolve, reject) => {
        const req = d.transaction(store).objectStore(store).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }),
  );
}

export async function listSongs(): Promise<SongMeta[]> {
  const d = await db();
  const songs: SongMeta[] = await new Promise((resolve, reject) => {
    const req = d.transaction('songs').objectStore('songs').getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return songs.sort((a, b) => b.addedAt - a.addedAt);
}

export async function saveSong(meta: SongMeta, stems: Record<Stem, StoredStem>) {
  // Ask the browser not to evict the library when space runs low.
  navigator.storage?.persist?.().catch(() => {});
  const d = await db();
  const tx = d.transaction(['songs', 'audio'], 'readwrite');
  tx.objectStore('songs').put(meta);
  for (const s of STEMS) tx.objectStore('audio').put(stems[s], `${meta.id}:${s}`);
  await done(tx);
}

/** Swaps a song's stored audio (16-bit for MP3), unless the song was deleted
 *  meanwhile. Returns whether it did. */
export async function replaceStems(meta: SongMeta, stems: Record<Stem, StoredStem>): Promise<boolean> {
  const d = await db();
  const tx = d.transaction(['songs', 'audio'], 'readwrite');
  let there = false;
  const req = tx.objectStore('songs').getKey(meta.id);
  req.onsuccess = () => {
    there = req.result !== undefined;
    if (!there) return;
    tx.objectStore('songs').put(meta);
    for (const s of STEMS) tx.objectStore('audio').put(stems[s], `${meta.id}:${s}`);
  };
  await done(tx);
  return there;
}

/** Rewrite a song's details (e.g. after re-analysing its melody); audio untouched. */
export async function updateSong(meta: SongMeta) {
  const d = await db();
  const tx = d.transaction('songs', 'readwrite');
  tx.objectStore('songs').put(meta);
  await done(tx);
}

/** A stem as it's kept: MP3, or 16-bit audio for songs from before. */
export function loadStoredStem(id: string, stem: Stem): Promise<StoredStem | undefined> {
  return get<StoredStem>('audio', `${id}:${stem}`);
}

/** A stem's audio, decoded if it's kept as MP3. */
export async function loadStem(meta: SongMeta, stem: Stem): Promise<Int16Array[] | undefined> {
  const s = await loadStoredStem(meta.id, stem);
  if (!s) return undefined;
  return isMp3(s) ? decodeStem(s, meta.sampleRate) : s.channels;
}

export async function deleteSong(id: string) {
  const d = await db();
  const tx = d.transaction(['songs', 'audio'], 'readwrite');
  tx.objectStore('songs').delete(id);
  for (const s of STEMS) tx.objectStore('audio').delete(`${id}:${s}`);
  await done(tx);
}

export async function clearSongs() {
  const d = await db();
  const tx = d.transaction(['songs', 'audio'], 'readwrite');
  tx.objectStore('songs').clear();
  tx.objectStore('audio').clear();
  await done(tx);
}

export async function modelCached(): Promise<boolean> {
  if (!('caches' in self)) return false;
  const c = await caches.open(MODEL_CACHE);
  return (await c.keys()).length > 0;
}

export async function clearModel() {
  await caches.delete(MODEL_CACHE);
}

export async function usage(): Promise<{ used: number; quota: number } | null> {
  const e = await navigator.storage?.estimate?.();
  return e ? { used: e.usage ?? 0, quota: e.quota ?? 0 } : null;
}
