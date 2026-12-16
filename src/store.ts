// The song library, kept in the browser (IndexedDB). Each song is split once;
// after that its stems and melody load from here.
//
//   songs:  SongMeta, keyed by id
//   audio:  { channels: Int16Array[] }, keyed by `${id}:vocals` / `${id}:instrumental`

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
};
export type Stem = 'vocals' | 'instrumental';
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

export async function saveSong(meta: SongMeta, stems: Record<Stem, Int16Array[]>) {
  // Ask the browser not to evict the library when space runs low.
  navigator.storage?.persist?.().catch(() => {});
  const d = await db();
  const tx = d.transaction(['songs', 'audio'], 'readwrite');
  tx.objectStore('songs').put(meta);
  for (const s of STEMS) tx.objectStore('audio').put({ channels: stems[s] }, `${meta.id}:${s}`);
  await done(tx);
}

/** Rewrite a song's details (e.g. after re-analysing its melody); audio untouched. */
export async function updateSong(meta: SongMeta) {
  const d = await db();
  const tx = d.transaction('songs', 'readwrite');
  tx.objectStore('songs').put(meta);
  await done(tx);
}

export async function loadStem(id: string, stem: Stem): Promise<Int16Array[] | undefined> {
  return (await get<{ channels: Int16Array[] }>('audio', `${id}:${stem}`))?.channels;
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
