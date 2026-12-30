import { PitchDetector } from './melody/pitch.js';
// SongMatch app shell: library, adding songs (split + melody), playback, and
// the waveform / piano-roll views.

import { ANALYSIS_VERSION, type Note, type Sensitivity } from './melody/analyze.ts';
import { MIN_NOTE, moveEdge, moveNote, noteAt, removeNote, setPitch, splitAt } from './melody/edit.ts';
import { beatLoop, beatsBetween, snapBeat, TEMPO_VERSION, type Tempo } from './melody/tempo.ts';
import {
  foldDist, gradeLine, gradeNotes, LEVELS, NOTE_HIT, noteLine, SLIDE_DEFAULT, slideMask,
  type Level, type LineGrade, type NotesGrade, type Strictness,
} from './practice/grade.ts';
import { byTime, detectPhrases, MASTERED, MIN_PHRASE, movePhraseEdge, notesIn, PASS, phraseRows, record, status as statusOf, type Phrase } from './practice/phrases.ts';
import { Recorder } from './practice/recorder.ts';
import { eventsBetween, runEnd, type Run } from './playback/notes.ts';
import { Piano, type PianoSound } from './playback/piano.ts';
import { StemPlayer } from './playback/player.ts';
import { decodeStem, encodeStem, offsets, type Mp3Stem } from './codec/mp3.ts';
import {
  clearModel, clearSongs, deleteSong, isMp3, listSongs, loadStem, loadStoredStem, modelCached, replaceStems, saveSong,
  stemBytes, STEMS, updateSong, usage, type SongMeta, type Stem, type StoredStem,
} from './store.ts';
import { setupPhone } from './phone.ts';
import { isSongFile, readSongFile, songFile, songFileName } from './transfer.ts';
import { downloadPage, songTitle, youtubeId } from './youtube.ts';

const RATE = 44100;
const DEFAULT_SENSITIVITY: Sensitivity = 'sensitive';
const MODEL_BASE = './models/';
const MODEL_MB = 174;
const NOTE_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
const noteName = (m: number) => `${NOTE_NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
// Phones get their own app-style layout of the same controls (src/phone.ts).
const PHONE = setupPhone(() => closeSong());
const TOUCH = PHONE || matchMedia('(pointer: coarse)').matches;

// Grading in force: the pitch/timing tolerances (a preset's, or your own),
// the pass mark and how many passes in a row master a phrase. Remembered.
type Grading = Level & { pass: number; mastered: number };
const GRADING_DEFAULT: Grading = { ...LEVELS.normal, slide: SLIDE_DEFAULT, pass: PASS, mastered: MASTERED };
const grading: Grading = { ...GRADING_DEFAULT, ...JSON.parse(localStorage.getItem('songmatch-grading') || '{}') };
delete (grading as any).label;
const status = (p: Phrase) => statusOf(p, grading.mastered);
const fmtTime = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const fmtMB = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);

// ---------------------------------------------------------------- library

let songs: SongMeta[] = [];
let current: SongMeta | null = null;

async function refreshLibrary() {
  songs = await listSongs();
  const ul = $('songs');
  ul.innerHTML = '';
  for (const s of songs) {
    const li = document.createElement('li');
    li.className = current?.id === s.id ? 'sel' : '';
    li.innerHTML = `<div class="t"><div class="name"></div><div class="sub">${fmtTime(s.duration)}</div></div><button class="exp" title="Export, to import on your phone">⤓</button><button class="del" title="Delete this song">×</button>`;
    li.querySelector('.name')!.textContent = s.title;
    li.title = `${s.notes.length} notes · ${fmtMB(s.bytes)}`;
    li.onclick = () => {
      openSong(s); // shows the song view at once, then loads the audio
      // Phones stack the library above the song: bring the song into view.
      if (!PHONE && matchMedia('(max-width: 760px)').matches) $('song').scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    li.querySelector<HTMLButtonElement>('.exp')!.onclick = (e) => { e.stopPropagation(); exportSong(s, e.currentTarget as HTMLButtonElement); };
    li.querySelector<HTMLButtonElement>('.del')!.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete “${s.title}” and its practice progress?`)) return;
      if (current?.id === s.id) closeSong();
      await deleteSong(s.id);
      refreshLibrary();
    };
    ul.appendChild(li);
  }
  ul.closest<HTMLElement>('.card')!.hidden = !songs.length;
  $('addHint').hidden = !isIOS || songs.length > 0; // iPhone/iPad: how to get songs on, until there are some
  refreshStorage();
}

async function refreshStorage() {
  const songBytes = songs.reduce((a, s) => a + s.bytes, 0);
  const model = await modelCached();
  const u = await usage();
  $('storage').innerHTML = `
    <div><span>Songs</span><b>${songs.length} · ${fmtMB(songBytes)}</b></div>
    <div title="The model that splits a song into vocal and instrumental${model ? '' : `. It downloads (${MODEL_MB} MB) the first time you add a song`}"><span>Splitter</span><b>${model ? `${MODEL_MB} MB` : 'none'}</b></div>
    ${u ? `<div title="Everything this site keeps in the browser, of ${fmtMB(u.quota)} allowed. Updates with a delay."><span>Total</span><b>${fmtMB(u.used)}</b></div>` : ''}
    ${storageNote}`;
  $<HTMLButtonElement>('clearSongs').disabled = songs.length === 0;
  $<HTMLButtonElement>('clearModel').disabled = !model;
}

$('clearSongs').onclick = async () => {
  if (!confirm(`Delete all ${songs.length} songs and their practice progress?`)) return;
  closeSong();
  await clearSongs();
  refreshLibrary();
};

$('clearModel').onclick = async () => {
  if (!confirm('Delete the splitter? Songs stay.')) return;
  await clearModel();
  refreshStorage();
};

// ---------------------------------------------------------------- keeping songs small

/** Both stems as MP3 (src/codec/mp3.ts). Any still 16-bit are encoded, then
 *  decoded again and checked against the original near the start, middle and
 *  end. If either stem is off there by even one sample (out of step with the
 *  melody, or with the other stem), this throws and nothing gets replaced. */
async function packStems(stems: Record<Stem, StoredStem>, rate: number, title = ''): Promise<Record<Stem, Mp3Stem>> {
  const out = {} as Record<Stem, Mp3Stem>;
  for (const s of STEMS) {
    const x = stems[s];
    if (isMp3(x)) { out[s] = x; continue; }
    const mp3 = await encodeStem(x.channels, rate);
    const back = await decodeStem(mp3, rate);
    const off = offsets(x.channels, back);
    console.info(`MP3 check${title && ` “${title}”`} ${s}: samples off at start/middle/end`, off.map((o) => o ?? 'too quiet'));
    if (back[0].length !== x.channels[0].length || off.some((o) => o !== null && o !== 0)) {
      throw new Error(`the ${s} came back out of step (${off.map((o) => o ?? '–').join(' / ')} samples off)`);
    }
    out[s] = mp3;
  }
  return out;
}

// Songs from before MP3 storage keep 16-bit stems (about 60 MB a song):
// compress them in the background when the app starts, one at a time.
let storageNote = ''; // a line of HTML under the figures
const esc = (t: string) => t.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
async function compressOldSongs() {
  const old = songs.filter((s) => s.stemFormat !== 'mp3');
  if (!old.length) return;
  let before = 0, after = 0, done = 0;
  const failed: string[] = [];
  for (const [k, s] of old.entries()) {
    storageNote = `<div title="Making older songs smaller (MP3)">Compressing ${k + 1} of ${old.length}…</div>`;
    refreshStorage();
    try {
      const [vocals, instrumental] = await Promise.all(STEMS.map((st) => loadStoredStem(s.id, st)));
      if (!vocals || !instrumental) continue;
      const packed = await packStems({ vocals, instrumental }, s.sampleRate, s.title);
      const was = stemBytes({ vocals, instrumental });
      // Whichever copy of the song is newest (the open one may have changed).
      const meta = current?.id === s.id ? current : s;
      for (const m of [meta, s]) Object.assign(m, { stemFormat: 'mp3', bytes: stemBytes(packed) });
      if (await replaceStems(meta, packed)) { before += was; after += stemBytes(packed); done++; }
    } catch (e: any) {
      console.warn(`Could not compress “${s.title}”:`, e); // stays 16-bit; tried again next time
      failed.push(`“${s.title}” (${e?.message || e})`);
    }
  }
  storageNote = [
    done && `<div class="ok" title="${done} song${done > 1 ? 's' : ''} compressed to MP3: ${fmtMB(before)} → ${fmtMB(after)}. Vocal and instrumental checked against the originals: they line up to the sample.">✓ Saved ${fmtMB(before - after)}</div>`,
    failed.length && `<div class="bad" title="${esc(failed.join('\n'))}">${failed.length} song${failed.length > 1 ? 's' : ''} left full size</div>`,
  ].filter(Boolean).join('');
  refreshLibrary();
}

// ---------------------------------------------------------------- adding a song

const worker = new Worker('split-worker.js', { type: 'module' });
const addFile = $<HTMLInputElement>('addFile');
const addStatus = $('addStatus');
const addBar = $<HTMLProgressElement>('addBar');
let pending: { title: string; duration: number } | null = null;

// iPhones and iPads haven't the memory to split: the browser kills the page
// (it just reloads) while the model starts. A note left before splitting and
// cleared after tells us, on the next load, that this happened.
const SPLITTING = 'songmatch-splitting';
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const splitEnded = () => localStorage.removeItem(SPLITTING);

const setAdd = (text: string, error = false) => {
  addStatus.textContent = text;
  addStatus.className = error ? 'error' : '';
};
const importFile = $<HTMLInputElement>('importFile');
const busy = (on: boolean) => {
  for (const id of ['addBtn', 'addFile', 'importBtn', 'importFile']) $<HTMLButtonElement>(id).disabled = on;
  addBar.hidden = !on;
};
const adding = () => !addBar.hidden; // a split or import is running

if (isIOS) $('addHint').textContent = 'Split songs on a computer, export them with ⤓, then import them here.';
// No splitting on iPhone/iPad, so no Choose MP3 in the phone view there (other phones keep it: it's their only way in).
if (isIOS && PHONE) $('addBtn').parentElement!.style.display = 'none';
{
  const crashed = JSON.parse(localStorage.getItem(SPLITTING) || 'null');
  splitEnded();
  if (crashed) setAdd(`Ran out of memory splitting “${crashed.title}”. Split it on a computer.`, true);
}

addFile.onchange = () => {
  const file = addFile.files?.[0];
  addFile.value = '';
  if (file) addFiles([file]);
};

// What's added by Choose MP3 or a drop: SongMatch files are imported, else the
// first audio file is split (one at a time).
async function addFiles(files: File[]) {
  if (!files.length || adding()) return;
  const exported = [];
  for (const f of files) if (await isSongFile(f)) exported.push(f);
  if (exported.length) return importSongs(exported);
  addAudio(files[0]);
}

async function addAudio(file: File) {
  if (isIOS && !confirm('This will probably crash (splitting needs ~3 GB). Try anyway?')) return;
  busy(true);
  addBar.value = 0;
  try {
    localStorage.setItem(SPLITTING, JSON.stringify({ title: file.name, at: Date.now() }));
    setAdd('Decoding…');
    const ctx = new OfflineAudioContext(2, 1, RATE); // decodes straight to 44.1 kHz
    const buf = await ctx.decodeAudioData(await file.arrayBuffer());
    // ?short=30 splits only the first 30 s (for quick testing).
    const short = Number(new URLSearchParams(location.search).get('short')) || 0;
    const n = short ? Math.min(buf.length, short * RATE) : buf.length;
    const left = buf.getChannelData(0).slice(0, n);
    const right = (buf.numberOfChannels > 1 ? buf.getChannelData(1) : buf.getChannelData(0)).slice(0, n);
    pending = { title: songTitle(file.name), duration: n / RATE };
    worker.postMessage(
      { type: 'split', left, right, sampleRate: RATE, modelBase: MODEL_BASE, preferGpu: true, analyze: true, sensitivity: DEFAULT_SENSITIVITY },
      [left.buffer, right.buffer],
    );
  } catch (e: any) {
    splitEnded();
    setAdd(`Could not read that file: ${e?.message || e}`, true);
    busy(false);
  }
}

// ---------------------------------------------------------------- from YouTube (personal use only)

// SongMatch can't download from YouTube itself (src/youtube.ts): a pasted link
// opens the MP3 download page in a new tab, and the MP3 is dragged back in.
// Off unless asked for, so the site doesn't offer it to anyone else:
// ?youtube=on turns it on in this browser (remembered), ?youtube=off turns it
// off. Built with SONGMATCH_YOUTUBE=off, the app leaves it out altogether
// (scripts/build.mjs drops this labelled block).
youtube: {
  const KEY = 'songmatch-youtube';
  const asked = new URLSearchParams(location.search).get('youtube');
  if (asked === 'on' || asked === 'off') localStorage.setItem(KEY, asked);
  if (localStorage.getItem(KEY) === 'on' && !PHONE && !isIOS) { // phones can't split
    const form = document.createElement('form');
    form.className = 'ytrow';
    form.title = 'Opens the MP3 download page in a new tab. Download the MP3 there, then drag it onto SongMatch.';
    form.innerHTML = '<input type="text" placeholder="YouTube link" autocomplete="off" spellcheck="false" inputmode="url"><button type="submit">Get MP3</button>';
    $('addHint').before(form);
    const url = form.querySelector('input')!;
    url.oninput = () => url.classList.remove('bad');
    form.onsubmit = (e) => {
      e.preventDefault();
      const id = youtubeId(url.value);
      if (!id) {
        url.classList.add('bad');
        if (!adding()) setAdd('That isn’t a YouTube video link.', true);
        url.focus();
        return;
      }
      window.open(downloadPage(id), '_blank', 'noopener');
      url.value = '';
      if (adding()) return;
      setAdd('Download “MP3 – 320kbps”, then drag the file onto this page. No new tab? ');
      // noopener hides whether the browser blocked the tab, so always offer the link too.
      const link = Object.assign(document.createElement('a'), {
        href: downloadPage(id), target: '_blank', rel: 'noopener', textContent: 'Open the download page',
      });
      addStatus.append(link);
    };
  }
}

// ---------------------------------------------------------------- adding by dropping

// Drop an MP3 (or a .songmatch file) anywhere on the page.
const dropzone = $('dropzone');
let dragDepth = 0;
const draggingFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files');
addEventListener('dragenter', (e) => {
  if (!draggingFiles(e)) return;
  dragDepth++;
  dropzone.textContent = adding() ? 'Wait for this song to finish first' : 'Drop to add the song';
  dropzone.hidden = false;
});
addEventListener('dragleave', (e) => {
  if (draggingFiles(e) && --dragDepth <= 0) {
    dragDepth = 0;
    dropzone.hidden = true;
  }
});
addEventListener('dragover', (e) => {
  if (!draggingFiles(e)) return;
  e.preventDefault(); // allows the drop, and keeps the browser from opening the file
  e.dataTransfer!.dropEffect = adding() ? 'none' : 'copy';
});
addEventListener('drop', (e) => {
  if (!draggingFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  dropzone.hidden = true;
  addFiles([...e.dataTransfer!.files]);
});

// ---------------------------------------------------------------- moving songs between devices

importFile.onchange = () => {
  const files = [...(importFile.files ?? [])];
  importFile.value = '';
  if (files.length) importSongs(files);
};

async function importSongs(files: File[]) {
  busy(true);
  let last: SongMeta | null = null;
  const failed: string[] = [];
  for (const file of files) {
    setAdd(`Importing “${file.name}”…`);
    try {
      let { meta, stems } = await readSongFile(file);
      if (songs.some((s) => s.id === meta.id) && !confirm(`Replace “${meta.title}” and its progress with the imported copy?`)) continue;
      if (meta.stemFormat !== 'mp3') { // a file from before MP3
        setAdd(`Compressing “${meta.title}”…`);
        stems = await packStems(stems, meta.sampleRate, meta.title);
        meta.stemFormat = 'mp3';
        meta.bytes = stemBytes(stems);
      }
      if (current?.id === meta.id) closeSong();
      await saveSong(meta, stems);
      await refreshLibrary();
      last = meta;
    } catch (e: any) {
      failed.push(`“${file.name}”: ${e?.message || e}`);
    }
  }
  busy(false);
  if (failed.length) setAdd(`Could not import ${failed.join('; ')}.${failed.some((f) => f.includes('not a SongMatch')) ? ' To add an MP3, use Choose MP3 instead.' : ''}`, true);
  else setAdd(''); // the song opening says it
  if (last) openSong(last);
}

async function exportSong(meta: SongMeta, btn: HTMLButtonElement) {
  btn.disabled = true;
  try {
    const [vocals, instrumental] = await Promise.all(STEMS.map((s) => loadStoredStem(meta.id, s)));
    if (!vocals || !instrumental) throw new Error('its audio is missing');
    const url = URL.createObjectURL(songFile(meta, await packStems({ vocals, instrumental }, meta.sampleRate)));
    const a = document.createElement('a');
    a.href = url;
    a.download = songFileName(meta.title);
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000); // Safari still needs it after click()
  } catch (e: any) {
    setAdd(`Could not export “${meta.title}”: ${e?.message || e}`, true);
  }
  btn.disabled = false;
}

worker.onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'status') setAdd(m.text);
  else if (m.type === 'progress') {
    if (m.phase === 'split') {
      addBar.value = m.total ? (m.step / m.total) * 0.95 : 0;
      if (m.step > 0) {
        const eta = (m.elapsed / m.step) * (m.total - m.step) / 1000;
        setAdd(`Splitting… ${Math.ceil(eta)} s left`);
      }
    } else addBar.value = 0.95 + 0.05 * m.step;
  } else if (m.type === 'done') {
    splitEnded();
    const id = crypto.randomUUID();
    const raw: Record<Stem, Int16Array[]> = { vocals: m.vocals, instrumental: m.instrumental };
    const meta: SongMeta = {
      id,
      title: pending!.title,
      duration: pending!.duration,
      addedAt: Date.now(),
      sampleRate: RATE,
      bytes: 0,
      hop: m.melody.hop,
      pitch: m.melody.pitch,
      strength: m.melody.strength,
      notes: m.melody.notes,
      analysis: { version: ANALYSIS_VERSION, sensitivity: DEFAULT_SENSITIVITY },
      tempo: m.tempo ? { ...m.tempo, version: TEMPO_VERSION } : null,
    };
    meta.phrases = detectPhrases(meta.notes, meta.tempo ?? null);
    try {
      let stems: Record<Stem, StoredStem>;
      try {
        setAdd('Compressing…');
        stems = await packStems({ vocals: { channels: raw.vocals }, instrumental: { channels: raw.instrumental } }, RATE, meta.title);
        meta.stemFormat = 'mp3';
      } catch (err) {
        console.warn('Could not compress the stems; keeping them 16-bit for now:', err);
        stems = { vocals: { channels: raw.vocals }, instrumental: { channels: raw.instrumental } };
      }
      meta.bytes = stemBytes(stems);
      setAdd('Saving…');
      await saveSong(meta, stems);
      setAdd(''); // the song opening says it
      await refreshLibrary();
      openSong(meta, raw);
    } catch (err: any) {
      setAdd(`Could not save the song: ${err?.message || err}. Try freeing space under Storage.`, true);
    }
    busy(false);
  } else if (m.type === 'error') {
    splitEnded();
    setAdd(`Split failed: ${m.text}`, true);
    busy(false);
  }
};

// ---------------------------------------------------------------- playback

type Mode = 'mix' | Stem;
const actx = new AudioContext();
let buffers: Record<Stem, AudioBuffer> | null = null;
const player = new StemPlayer(actx);
// player → pan (hearing a take against the original) → mode/fader gain → master.
// While practising or hearing a take the levels are set per segment on the
// player instead, and these gains sit at 1.
const gains: Record<Stem, GainNode> = { vocals: actx.createGain(), instrumental: actx.createGain() };
const pans: Record<Stem, StereoPannerNode> = { vocals: new StereoPannerNode(actx), instrumental: new StereoPannerNode(actx) };
const master = actx.createGain();
player.out.vocals.connect(pans.vocals).connect(gains.vocals);
player.out.instrumental.connect(pans.instrumental).connect(gains.instrumental);
gains.vocals.connect(master);
gains.instrumental.connect(master);
master.connect(actx.destination);
const piano = new Piano(actx, master); // clicking a note plays it
// Piano mode: the notes of the piano roll, played on the piano in place of the
// vocal. Its own piano (sharing the samples), so it has a fader and a pan.
const pianoPan = new StereoPannerNode(actx);
const pianoGain = actx.createGain();
pianoPan.connect(pianoGain).connect(master);
const linePiano = new Piano(actx, pianoPan, 'piano/', piano);
let pianoMode = localStorage.getItem('songmatch-pianomode') === '1';
/** What you sing to and are graded on: the vocal's pitch line, or (Piano mode) the notes. */
type Target = 'line' | 'notes';
const target = (): Target => (pianoMode ? 'notes' : 'line');

// iPhone: Web Audio is "ambient" there by default, so the silent switch mutes
// the song. Ask for playback instead, and play-and-record once the mic is open.
function audioSession(record: boolean) {
  const s = (navigator as any).audioSession;
  const type = record ? 'play-and-record' : 'playback';
  if (s && s.type !== type) try { s.type = type; } catch {}
}

// Fader levels, 0–1.5 (1 = as split), remembered between visits.
type Levels = { vocals: number; instrumental: number; master: number; piano: number };
const levels: Levels = { vocals: 1, instrumental: 1, master: 0.8, piano: 1, ...JSON.parse(localStorage.getItem('songmatch-levels') || '{}') };
let mode: Mode = 'mix';
let playing = false;
let offset = 0; // song time when paused, or when playback started
let startedAt = 0; // actx time playback started

function toBuffer(chs: Int16Array[]): AudioBuffer {
  const b = actx.createBuffer(chs.length, chs[0].length, RATE);
  chs.forEach((c, i) => {
    const out = b.getChannelData(i);
    for (let k = 0; k < c.length; k++) out[k] = c[k] / 0x8000;
  });
  return b;
}

// What you hear lags what the AudioContext is rendering by the output latency
// (a few ms on built-in speakers, 150 ms+ over Bluetooth), so draw that far back.
const heardDelay = () => (actx.outputLatency || 0) + (actx.baseLatency || 0);
// Loop the selected phrase (with its pre-roll) without recording.
let looping = false;
let loopRange: { a: number; b: number } | null = null;
const now = () => {
  if (practice.active || hearing) return practiceTime();
  if (!playing) return offset;
  const t = Math.max(offset, offset + (actx.currentTime - startedAt - heardDelay()) * player.speed);
  if (loopRange && t >= loopRange.b) return loopRange.a + ((t - loopRange.a) % (loopRange.b - loopRange.a));
  return Math.min(t, current?.duration ?? 0);
};

function applyMode() {
  const set = (g: GainNode, v: number) => g.gain.setTargetAtTime(v, actx.currentTime, 0.015); // no clicks
  const perSeg = practice.active || hearing;
  // In Piano mode the piano stands in for the vocal, and the Vocal button plays it alone.
  set(gains.vocals, perSeg ? 1 : mode === 'instrumental' || pianoMode ? 0 : levels.vocals);
  set(pianoGain, perSeg ? 1 : mode === 'instrumental' ? 0 : levels.piano);
  set(gains.instrumental, perSeg ? 1 : mode === 'vocals' ? 0 : levels.instrumental);
  set(master, levels.master);
  localStorage.setItem('songmatch-levels', JSON.stringify(levels));
  document.querySelectorAll<HTMLButtonElement>('#mode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
}

// Sources outside the player: your take, when you hear it back, and the notes in Piano mode.
const sources: AudioBufferSourceNode[] = [];
function stopSources() {
  player.stop();
  stopNotes();
  for (const s of sources.splice(0)) try { s.stop(); } catch {}
}

// Piano mode plays the notes alongside the stems: each run (a stretch of
// playback, timed like the player's) feeds its notes to the piano a little
// ahead, so edits to the notes are heard as the song plays.
const LOOKAHEAD = 0.3; // s
let runs: (Run & { done: number })[] = [];
let notesTimer = 0;
function playNotes(run: Run) {
  if (!(run.level > 0)) return;
  runs.push({ ...run, done: run.when });
  notesTick();
  notesTimer ||= window.setInterval(notesTick, 50);
}
function notesTick() {
  if (!current) return stopNotes();
  const until = actx.currentTime + LOOKAHEAD;
  for (const r of runs) {
    if (until <= r.done) continue;
    for (const e of eventsBetween(current.notes, r, r.done, until)) linePiano.schedule(e.midi, e.when, e.hold, e.level);
    r.done = until;
  }
  runs = runs.filter((r) => runEnd(r) > actx.currentTime);
  if (!runs.length) { clearInterval(notesTimer); notesTimer = 0; }
}
function stopNotes() {
  runs = [];
  clearInterval(notesTimer);
  notesTimer = 0;
  linePiano.stop();
}

function play() {
  if (!buffers || !current || !player.ready) return;
  if (practice.active) stopPractice();
  stopHearing();
  audioSession(recorder.ready);
  actx.resume();
  if (offset >= current.duration - 0.05) offset = 0;
  loopRange = looping ? phraseLoop() : null;
  if (loopRange && (offset < loopRange.a || offset >= loopRange.b - 0.05)) offset = loopRange.a;
  stopSources();
  const when = actx.currentTime + player.lead();
  player.play(when, offset, current.duration - offset, { vocals: 1, instrumental: 1 }, {
    loop: loopRange ?? undefined,
    onEnd: () => { if (playing) { offset = current!.duration; stop(); } },
  });
  if (pianoMode) playNotes({ when, from: offset, to: current.duration, rate: player.speed, loop: loopRange ?? undefined, level: 1 });
  startedAt = when;
  playing = true;
  $('play').textContent = 'Pause';
  loop();
}

function pause() {
  if (playing) offset = now();
  playing = false;
  stopSources();
  $('play').textContent = 'Play';
  draw();
}

/** You stopped the song (or it ended): back to the return point, if one is set.
 *  Not while looping: the loop has its own start. */
function stop() {
  pause();
  if (current?.marker === undefined || looping) return;
  offset = current.marker;
  draw();
}

/** Sets the return point at the playhead; stopped right on it, clears it. */
async function toggleMarker() {
  if (!current || practice.active || hearing) return;
  const t = now(), at = current.marker;
  current.marker = !playing && at !== undefined && Math.abs(at - t) < 0.02 ? undefined : t;
  showMarker();
  draw();
  await updateSong(current);
}
const showMarker = () => $('markerBtn').classList.toggle('on', current?.marker !== undefined);
$('markerBtn').onclick = toggleMarker;

function seek(t: number) {
  if (!current) return;
  offset = Math.max(0, Math.min(t, current.duration));
  if (playing) play();
  else draw();
}

$('play').onclick = () => (playing ? stop() : play());
document.querySelectorAll<HTMLButtonElement>('#mode button').forEach((b) => {
  b.onclick = () => { mode = b.dataset.mode as Mode; applyMode(); };
});
for (const key of ['vocals', 'piano', 'instrumental', 'master'] as (keyof Levels)[]) {
  const input = $<HTMLInputElement>(`lvl-${key}`);
  const out = $(`lvl-${key}-out`);
  const show = () => (out.textContent = `${Math.round(levels[key] * 100)}%`);
  input.value = String(Math.round(levels[key] * 100));
  show();
  input.oninput = () => { levels[key] = Number(input.value) / 100; show(); applyMode(); };
  input.ondblclick = () => { levels[key] = key === 'master' ? 0.8 : 1; input.value = String(levels[key] * 100); show(); applyMode(); };
}

// Speed: slower without changing pitch, for playback and practice. Remembered.
const SPEEDS = [1, 0.9, 0.85, 0.8, 0.75, 0.7, 0.6, 0.5];
const speedSel = $<HTMLSelectElement>('speed');
const savedSpeed = Number(localStorage.getItem('songmatch-speed'));
player.speed = SPEEDS.includes(savedSpeed) ? savedSpeed : 1;
speedSel.value = String(player.speed);
speedSel.onchange = () => setSpeed(Number(speedSel.value));

async function setSpeed(s: number) {
  speedSel.value = String(s);
  localStorage.setItem('songmatch-speed', String(s));
  if (s === player.speed) return;
  const wasPlaying = playing, wasPractising = practice.active;
  stopHearing();
  if (wasPractising) stopPractice();
  else pause();
  player.speed = s;
  if (!(await preparePlayer())) return;
  if (wasPlaying) play();
  else if (wasPractising) startPractice();
}

/** Gets the player ready for the open song at the current speed (the first slow
 *  play of a song loads it into the stretcher). False if the song changed meanwhile. */
async function preparePlayer() {
  const meta = current;
  const btn = $<HTMLButtonElement>('play');
  if (!player.ready) {
    btn.disabled = true;
    $('speedNote').hidden = false;
    try {
      await player.prepare();
    } catch (e: any) {
      alert(`Couldn't slow the song down here (${e?.message || e}). Playing at full speed.`);
      player.speed = 1;
      speedSel.value = '1';
      localStorage.setItem('songmatch-speed', '1');
    }
    $('speedNote').hidden = true;
  }
  if (!meta || current !== meta || !buffers) return false;
  btn.disabled = false;
  return true;
}
document.addEventListener('keydown', (e) => {
  // Space is always the transport key. Drop focus from whatever control was last clicked,
  // otherwise the browser would activate that button/select/slider instead.
  if (e.code === 'Space') {
    e.preventDefault();
    (document.activeElement as HTMLElement | null)?.blur();
    if (!current) return;
    if (practice.active) stopPractice(); else if (hearing) stopHearing(); else playing ? stop() : play();
    return;
  }
  if (!current || ['INPUT', 'SELECT'].includes((e.target as HTMLElement).tagName)) return;
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) { e.preventDefault(); undoNotes(); return; }
  if (noteBarOpen) {
    if (e.key === 'Escape') return closeNoteBar();
    if (selNote >= 0 && (e.code === 'ArrowUp' || e.code === 'ArrowDown')) { e.preventDefault(); return nudgeNote(e.code === 'ArrowUp' ? 1 : -1); }
    if ((e.code === 'ArrowLeft' || e.code === 'ArrowRight') && notesEditable()) { e.preventDefault(); return stepNote(e.code === 'ArrowRight' ? 1 : -1); }
    if (e.key === 'Delete' || e.key === 'Backspace') return deleteNote(); // never the phrase while the note bar is up
    if (selNote >= 0 && (e.key === 's' || e.key === 'S')) return splitNote();
  }
  if (e.key === 'l' || e.key === 'L') hearing ? stopHearing() : hearTake();
  if (e.key === 'o' || e.key === 'O') setLoop(!looping);
  if ((e.key === 'Delete' || e.key === 'Backspace') && !practice.active) deletePhrase();
  if (e.key === 't' || e.key === 'T') tap();
  if (e.key === 'h' || e.key === 'H') { hideBox.checked = !hideBox.checked; hideBox.onchange!(new Event('change')); }
  if ((e.key === 'p' || e.key === 'P') && !e.ctrlKey && !e.metaKey && !e.altKey) setPianoMode(!pianoMode);
  if (e.key === '[') stepPhrase(-1);
  if (e.key === ']') stepPhrase(1);
  if (e.key === ',' || e.key === '.') {
    const i = SPEEDS.indexOf(player.speed) + (e.key === ',' ? 1 : -1);
    setSpeed(SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, i))]);
  }
  if (e.code === 'ArrowDown' && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); if (!e.repeat) toggleMarker(); }
  if (e.code === 'ArrowLeft') seek(now() - 5);
  if (e.code === 'ArrowRight') seek(now() + 5);
});

// ---------------------------------------------------------------- opening a song

let peaks: Float32Array = new Float32Array(0); // max |vocal| per 10 ms
let view = { lo: 55, hi: 67 }; // pitch rows shown (fractional while easing or scrolled)
let fitRows = { lo: 55, hi: 67 }; // the rows that fit the notes in view, last time there were some
// Semitones the rows are scrolled up (+) or down from fitting the notes: the wheel,
// or on a phone a vertical swipe. A click or tap on the note names puts it back.
let pitchOff = 0;

async function openSong(meta: SongMeta, stems?: Record<Stem, Int16Array[]>) {
  pause();
  current = meta;
  offset = 0;
  document.querySelectorAll('#songs li').forEach((li, i) => li.classList.toggle('sel', songs[i]?.id === meta.id));
  $('placeholder').hidden = true;
  $('song').hidden = false;
  document.documentElement.classList.add('song-open');
  $('title').textContent = meta.title;
  $<HTMLButtonElement>('play').disabled = true;
  buffers = null;
  const v = stems?.vocals ?? (await loadStem(meta, 'vocals'));
  const i = stems?.instrumental ?? (await loadStem(meta, 'instrumental'));
  if (current !== meta) return; // another song was picked meanwhile
  if (!v || !i) { alert('This song’s audio is missing. Delete it and add it again.'); return; }
  buffers = { vocals: toBuffer(v), instrumental: toBuffer(i) };
  player.setBuffers(buffers);
  peaks = computePeaks(v[0], v[1]);
  $<HTMLSelectElement>('sensitivity').value = meta.analysis?.sensitivity ?? DEFAULT_SENSITIVITY;
  pitchOff = 0;
  if (meta.notes.length) fitView(meta.notes[0].t0, true); // until there are notes in view, fit the first ones
  view = fitView(rollStart(0), true);
  preparePlayer();
  setTimeout(preloadPiano, 1000); // once the stems are in
  if (meta.tempo === undefined) requestTempo(meta, i);
  if (!meta.phrases) { meta.phrases = detectPhrases(meta.notes, meta.tempo ?? null); updateSong(meta); }
  selected = meta.phrases[0]?.id ?? null;
  noteHistory = [];
  closeNoteBar();
  stopHearing();
  lastTake = null;
  $<HTMLButtonElement>('hearBtn').disabled = true;
  $('presult').innerHTML = '';
  showTempo();
  showMarker();
  showPhrase();
  applyMode();
  draw();
  if ((meta.analysis?.version ?? 1) < ANALYSIS_VERSION) reanalyse(meta, meta.analysis?.sensitivity ?? DEFAULT_SENSITIVITY, v);
}

// ---------------------------------------------------------------- re-analysing the melody

// A second worker, so re-analysing never waits on (or interrupts) a split.
const analyser = new Worker('split-worker.js', { type: 'module' });
const analysing = new Map<string, Sensitivity>();
const replaceNotes = new Set<string>(); // songs whose edited notes you agreed to replace

async function reanalyse(meta: SongMeta, sensitivity: Sensitivity, vocals?: Int16Array[]) {
  const v = vocals ?? (await loadStem(meta, 'vocals'));
  if (!v) return;
  analysing.set(meta.id, sensitivity);
  showAnalysing();
  // Copies, so the stems used for playback stay put.
  const copy = v.map((c) => c.slice());
  analyser.postMessage({ type: 'analyze', id: meta.id, vocals: copy, sampleRate: meta.sampleRate, sensitivity }, copy.map((c) => c.buffer));
}

analyser.onmessage = async (e) => {
  if (e.data.type === 'tempo') return onTempo(e.data);
  if (e.data.type === 'take') return onTake(e.data);
  const { id, melody, error } = e.data;
  const sensitivity = analysing.get(id);
  analysing.delete(id);
  showAnalysing();
  if (error || !sensitivity) { replaceNotes.delete(id); if (error) alert(`Could not analyse the melody: ${error}`); return; }
  const open = current && current.id === id ? current : null;
  const meta = open ?? songs.find((s) => s.id === id);
  const replace = replaceNotes.delete(id);
  if (!meta) return;
  // Notes you've edited survive a re-analysis you didn't ask for (a new version
  // of the analysis); picking a pitch detection setting replaces them.
  const keepNotes = !!meta.notesEdited && !replace;
  Object.assign(meta, { hop: melody.hop, pitch: melody.pitch, strength: melody.strength, analysis: { version: ANALYSIS_VERSION, sensitivity } });
  if (!keepNotes) {
    meta.notes = melody.notes;
    delete meta.notesEdited;
    if (meta === current) { noteDrag = null; noteHistory = []; closeNoteBar(); }
  }
  // Phrases follow the new melody unless you've already practised them.
  if (!meta.phrases?.some((p) => p.attempts.length)) meta.phrases = detectPhrases(meta.notes, meta.tempo ?? null);
  await updateSong(meta);
  if (meta === current) { if (!meta.phrases!.some((p) => p.id === selected)) selected = meta.phrases![0]?.id ?? null; showPhrase(); }
  refreshLibrary();
  if (current?.id === id) draw();
};

function showAnalysing() {
  $('analysing').hidden = !(current && analysing.has(current.id));
}

$<HTMLSelectElement>('sensitivity').onchange = (e) => {
  const sel = e.target as HTMLSelectElement;
  if (!current) return;
  if (current.notesEdited && !confirm('Re-detect the notes? Your note edits are lost.')) {
    sel.value = current.analysis?.sensitivity ?? DEFAULT_SENSITIVITY;
    return;
  }
  replaceNotes.add(current.id);
  reanalyse(current, sel.value as Sensitivity);
};


// ---------------------------------------------------------------- tempo

const beat = () => (current?.tempo ? 60 / current.tempo.bpm : 0.5);

function requestTempo(meta: SongMeta, inst: Int16Array[]) {
  const copy = inst.map((c) => c.slice());
  analyser.postMessage({ type: 'tempo', id: meta.id, channels: copy, sampleRate: meta.sampleRate }, copy.map((c) => c.buffer));
}

async function onTempo(m: { id: string; tempo: Tempo | null }) {
  const meta = current?.id === m.id ? current : songs.find((s) => s.id === m.id);
  if (!meta) return;
  meta.tempo = m.tempo ? { ...m.tempo, version: TEMPO_VERSION } : null;
  // Re-snap phrases you haven't practised yet.
  if (!meta.phrases?.some((p) => p.attempts.length)) meta.phrases = detectPhrases(meta.notes, meta.tempo);
  await updateSong(meta);
  if (meta === current) { selected = meta.phrases![0]?.id ?? null; showTempo(); showPhrase(); draw(); }
}

function showTempo() {
  const t = current?.tempo;
  $('tempo').textContent = t ? `♩ ${Math.round(t.bpm)}` : current?.tempo === null ? '♩ –' : '♩ …';
  for (const id of ['tempoHalf', 'tempoDouble', 'tap']) $<HTMLButtonElement>(id).disabled = !t;
}

async function setTempo(t: Tempo & { tapped?: boolean }) {
  if (!current) return;
  current.tempo = { ...t, version: TEMPO_VERSION };
  await updateSong(current);
  showTempo();
  draw();
}
$('tempoHalf').onclick = () => current?.tempo && setTempo({ ...current.tempo, bpm: current.tempo.bpm / 2 });
$('tempoDouble').onclick = () => current?.tempo && setTempo({ ...current.tempo, bpm: current.tempo.bpm * 2 });

// Tap along on the beat while it plays: the grid shifts to the average of your taps.
let taps: { t: number; at: number }[] = [];
let tapBase = 0;
function tap() {
  const tm = current?.tempo;
  if (!tm || !playing) return;
  const nowMs = performance.now();
  if (!taps.length || nowMs - taps[taps.length - 1].at > 2500) { taps = []; tapBase = tm.first; }
  taps.push({ t: now(), at: nowMs });
  const p = 60 / tm.bpm;
  const res = taps.map(({ t }) => { const r = (((t - tapBase) % p) + p) % p; return r > p / 2 ? r - p : r; });
  const mean = res.reduce((a, b) => a + b, 0) / res.length;
  setTempo({ ...tm, first: ((tapBase + mean) % p + p) % p, tapped: true });
  const b = $('tap');
  b.classList.add('on');
  setTimeout(() => b.classList.remove('on'), 90);
}
$('tap').onclick = tap;

// ---------------------------------------------------------------- phrases

let selected: string | null = null;
let hideMelody = localStorage.getItem('songmatch-hide') === '1';
let showNotes = localStorage.getItem('songmatch-notes') !== '0';
const notesBox = $<HTMLInputElement>('showNotes');
notesBox.checked = showNotes;
notesBox.onchange = () => { showNotes = notesBox.checked; localStorage.setItem('songmatch-notes', showNotes ? '1' : '0'); if (!notesShown()) closeNoteBar(); draw(); };
/** The notes are drawn (and can be picked): in Piano mode they're what you sing, so always, unless the melody is hidden. */
const notesShown = () => !hideMelody && (showNotes || pianoMode);

// Piano mode (P): hear the notes on the piano instead of the vocal, and be graded
// on hitting them rather than on the pitch line. Remembered.
const pianoBox = $<HTMLInputElement>('pianoMode');
pianoBox.onchange = () => setPianoMode(pianoBox.checked);
function showPianoMode() {
  pianoBox.checked = pianoMode;
  document.documentElement.classList.toggle('piano-mode', pianoMode);
  const solo = document.querySelector<HTMLButtonElement>('#mode button[data-mode=vocals]')!;
  solo.textContent = pianoMode ? 'Piano' : 'Vocal';
  $('lvl-vocals-row').hidden = pianoMode;
  $('lvl-piano-row').hidden = !pianoMode;
  notesBox.disabled = pianoMode;
  notesBox.checked = showNotes || pianoMode;
}
function setPianoMode(on: boolean) {
  if (on === pianoMode) return;
  pianoMode = on;
  localStorage.setItem('songmatch-pianomode', on ? '1' : '0');
  showPianoMode();
  if (on) preloadPiano();
  if (!notesShown()) closeNoteBar();
  applyMode();
  // Whatever is playing switches over now.
  if (practice.active) { stopPractice(); startPractice(); }
  else if (hearing) stopHearing();
  else if (playing) { offset = now(); play(); }
  draw();
}
const hideBox = $<HTMLInputElement>('hideMelody');
hideBox.checked = hideMelody;
hideBox.onchange = () => { hideMelody = hideBox.checked; localStorage.setItem('songmatch-hide', hideMelody ? '1' : '0'); if (hideMelody) closeNoteBar(); draw(); };
const lane = $<HTMLCanvasElement>('lane');
const phrases = () => current?.phrases ?? [];
const selectedPhrase = () => phrases().find((p) => p.id === selected) ?? null;
const STATUS_COLOR = { new: '#3a404a', practice: '#d9534f', mastered: '#5fd38d' };

function drawLane() {
  const { g, w, h } = fit(lane);
  const dur = current!.duration;
  g.clearRect(0, 0, w, h);
  const ps = phrases(), rows = phraseRows(ps);
  for (const [i, p] of ps.entries()) {
    const x = (p.t0 / dur) * w, wd = Math.max(3, ((p.t1 - p.t0) / dur) * w - 2);
    // Overlapping ones are stacked.
    const { row, of } = rows[i], rh = (h - 8 + 2) / of;
    g.fillStyle = STATUS_COLOR[status(p)];
    g.beginPath();
    g.roundRect(x, 4 + row * rh, wd, Math.max(2, rh - 2), Math.min(4, rh / 3));
    g.fill();
    if (p.id === selected) { g.strokeStyle = '#fff'; g.lineWidth = 2; g.stroke(); }
  }
}

lane.onclick = (e) => {
  if (!current) return;
  const r = lane.getBoundingClientRect();
  const t = ((e.clientX - r.left) / r.width) * current.duration;
  // Of the ones there, the one in the row you clicked.
  const y = (e.clientY - r.top - 4) / (r.height - 8), rows = phraseRows(phrases());
  const off = (p: Phrase) => { const { row, of } = rows[phrases().indexOf(p)]; return Math.abs(y - (row + 0.5) / of); };
  const hit = phrases().filter((p) => t >= p.t0 && t <= p.t1).sort((a, b) => off(a) - off(b))[0]
    ?? phrases().reduce<Phrase | null>((best, p) => (!best || Math.abs((p.t0 + p.t1) / 2 - t) < Math.abs((best.t0 + best.t1) / 2 - t) ? p : best), null);
  if (hit) selectPhrase(hit.id);
};

function selectPhrase(id: string) {
  selected = id;
  const p = selectedPhrase()!;
  // Looping: keep playing and jump to the new phrase (showPhrase restarts it).
  if (!practice.active && !(looping && playing)) { pause(); offset = Math.max(0, p.t0 - 0.5); }
  showPhrase();
  draw();
}

function stepPhrase(dir: number) {
  const ps = phrases();
  const i = ps.findIndex((p) => p.id === selected);
  const next = ps[Math.max(0, Math.min(ps.length - 1, i + dir))];
  if (next) selectPhrase(next.id);
}
$('prevPhrase').onclick = () => stepPhrase(-1);
$('nextPhrase').onclick = () => stepPhrase(1);

function phraseLoop() {
  const p = selectedPhrase();
  if (!p) return null;
  const pre = Number($<HTMLSelectElement>('preroll').value) * beat();
  return beatLoop(current?.tempo, p.t0, p.t1, pre);
}

function setLoop(on: boolean) {
  looping = on && !!selectedPhrase();
  $('loopBtn').classList.toggle('on', looping);
  $('loopBtn').textContent = looping ? '⟳ Looping' : '⟳ Loop';
  if (looping) { offset = phraseLoop()!.a; play(); }
  else if (playing) { offset = now(); play(); }
  else loopRange = null;
}
$('loopBtn').onclick = () => setLoop(!looping);

function showPhrase() {
  const ps = phrases();
  const p = selectedPhrase();
  $<HTMLButtonElement>('practiceBtn').disabled = !p;
  $<HTMLButtonElement>('loopBtn').disabled = !p;
  $<HTMLButtonElement>('delPhrase').disabled = !p;
  // Changed phrase or nudged its ends while looping: loop the new range.
  if (looping && playing) {
    const r = phraseLoop();
    if (r && (!loopRange || r.a !== loopRange.a || r.b !== loopRange.b)) { offset = r.a; play(); }
  }
  if (!p) {
    $('phraseName').textContent = ps.length ? 'No region selected' : `${TOUCH ? 'Hold and drag' : 'Drag'} on the roll to make a region`;
    $('phraseName').title = $('phraseInfo').textContent = '';
    return;
  }
  const n = notesIn(current!.notes, p).length;
  const st = status(p);
  const fmt = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
  $('phraseName').textContent = `Region ${ps.indexOf(p) + 1} of ${ps.length}`;
  $('phraseName').title = `${fmt(p.t0)}–${fmt(p.t1)} · ${n} notes`;
  // Progress only: a dot per pass in a row towards mastering it.
  const streak = Math.min(p.streak, grading.mastered);
  $('phraseInfo').textContent = st === 'mastered' ? '✓ Mastered' : st === 'new' ? '' : '●'.repeat(streak) + '○'.repeat(grading.mastered - streak);
  $('phraseInfo').title = st === 'mastered' || st === 'new' ? '' : `${p.streak} of ${grading.mastered} passes in a row`;
}

async function savePhrase(p: Phrase) {
  if (!current) return;
  current.phrases = phrases().map((q) => (q.id === p.id ? p : q)).sort(byTime);
  await updateSong(current);
  showPhrase();
  draw();
}

document.querySelectorAll<HTMLButtonElement>('[data-adj]').forEach((b) => {
  b.onclick = () => {
    const p = selectedPhrase();
    if (!p) return;
    const [edge, dir] = b.dataset.adj!.split(':');
    const q = { ...p, [edge]: Math.max(0, (p as any)[edge] + Number(dir) * beat()) } as Phrase;
    if (q.t1 - q.t0 < beat()) return;
    savePhrase(q);
  };
});

$('redetect').onclick = async () => {
  if (!current) return;
  if (phrases().some((p) => p.attempts.length) && !confirm('Re-detect regions? Scores and region edits are lost.')) return;
  current.phrases = detectPhrases(current.notes, current.tempo ?? null);
  selected = current.phrases[0]?.id ?? null;
  await updateSong(current);
  showPhrase();
  draw();
};

// Practice settings, remembered.
const SETTINGS = ['preroll', 'countin', 'guide', 'autoNext', 'hearMode', 'hearInst', 'autoHear', 'strict'] as const;
const saved = { preroll: '4', countin: '1', guide: '0', autoNext: false, hearMode: 'lr', hearInst: true, autoHear: false, strict: 'normal',
  ...JSON.parse(localStorage.getItem('songmatch-practice') || '{}') };
for (const k of SETTINGS) {
  const el = $<HTMLInputElement>(k);
  if (el.type === 'checkbox') el.checked = !!saved[k]; else el.value = saved[k] ?? el.value;
  el.onchange = () => {
    const out: Record<string, unknown> = {};
    for (const j of SETTINGS) { const e2 = $<HTMLInputElement>(j); out[j] = e2.type === 'checkbox' ? e2.checked : e2.value; }
    localStorage.setItem('songmatch-practice', JSON.stringify(out));
  };
}

// Grading settings panel. Picking a preset fills the pitch and timing
// sliders; moving one of those makes it Custom. Pass mark and passes to
// master stand on their own.
const GRADING_UI: [keyof Grading, string, number, (v: number) => string][] = [
  ['full', 'g-full', 100, (v) => `±${v}¢`],
  ['zero', 'g-zero', 100, (v) => `±${v}¢`],
  ['slack', 'g-slack', 1000, (v) => `±${(v / 1000).toFixed(2)} s`],
  ['maxShift', 'g-shift', 1000, (v) => `±${(v / 1000).toFixed(2)} s`],
  ['slide', 'g-slide', 1, (v) => (v > SLIDE_MAX ? 'off' : `${v} st/s`)],
  ['pass', 'g-pass', 100, (v) => `${v}%`],
  ['mastered', 'g-master', 1, (v) => `${v}×`],
];
// The slide slider's far right is "off" (grade slides too), stored as 0.
const SLIDE_MAX = 40;
function showGrading(refresh = true) {
  for (const [k, id, scale, fmt] of GRADING_UI) {
    const v = k === 'slide' && !grading.slide ? SLIDE_MAX + 1 : Math.round((grading[k] ?? 0) * scale);
    $<HTMLInputElement>(id).value = String(v);
    $(`${id}-out`).textContent = fmt(v);
  }
  localStorage.setItem('songmatch-grading', JSON.stringify(grading));
  if (refresh) { showPhrase(); draw(); }
}
function usePreset() {
  const name = $<HTMLSelectElement>('strict').value as Strictness;
  if (name in LEVELS) { const { full, zero, slack, maxShift } = LEVELS[name]; Object.assign(grading, { full, zero, slack, maxShift }); }
}
for (const [k, id, scale] of GRADING_UI) {
  $<HTMLInputElement>(id).oninput = () => {
    grading[k] = Number($<HTMLInputElement>(id).value) / scale;
    if (k === 'slide' && grading.slide! > SLIDE_MAX) grading.slide = 0;
    // Full credit always ends before credit runs out.
    if (k === 'full' && grading.zero < grading.full + 0.05) grading.zero = grading.full + 0.05;
    if (k === 'zero' && grading.full > grading.zero - 0.05) grading.full = Math.max(0.05, grading.zero - 0.05);
    if (k !== 'pass' && k !== 'mastered' && k !== 'slide' && $<HTMLSelectElement>('strict').value !== 'custom') {
      $<HTMLSelectElement>('strict').value = 'custom';
      $('strict').dispatchEvent(new Event('change'));
    }
    showGrading();
  };
}
$('strict').addEventListener('change', () => { usePreset(); showGrading(); });
$('gradingBtn').onclick = () => {
  const panel = $('gradingPanel');
  panel.hidden = !panel.hidden;
  $('gradingBtn').classList.toggle('on', !panel.hidden);
};
$('gradingReset').onclick = () => {
  Object.assign(grading, GRADING_DEFAULT);
  $<HTMLSelectElement>('strict').value = 'normal';
  $('strict').dispatchEvent(new Event('change'));
};
usePreset();
showGrading(false);

// ---------------------------------------------------------------- practice loop
//
// One rep: [pre-roll + phrase, with the vocal] → count-in clicks →
// [pre-roll + phrase, instrumental only] while the mic records → grade.
// Then again, until you stop. In Piano mode the notes on the piano stand in for
// the vocal, and the take is graded on the notes.

const recorder = new Recorder(actx);
type Seg = { ctx0: number; ctx1: number; song0: number; rate: number };
// session: bumped each time practice starts, so a take still being scored from before is dropped.
const practice = { active: false, segs: [] as Seg[], timers: [] as number[], rep: 0, hold: 0, session: 0 };
let lastTake: {
  phraseId: string; start: number; rate: number; hop: number; pitch: Float32Array; audio: Float32Array; gain: number;
  vs: Target; grade: LineGrade;
  /** Graded on the notes: each note's credit, keyed by noteKey (an edited note loses its colour). */
  noteCredit?: Map<string, number>;
} | null = null;
const noteKey = (n: { t0: number; t1: number; midi: number }) => `${n.t0}|${n.t1}|${Math.round(n.midi)}`;
let hearing = false;
// Live pitch while you sing: song-time points, drawn green on pitch, red off.
type LivePt = { t: number; midi: number };
const live = { on: false, ctxStart: 0, songStart: 0, rate: 1, phraseId: '', vs: 'line' as Target, pts: [] as LivePt[], lastAt: 0 };
const LIVE_SIZE = 2048;
const liveDet = new PitchDetector(actx.sampleRate, LIVE_SIZE, { minFreq: 65, maxFreq: 1100, threshold: 0.15 });

/** What you're matched against, per frame: the pitch line, or the notes as one (cached per edit). */
let notesLineFor: Note[] | null = null;
let notesLine: Float32Array = new Float32Array(0);
function targetLine(vs: Target): Float32Array {
  const { pitch, notes, hop } = current!;
  if (vs === 'line') return pitch;
  if (notesLineFor !== notes) { notesLine = noteLine(notes, hop, pitch.length); notesLineFor = notes; }
  return notesLine;
}

/** Distance in semitones from the target (the melody's pitch line, or the notes)
 *  around song time t, ignoring octave (a low voice singing a high melody still
 *  matches); null = nothing to sing there. Timing slack as in grading. */
const level = (): Level => grading;
function offTarget(t: number, midi: number, vs: Target): number | null {
  if (!current) return null;
  const line = targetLine(vs), hop = current.hop;
  const LINE_SLACK = level().slack;
  let best: number | null = null;
  for (let k = Math.max(0, Math.floor((t - LINE_SLACK) / hop)); k <= Math.min(line.length - 1, (t + LINE_SLACK) / hop); k++) {
    if (Number.isNaN(line[k])) continue;
    const d = foldDist(midi, line[k]);
    if (best === null || d < best) best = d;
  }
  return best;
}
// Where the melody slides between notes (not graded), cached per song and setting.
// The notes have no slides: they step from key to key.
let slidesFor: [Float32Array, number] | null = null;
let slides: Uint8Array = new Uint8Array(0);
function inSlide(t: number, vs: Target): boolean {
  if (vs === 'notes') return false;
  const { pitch, hop } = current!;
  const s = grading.slide ?? SLIDE_DEFAULT;
  if (!slidesFor || slidesFor[0] !== pitch || slidesFor[1] !== s) { slides = slideMask(pitch, hop, 0, pitch.length, s); slidesFor = [pitch, s]; }
  return !!slides[Math.round(t / hop)];
}
function matchColour(t: number, midi: number, vs: Target) {
  const d = offTarget(t, midi, vs);
  if (d === null || inSlide(t, vs)) return 'rgba(220,225,235,0.8)';
  const L = level();
  return d <= L.full ? '#57f0a0' : d < L.zero ? '#ffc94d' : '#ff6464';
}

function liveTick() {
  if (!live.on || !recorder.recording) return;
  const now = performance.now();
  if (now - live.lastAt < 12) return;
  live.lastAt = now;
  const got = recorder.latest(LIVE_SIZE);
  if (!got) return;
  const r = liveDet.detect(got.data);
  if (!r.freq || r.clarity < 0.8 || r.rms < 0.006) return;
  const ctxT = (got.frame + LIVE_SIZE / 2) / actx.sampleRate;
  const t = live.songStart + (ctxT - live.ctxStart) * live.rate;
  live.pts.push({ t, midi: 69 + 12 * Math.log2(r.freq / 440) });
}
const clickGain = actx.createGain();
clickGain.gain.value = 0.5;
clickGain.connect(actx.destination);

function practiceTime() {
  const heard = actx.currentTime - heardDelay();
  for (const s of practice.segs) if (heard >= s.ctx0 && heard <= s.ctx1) return (practice.hold = s.song0 + (heard - s.ctx0) * s.rate);
  return practice.hold;
}

/** Plays song time [from, from + dur) at ctx time `when`, the melody (the vocal,
 *  or in Piano mode the notes on the piano) at `melody`; returns when it ends. */
function playSeg(when: number, from: number, dur: number, melody: number, inst: number, vs: Target) {
  const end = player.play(when, from, dur, { vocals: vs === 'notes' ? 0 : melody, instrumental: inst });
  if (vs === 'notes') playNotes({ when, from, to: from + dur, rate: player.speed, level: melody });
  practice.segs.push({ ctx0: when, ctx1: end, song0: from, rate: player.speed });
  return end;
}

function click(when: number, accent: boolean) {
  const o = actx.createOscillator();
  const g = actx.createGain();
  o.frequency.value = accent ? 1500 : 1000;
  g.gain.setValueAtTime(0, when);
  g.gain.linearRampToValueAtTime(1, when + 0.002);
  g.gain.exponentialRampToValueAtTime(0.001, when + 0.06);
  o.connect(g).connect(clickGain);
  o.start(when);
  o.stop(when + 0.08);
}

// Practice settings (the rows under the phrase, and grading) fold away behind
// ⚙ in the full view. Remembered. The phone keeps them in its settings sheet.
{
  const KEY = 'songmatch-practice-settings';
  const show = (on: boolean) => { $('practice').classList.toggle('settings-open', on); $('practiceSettings').classList.toggle('on', on); };
  show(localStorage.getItem(KEY) === 'open');
  $('practiceSettings').onclick = () => {
    const on = !$('practice').classList.contains('settings-open');
    show(on);
    localStorage.setItem(KEY, on ? 'open' : 'closed');
  };
}
const pstatus = (text: string, sing = false) => { $('pstatus').textContent = text; $('pstatus').className = sing ? 'sing' : ''; };
const later = (ctxTime: number, fn: () => void) => {
  practice.timers.push(window.setTimeout(fn, Math.max(0, (ctxTime - actx.currentTime) * 1000)));
};

async function startPractice() {
  stopHearing();
  if (looping) setLoop(false);
  if (!current || !buffers || !selectedPhrase()) return;
  pause();
  const session = ++practice.session;
  try {
    audioSession(true);
    await actx.resume();
    await recorder.start();
  } catch (e: any) {
    pstatus(`Can't use the microphone: ${e?.message || e}. Allow it in the browser's site settings.`);
    return;
  }
  if (!(await preparePlayer()) || session !== practice.session) return;
  closeNoteBar();
  practice.active = true;
  applyMode();
  $('practiceBtn').textContent = 'Stop';
  $('practiceBtn').classList.add('stop');
  rep();
  loop();
}

function stopPractice() {
  if (!practice.active) return;
  practice.active = false;
  practice.session++;
  practice.timers.forEach(clearTimeout);
  practice.timers = [];
  practice.segs = [];
  recorder.recording = false;
  live.on = false;
  hearing = false;
  pans.vocals.pan.value = pianoPan.pan.value = 0;
  applyMode();
  stopSources();
  offset = practice.hold;
  $('practiceBtn').textContent = 'Practice';
  $('practiceBtn').classList.remove('stop');
  $('meterWrap').hidden = true;
  if (!/Mastered|Can't/.test($('pstatus').textContent || '')) pstatus('');
  draw();
}

$('practiceBtn').onclick = () => (practice.active ? stopPractice() : startPractice());

function rep() {
  const p = selectedPhrase();
  if (!practice.active || !p || !current) return;
  stopSources();
  practice.segs = [];
  const P = beat();
  const pre = Number($<HTMLSelectElement>('preroll').value) * P;
  const count = Number($<HTMLSelectElement>('countin').value);
  const guide = Number($<HTMLSelectElement>('guide').value);
  // Pre-roll + phrase, from beat to beat, so the count-in and your turn land in time.
  const { a: from, b: to } = beatLoop(current.tempo, p.t0, p.t1, pre);
  const dur = to - from;
  const vs = target(), session = practice.session;
  const melody = vs === 'notes' ? levels.piano : levels.vocals;

  // Song times above; ctx times below, which run 1/speed as long when slowed down.
  const rate = player.speed;
  const T0 = actx.currentTime + Math.max(0.15, player.lead());
  practice.hold = from;
  const listenEnd = playSeg(T0, from, dur, melody, levels.instrumental, vs);
  pstatus(rate === 1 ? 'Listen…' : `Listen… ${Math.round(rate * 100)}%`);

  const beatCtx = P / rate;
  // The count-in carries on the beat where the listen ends; your turn comes in on the beat after it.
  const clickStart = current.tempo ? listenEnd : listenEnd + 0.3;
  for (let k = 0; k < count; k++) click(clickStart + k * beatCtx, k === 0);
  later(clickStart - 0.1, () => pstatus(`Your turn in ${count}…`));
  const turn = clickStart + count * beatCtx;
  later(turn - 0.25, () => {
    recorder.begin();
    Object.assign(live, { on: true, ctxStart: turn + heardDelay() + recorder.inputLatency, songStart: from, rate, phraseId: p.id, vs, pts: [] });
  });
  const turnEnd = playSeg(turn, from, dur, guide * melody, levels.instrumental, vs);
  // The music stops on the beat; the mic listens a moment longer for a late last note.
  const micEnd = turnEnd + 0.4 / rate;
  later(turn + Math.max(0, (p.t0 - from) / rate - 0.2), () => { pstatus('Sing!', true); $('meterWrap').hidden = false; });

  const lat = heardDelay() + recorder.inputLatency; // you hear late, and the mic hears you late
  later(micEnd + lat + 0.05, () => {
    $('meterWrap').hidden = true;
    live.on = false;
    // Song time `from` was heard at ctx time `turn + heardDelay`; you sang it back
    // and the mic got it `inputLatency` later.
    const windowStart = turn + lat;
    const audio = recorder.end(windowStart, micEnd + lat);
    pstatus('Scoring…');
    const id = `${p.id}:${++practice.rep}`;
    takes.set(id, { phraseId: p.id, start: from, rate, audio: audio.slice(), vs, session });
    analyser.postMessage({ type: 'take', id, audio, sampleRate: actx.sampleRate }, [audio.buffer]);
  });
}

const takes = new Map<string, { phraseId: string; start: number; rate: number; audio: Float32Array; vs: Target; session: number }>();

async function onTake(m: { id: string; notes: Note[]; pitch: Float32Array; hop: number }) {
  const info = takes.get(m.id);
  takes.delete(m.id);
  if (!info || !current || !practice.active || info.session !== practice.session) return;
  const p = phrases().find((q) => q.id === info.phraseId);
  if (!p) return;
  // Graded on the pitch line, or in Piano mode on the notes. A take sung slowed
  // down covers song time at `rate` per second, so its frames are that much shorter.
  const hop = current.hop, sungHop = m.hop * info.rate;
  let grade: LineGrade, notes: NotesGrade | null = null;
  if (info.vs === 'notes') grade = notes = gradeNotes(current.notes, hop, p.t0, p.t1, m.pitch, sungHop, info.start, level());
  else grade = gradeLine(current.pitch, current.strength, hop, Math.floor(p.t0 / hop), Math.ceil(p.t1 / hop), m.pitch, sungHop, info.start, level());
  let peak = 0;
  for (const v of info.audio) peak = Math.max(peak, Math.abs(v));
  lastTake = {
    phraseId: p.id, start: info.start, rate: info.rate, hop: sungHop, pitch: m.pitch, audio: info.audio,
    gain: peak > 0 ? Math.min(10, 0.7 / peak) : 1, vs: info.vs, grade,
    noteCredit: notes ? new Map(notes.notes.map((r) => [noteKey(r), r.credit])) : undefined,
  };
  $<HTMLButtonElement>('hearBtn').disabled = false;
  const updated = record(p, grade.score, grading.pass);
  await savePhrase(updated);
  showResult(grade, updated, info.rate, notes);

  if (!practice.active) return;
  if (status(updated) === 'mastered' && $<HTMLInputElement>('autoNext').checked) {
    const ps = phrases();
    const next = ps.slice(ps.indexOf(updated) + 1).find((q) => status(q) !== 'mastered');
    if (next) { selected = next.id; showPhrase(); }
  }
  if ($<HTMLInputElement>('autoHear').checked) practice.timers.push(window.setTimeout(() => hearTake(() => practice.timers.push(window.setTimeout(rep, 700))), 900));
  else practice.timers.push(window.setTimeout(rep, 1600));
}

// ---------------------------------------------------------------- listen back
// Your take against the original: the take's first sample is song time
// `lastTake.start` (latency already taken out), so both start together.

const hearTimers: number[] = [];
function stopHearing() {
  if (!hearing) return;
  hearing = false;
  hearTimers.splice(0).forEach(clearTimeout);
  stopSources();
  practice.segs = [];
  pans.vocals.pan.value = pianoPan.pan.value = 0;
  applyMode();
}

function hearTake(after?: () => void) {
  const lt = lastTake;
  if (!lt || !buffers || !current) return;
  if (!after) { if (practice.active) stopPractice(); if (playing) pause(); }
  stopHearing();
  audioSession(recorder.ready);
  actx.resume();
  stopSources();
  practice.segs = [];
  const mode = $<HTMLSelectElement>('hearMode').value;
  const pan = { take: [0, 0], lr: [-1, 1], rl: [1, -1], both: [0, 0] }[mode] ?? [0, 0];
  const dur = lt.audio.length / actx.sampleRate;
  // The original at the speed you sang it at, so the two line up.
  const T0 = actx.currentTime + Math.max(0.1, player.lead(lt.rate));
  const take = actx.createBuffer(1, lt.audio.length, actx.sampleRate);
  take.getChannelData(0).set(lt.audio);
  const src = actx.createBufferSource();
  src.buffer = take;
  src.connect(new GainNode(actx, { gain: lt.gain })).connect(new StereoPannerNode(actx, { pan: pan[0] })).connect(master);
  src.start(T0);
  sources.push(src);
  pans.vocals.pan.value = pianoPan.pan.value = pan[1];
  // The original is what the take was graded on: the vocal, or the notes on the piano.
  const orig = mode !== 'take';
  player.play(T0, lt.start, dur * lt.rate, {
    vocals: orig && lt.vs === 'line' ? levels.vocals : 0,
    instrumental: $<HTMLInputElement>('hearInst').checked ? levels.instrumental : 0,
  }, { rate: lt.rate });
  if (orig && lt.vs === 'notes') playNotes({ when: T0, from: lt.start, to: lt.start + dur * lt.rate, rate: lt.rate, level: levels.piano });
  practice.segs.push({ ctx0: T0, ctx1: T0 + dur, song0: lt.start, rate: lt.rate });
  practice.hold = lt.start;
  hearing = true;
  applyMode();
  const what = lt.vs === 'notes' ? 'the piano' : 'the original';
  pstatus(mode === 'take' ? 'Your take…' : mode === 'both' ? `You + ${what}…` : `You (${mode === 'lr' ? 'left' : 'right'}) vs ${what}…`);
  requestAnimationFrame(loop);
  const t = window.setTimeout(() => {
    stopHearing();
    if (after) after(); else pstatus('');
  }, (T0 + dur - actx.currentTime) * 1000 + 100);
  (after ? practice.timers : hearTimers).push(t);
}
$('hearBtn').onclick = () => hearTake();

function showResult(g: LineGrade, p: Phrase, rate = 1, ng: NotesGrade | null = null) {
  const pct = Math.round(g.score * 100);
  const pass = p.attempts[p.attempts.length - 1].pass;
  const st = status(p);
  // The score once, big; the colours on the roll say what was hit. At most one
  // short note, when there's something it can't show.
  pstatus(st === 'mastered' ? 'Mastered!' : '');
  let note = '';
  if (ng && !ng.notes.length) note = 'No notes to sing';
  else if (!g.sungAny) note = "Didn't hear you: check the mic";
  else if (ng) note = `${ng.hits}/${ng.notes.length} notes`;
  // shift is in song time; slowed down, you were that much more out in real time.
  else if (g.shift) note = `${Math.abs(g.shift / rate).toFixed(1)} s ${g.shift > 0 ? 'late' : 'early'}`;
  $('presult').innerHTML = `<span class="score ${pass ? 'pass' : 'fail'}">${pct}%</span>` + (note ? `<span class="note">${note}</span>` : '');
}

function closeSong() {
  stopPractice();
  pause();
  current = null;
  buffers = null;
  player.setBuffers(null);
  $('song').hidden = true;
  document.documentElement.classList.remove('song-open');
  $('placeholder').hidden = false;
}

function computePeaks(l: Int16Array, r: Int16Array) {
  const step = Math.round(RATE * 0.01);
  const out = new Float32Array(Math.ceil(l.length / step));
  for (let b = 0; b < out.length; b++) {
    let m = 0;
    for (let k = b * step, end = Math.min(l.length, k + step); k < end; k++) {
      const a = Math.abs(l[k] + r[k]) / 0x10000;
      if (a > m) m = a;
    }
    out[b] = m;
  }
  return out;
}

/** Pitch rows that fit the notes in the visible window, at least an octave tall,
 *  then scrolled by pitchOff. With no notes in view, the last fit stays. */
function fitView(t0: number, snap = false) {
  const notes = current!.notes.filter((n: Note) => n.t1 >= t0 && n.t0 <= t0 + windowSec);
  if (notes.length) {
    let lo = Math.min(...notes.map((n) => Math.round(n.midi))) - 2;
    let hi = Math.max(...notes.map((n) => Math.round(n.midi))) + 2;
    if (hi - lo < MIN_SPAN) {
      const mid = (lo + hi) / 2;
      lo = Math.round(mid - MIN_SPAN / 2);
      hi = lo + MIN_SPAN;
    }
    fitRows = { lo, hi };
  }
  const lo = fitRows.lo + pitchOff, hi = fitRows.hi + pitchOff;
  if (snap) return { lo, hi };
  // Ease toward the target so the roll doesn't jump while playing.
  const k = playing || practice.active || hearing ? 0.12 : 1;
  return { lo: view.lo + (lo - view.lo) * k, hi: view.hi + (hi - view.hi) * k };
}

/** Scrolls the rows by d semitones (up: +), as far as an octave past the song's
 *  lowest and highest notes. False if they couldn't move that way. */
function scrollPitch(d: number): boolean {
  const ns = current?.notes;
  if (!ns?.length || !d) return false;
  let lo = Infinity, hi = -Infinity;
  for (const n of ns) { const m = Math.round(n.midi); if (m < lo) lo = m; if (m > hi) hi = m; }
  const min = Math.min(0, lo - 12 - fitRows.lo), max = Math.max(0, hi + 12 - fitRows.hi);
  const next = Math.max(min, Math.min(max, pitchOff + d));
  const moved = next - pitchOff;
  if (Math.abs(moved) < 1e-6) return false;
  pitchOff = next;
  view = { lo: view.lo + moved, hi: view.hi + moved }; // at once, even while the roll is easing
  draw();
  return true;
}
const rowPx = () => roll.clientHeight / (view.hi - view.lo + 1);

// ---------------------------------------------------------------- drawing

const overview = $<HTMLCanvasElement>('overview');
const roll = $<HTMLCanvasElement>('roll');
const ZOOMS = [2, 3, 4, 6, 8, 12, 16, 24]; // seconds shown in the roll
let windowSec = 6;
const MIN_SPAN = 12; // semitones
const LEAD = 0.3; // playhead position in the roll, as a fraction of its width
const GUTTER = 44;

function fit(c: HTMLCanvasElement) {
  const dpr = devicePixelRatio || 1;
  const w = c.clientWidth, h = c.clientHeight;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
  }
  const g = c.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { g, w, h };
}

const rollStart = (t: number) => Math.max(0, t - windowSec * LEAD);

function draw() {
  if (!current) return;
  const t = now();
  $('time').textContent = `${fmtTime(t)} / ${fmtTime(current.duration)}`;
  drawOverview(t);
  drawLane();
  drawRoll(t);
}

function drawOverview(t: number) {
  const { g, w, h } = fit(overview);
  const dur = current!.duration;
  g.clearRect(0, 0, w, h);
  // Roll window.
  const x0 = (rollStart(t) / dur) * w;
  g.fillStyle = 'rgba(255,255,255,0.05)';
  g.fillRect(x0, 0, (windowSec / dur) * w, h);
  // Vocal waveform.
  g.fillStyle = '#7cb7ff';
  const per = peaks.length / w;
  for (let x = 0; x < w; x++) {
    let m = 0;
    for (let k = Math.floor(x * per), e = Math.floor((x + 1) * per); k < e; k++) if (peaks[k] > m) m = peaks[k];
    const bh = Math.max(1, m * (h - 8));
    g.fillRect(x, (h - bh) / 2, 1, bh);
  }
  if (current!.marker !== undefined) drawMarker(g, (current!.marker / dur) * w, h);
  // Playhead.
  g.fillStyle = '#fff';
  g.fillRect((t / dur) * w - 1, 0, 2, h);
}

/** The return point: a line with a ▼ on top, which shows beside the playhead when that's on it. */
function drawMarker(g: CanvasRenderingContext2D, x: number, h: number) {
  g.fillStyle = '#4dd0e1';
  g.fillRect(x - 1, 0, 2, h);
  g.beginPath();
  g.moveTo(x - 7, 0);
  g.lineTo(x + 7, 0);
  g.lineTo(x, 10);
  g.fill();
}

// Display copy of the melody line: median then mean over 50 ms, within
// voiced runs, so mic-level jitter doesn't read as wobble. Cached per song.
let smoothFor: Float32Array | null = null;
let smooth: Float32Array = new Float32Array(0);
function smoothedPitch(): Float32Array {
  if (smoothFor === current!.pitch) return smooth;
  const p = current!.pitch, n = p.length;
  const med = new Float32Array(n).fill(NaN);
  const win: number[] = [];
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(p[i])) continue;
    win.length = 0;
    for (let k = i - 2; k <= i + 2; k++) if (k >= 0 && k < n && !Number.isNaN(p[k])) win.push(p[k]);
    win.sort((a, b) => a - b);
    med[i] = win[win.length >> 1];
  }
  smooth = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(med[i])) continue;
    let s = 0, c = 0;
    for (let k = i - 2; k <= i + 2; k++) if (k >= 0 && k < n && !Number.isNaN(med[k])) { s += med[k]; c++; }
    smooth[i] = s / c;
  }
  smoothFor = current!.pitch;
  return smooth;
}

function drawMelodyLine(
  g: CanvasRenderingContext2D, t0: number, X: (s: number) => number, Yf: (m: number) => number,
  rowH: number, ph: Phrase | null,
) {
  const { hop, strength } = current!;
  const pitch = smoothedPitch();
  const graded = !live.on && lastTake?.vs === 'line' && ph && lastTake.phraseId === ph.id ? lastTake.grade : null;
  const dim = pianoMode ? 0.3 : 1; // Piano mode sings the notes: the line stays, faintly, for reference
  const k0 = Math.max(0, Math.floor(t0 / hop) - 2), k1 = Math.min(pitch.length, Math.ceil((t0 + windowSec) / hop) + 2);
  const maxHalf = Math.max(2, Math.min(rowH * 0.32, 6));
  const tint = (k: number): [number, number, number] => {
    const gi = graded ? k - graded.first : -1;
    const c = graded && gi >= 0 && gi < graded.credit.length ? graded.credit[gi] : NaN;
    if (Number.isNaN(c)) return [150, 185, 235];
    return c >= 0.99 ? [110, 214, 160] : c > 0 ? [236, 196, 110] : [236, 112, 103];
  };
  for (let k = k0; k < k1; ) {
    if (Number.isNaN(pitch[k])) { k++; continue; }
    const run: number[] = [];
    while (k < k1 && !Number.isNaN(pitch[k]) && (!run.length || Math.abs(pitch[k] - pitch[run[run.length - 1]]) < 3)) run.push(k++);
    if (run.length < 2) continue;
    const pts = run.map((i) => ({ x: X(i * hop), y: Yf(pitch[i]), s: strength ? Math.pow(strength[i], 0.7) : 0.8, i }));
    // Ribbon outline from the normals of the smoothed path.
    const up: [number, number][] = [], dn: [number, number][] = [];
    for (let j = 0; j < pts.length; j++) {
      const a = pts[Math.max(0, j - 1)], b = pts[Math.min(pts.length - 1, j + 1)];
      let nx = -(b.y - a.y), ny = b.x - a.x;
      const len = Math.hypot(nx, ny) || 1;
      nx /= len; ny /= len;
      const hw = 0.75 + (maxHalf - 0.75) * pts[j].s;
      up.push([pts[j].x + nx * hw, pts[j].y + ny * hw]);
      dn.push([pts[j].x - nx * hw, pts[j].y - ny * hw]);
    }
    const x0 = pts[0].x, x1 = pts[pts.length - 1].x;
    const span = Math.max(1, x1 - x0);
    const grad = (alpha: (s: number) => number) => {
      const gr = g.createLinearGradient(x0, 0, x1, 0);
      const step = Math.max(1, Math.floor(pts.length / 48));
      for (let j = 0; j < pts.length; j += step) {
        const [r, gg, b] = tint(pts[j].i);
        gr.addColorStop(Math.min(1, (pts[j].x - x0) / span), `rgba(${r},${gg},${b},${(dim * alpha(pts[j].s)).toFixed(3)})`);
      }
      const [r, gg, b] = tint(pts[pts.length - 1].i);
      gr.addColorStop(1, `rgba(${r},${gg},${b},${(dim * alpha(pts[pts.length - 1].s)).toFixed(3)})`);
      return gr;
    };
    g.beginPath();
    up.forEach(([x, y], j) => (j ? g.lineTo(x, y) : g.moveTo(x, y)));
    for (let j = dn.length - 1; j >= 0; j--) g.lineTo(dn[j][0], dn[j][1]);
    g.closePath();
    g.fillStyle = grad((s) => 0.06 + 0.26 * s);
    g.fill();
    // Crisp centre line.
    g.beginPath();
    pts.forEach((p, j) => (j ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y)));
    g.lineJoin = g.lineCap = 'round';
    g.lineWidth = 1.6;
    g.strokeStyle = grad((s) => 0.25 + 0.7 * s);
    g.stroke();
    g.lineJoin = 'miter';
    g.lineCap = 'butt';
  }
}

function drawRoll(t: number) {
  const { g, w, h } = fit(roll);
  const t0 = rollStart(t);
  if (!noteDrag) view = fitView(t0); // rows hold still under a note being dragged
  const { lo, hi } = view;
  const rowH = h / (hi - lo + 1);
  const pxs = (w - GUTTER) / windowSec;
  const X = (s: number) => GUTTER + (s - t0) * pxs;
  const Y = (m: number) => h - (m - lo + 0.5) * rowH; // centre of the row for MIDI m
  g.clearRect(0, 0, w, h);

  // Rows: black keys darker, C rows labelled.
  for (let m = Math.floor(lo); m <= Math.ceil(hi); m++) {
    const black = [1, 3, 6, 8, 10].includes(((m % 12) + 12) % 12);
    g.fillStyle = black ? '#121418' : '#181b20';
    g.fillRect(GUTTER, Y(m) - rowH / 2, w - GUTTER, rowH);
    if (m % 12 === 0 || rowH >= 14) {
      g.fillStyle = m % 12 === 0 ? '#c9ced6' : '#69717c';
      g.font = `${Math.min(12, rowH * 0.7)}px system-ui`;
      g.textBaseline = 'middle';
      g.fillText(noteName(m), 6, Y(m));
    }
  }
  // Selected phrase: shaded, with its in and out points.
  const ph = selectedPhrase();
  if (ph && ph.t1 > t0 && ph.t0 < t0 + windowSec) {
    g.fillStyle = 'rgba(255,209,102,0.06)';
    g.fillRect(X(ph.t0), 0, (ph.t1 - ph.t0) * pxs, h);
    // Its ends can be dragged: a grip on each, bright under the mouse or while it's dragged.
    const held = rollDrag?.region ? rollDrag.region.edge : hoverEdge;
    for (const edge of ['t0', 't1'] as const) {
      const x = X(ph[edge]);
      g.fillStyle = held === edge ? '#ffe7ad' : 'rgba(255,209,102,0.7)';
      g.fillRect(x - 1, 0, 2, h);
      g.beginPath();
      g.roundRect(x - 3, h / 2 - 14, 6, 28, 3);
      g.fill();
    }
  }
  // Dragging out a new phrase.
  if (rollDrag?.moved && !rollDrag.region) {
    const a = Math.min(rollDrag.a, rollDrag.b), b = Math.max(rollDrag.a, rollDrag.b);
    g.fillStyle = 'rgba(120,170,255,0.16)';
    g.fillRect(X(a), 0, (b - a) * pxs, h);
    g.fillStyle = 'rgba(120,170,255,0.9)';
    g.fillRect(X(a) - 1, 0, 2, h);
    g.fillRect(X(b) - 1, 0, 2, h);
  }
  // Beat lines (bar lines brighter), or seconds without a tempo.
  const tempo = current!.tempo;
  if (tempo) {
    const p = 60 / tempo.bpm;
    for (const b of beatsBetween(tempo, t0, t0 + windowSec)) {
      const bar = Math.round((b - tempo.first) / p) % 4 === 0;
      g.fillStyle = bar ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.05)';
      g.fillRect(X(b), 0, 1, h);
    }
  } else {
    g.fillStyle = 'rgba(255,255,255,0.06)';
    for (let s = Math.ceil(t0); s < t0 + windowSec; s++) g.fillRect(X(s), 0, 1, h);
  }

  // Vocal loudness, faint, along the bottom.
  g.fillStyle = 'rgba(124,183,255,0.12)';
  const f0 = Math.floor(t0 / 0.01);
  for (let k = f0; k < Math.min(peaks.length, f0 + windowSec * 100); k++) {
    const bh = peaks[k] * h * 0.5;
    g.fillRect(X(k * 0.01), h - bh, Math.max(1, pxs * 0.01), bh);
  }

  // Note estimates: faint, for reference only (not graded). Hidden: sing from memory.
  // In Piano mode they're what you sing and are graded on: solid, the one
  // sounding lit up, and after a take coloured by how you sang each.
  const labels: [string, number, number, string][] = [];
  const noteCredit = !live.on && lastTake?.vs === 'notes' && ph && lastTake.phraseId === ph.id ? lastTake.noteCredit : undefined;
  const moving = playing || practice.active || hearing;
  // The one picked for editing is solid.
  (notesShown() ? current!.notes : []).forEach((n, i) => {
    if (n.t1 < t0 || n.t0 > t0 + windowSec) return;
    const m = Math.round(n.midi);
    const x = X(n.t0), wd = Math.max(2, (n.t1 - n.t0) * pxs);
    const sel = i === selNote;
    const c = noteCredit?.get(noteKey(n));
    const lit = pianoMode && moving && t >= n.t0 && t < n.t1;
    // [r, g, b], fill and edge opacity.
    const [rgb, fa, ea] = c !== undefined
      ? [c >= NOTE_HIT ? '110,214,160' : c >= 0.35 ? '236,196,110' : '236,112,103', 0.42, 0.95]
      : pianoMode ? ['95,211,141', lit ? 0.62 : 0.26, lit ? 1 : 0.75] : ['95,211,141', 0.13, 0.35];
    g.beginPath();
    g.roundRect(x, Y(m) - rowH * 0.42, wd, rowH * 0.84, 3);
    g.fillStyle = `rgba(${rgb},${sel ? Math.max(fa, 0.38) : fa})`;
    g.fill();
    g.lineWidth = sel ? 2 : 1;
    g.strokeStyle = sel ? '#5fd38d' : `rgba(${rgb},${ea})`;
    if (n.glide) g.setLineDash([4, 3]);
    g.stroke();
    g.setLineDash([]);
    if (wd > 26 && rowH >= 10) labels.push([(n.glide ? '~' : '') + noteName(m), x + 4, Y(m), pianoMode || c !== undefined ? 'rgba(225,245,232,0.9)' : 'rgba(155,231,181,0.55)']);
    // Handles on the ends of the picked note and the one under the mouse; the one in use is bright.
    const hov = hoverNote?.i === i ? hoverNote.part : noteDrag?.i === i ? noteDrag.part : null;
    if (sel || hov) {
      const gh = Math.max(8, rowH * 0.62);
      for (const [edge, ex] of [['t0', x], ['t1', x + wd]] as const) {
        g.fillStyle = hov === edge ? '#fff' : 'rgba(255,255,255,0.6)';
        g.beginPath();
        g.roundRect(ex - 2, Y(m) - gh / 2, 4, gh, 2);
        g.fill();
      }
    }
  });

  // The melody's pitch line: a smoothed ribbon whose width and opacity follow
  // how strongly it's sung (fading at breaths and phrase tails), with a crisp
  // centre line. After a take it's tinted by where you matched it.
  if (!hideMelody) drawMelodyLine(g, t0, X, (m) => h - (m - lo + 0.5) * rowH, rowH, ph);

  // Your pitch, coloured by how close it is to the melody: live while you sing,
  // then your last take. Works with the melody hidden too.
  // Sung an octave away from the view? Shift it in so you still see the shape.
  const fold = (m: number) => { while (m < lo - 1) m += 12; while (m > hi + 1) m -= 12; return m; };
  const drawSung = (pts: Iterable<LivePt>, gapSec: number, vs: Target) => {
    // Runs of nearby points, broken at gaps and at jumps (onset glitches).
    const runs: { x: number; y: number; c: string }[][] = [];
    let run: { x: number; y: number; c: string }[] = [];
    let prev: LivePt | null = null, prevM = 0;
    for (const q of pts) {
      if (q.t < t0 - 0.2 || q.t > t0 + windowSec + 0.2) { prev = null; continue; }
      const m = fold(q.midi);
      if (!prev || q.t - prev.t > gapSec || Math.abs(m - prevM) > 2) { if (run.length > 1) runs.push(run); run = []; }
      run.push({ x: X(q.t), y: h - (m - lo + 0.5) * rowH, c: matchColour(q.t, q.midi, vs) });
      prev = q; prevM = m;
    }
    if (run.length > 1) runs.push(run);
    // Light smoothing (3-point median, then mean) so it reads as one line.
    for (const r of runs) {
      const y = r.map((p) => p.y);
      const med = y.map((_, i) => [y[Math.max(0, i - 1)], y[i], y[Math.min(y.length - 1, i + 1)]].sort((a, b) => a - b)[1]);
      r.forEach((p, i) => (p.y = (med[Math.max(0, i - 1)] + med[i] + med[Math.min(med.length - 1, i + 1)]) / 3));
    }
    g.lineJoin = g.lineCap = 'round';
    const path = (r: { x: number; y: number }[]) => { g.beginPath(); r.forEach((p, i) => (i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y))); };
    for (const r of runs) {
      // Dark outline so it stands off the melody ribbon.
      g.strokeStyle = 'rgba(6,8,12,0.75)';
      g.lineWidth = 7;
      path(r);
      g.stroke();
    }
    for (const r of runs) {
      // Coloured by match, with a soft glow; segments grouped by colour.
      let i = 1;
      while (i < r.length) {
        const c = r[i].c;
        let j = i;
        while (j + 1 < r.length && r[j + 1].c === c) j++;
        g.shadowColor = c;
        g.shadowBlur = 8;
        g.strokeStyle = c;
        g.lineWidth = 3.5;
        path(r.slice(i - 1, j + 1));
        g.stroke();
        i = j + 1;
      }
    }
    g.shadowBlur = 0;
    g.lineJoin = 'miter';
    g.lineCap = 'butt';
  };
  if (live.on && ph && live.phraseId === ph.id) drawSung(live.pts, 0.1, live.vs);
  else if (lastTake && ph && lastTake.phraseId === ph.id) {
    const lt = lastTake;
    const pts: LivePt[] = [];
    for (let k = 0; k < lt.pitch.length; k++) if (!Number.isNaN(lt.pitch[k])) pts.push({ t: lt.start + k * lt.hop, midi: lt.pitch[k] });
    drawSung(pts, lt.hop * 1.5, lt.vs);
  }
  g.font = `600 ${Math.min(13, rowH * 0.6)}px system-ui`;
  g.textBaseline = 'middle';
  for (const [text, x, y, colour] of labels) {
    g.fillStyle = colour;
    g.fillText(text, x, y);
  }

  const mk = current!.marker;
  if (mk !== undefined && mk >= t0 && mk <= t0 + windowSec) drawMarker(g, X(mk), h);
  // Gutter edge and playhead.
  g.fillStyle = '#2a2f37';
  g.fillRect(GUTTER - 1, 0, 1, h);
  g.fillStyle = '#fff';
  g.fillRect(X(t) - 1, 0, 2, h);
}

function loop() {
  liveTick();
  draw();
  if (practice.active && recorder.recording) $('meter').style.width = `${Math.min(100, recorder.level() * 250)}%`;
  if (playing || practice.active || hearing) requestAnimationFrame(loop);
}

// Click or drag along the waveform to move the playhead (playback pauses while
// dragging and picks up on release). A touch only seeks once it moves sideways
// or lifts, so scrolling the page past the waveform doesn't move the song.
let ovDrag: { id: number; x0: number; live: boolean; resume: boolean } | null = null;
const ovTime = (clientX: number) => {
  const r = overview.getBoundingClientRect();
  return Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * current!.duration;
};
const ovLive = (d: NonNullable<typeof ovDrag>) => {
  d.live = true;
  stopCoast();
  stopHearing();
  if (playing) { pause(); d.resume = true; }
};
overview.addEventListener('pointerdown', (e) => {
  if (!current || e.button !== 0 || practice.active) return;
  ovDrag = { id: e.pointerId, x0: e.clientX, live: false, resume: false };
  overview.setPointerCapture(e.pointerId);
  if (e.pointerType !== 'touch') { ovLive(ovDrag); offset = ovTime(e.clientX); draw(); }
});
overview.addEventListener('pointermove', (e) => {
  const d = ovDrag;
  if (!d || e.pointerId !== d.id) return;
  if (!d.live) { if (Math.abs(e.clientX - d.x0) < SLOP) return; ovLive(d); }
  offset = ovTime(e.clientX);
  draw();
});
overview.addEventListener('pointerup', (e) => {
  const d = ovDrag;
  if (!d || e.pointerId !== d.id) return;
  ovDrag = null;
  if (!d.live) ovLive(d);
  offset = ovTime(e.clientX);
  if (d.resume) play();
  else draw();
});
overview.addEventListener('pointercancel', () => {
  const d = ovDrag;
  ovDrag = null;
  if (d?.resume) play();
});

// The piano roll. Click or tap to jump; click or tap a note to hear it (see
// "Editing notes" below for dragging and splitting them).
//   Mouse / pen: drag across it to make a phrase (snapped to beats; Alt: no snap).
//   Grab an end of the selected phrase to move that end instead (touch: hold it first).
//   Touch: swipe sideways to move through the song (flick to coast); press and
//   hold, then drag, to make a phrase; pinch to zoom. Either way a phrase drag
//   near the left or right edge scrolls the roll. Up-and-down swipes are
//   left to the page (touch-action: pan-y), so it still scrolls.
const SLOP = 8; // px a touch may wander before it counts as a move
const HOLD_MS = 380; // press this long without moving to start a phrase
type PhraseEdge = 't0' | 't1';
/** An end of phrase `id` being moved; `off`: how far it is from the pointer (s), so it doesn't jump to it. */
type RegionDrag = { id: string; edge: PhraseEdge; off: number; from: number; resume: boolean };
/** A drag from a to b: a new phrase, or with `region` one end of an existing one. */
let rollDrag: {
  a: number; b: number; x0: number; moved: boolean; viewStart: number; free?: boolean; region?: RegionDrag;
} | null = null;
let hoverEdge: PhraseEdge | null = null; // of the selected phrase, under the mouse
let skipClickUntil = 0;
const secPerPx = () => windowSec / Math.max(1, roll.clientWidth - GUTTER);
const clampTime = (t: number) => Math.max(0, Math.min(current?.duration ?? 0, t));
const rollTime = (clientX: number, viewStart: number) => {
  const r = roll.getBoundingClientRect();
  return viewStart + (Math.max(GUTTER, Math.min(r.width, clientX - r.left)) - GUTTER) * secPerPx();
};

/** The end of the selected phrase (the one drawn) at clientX, or null. */
function edgeHit(clientX: number, touch: boolean): { edge: PhraseEdge; px: number } | null {
  const p = selectedPhrase();
  const x = clientX - roll.getBoundingClientRect().left;
  if (!p || x < GUTTER) return null;
  const start = rollStart(now());
  let best: { edge: PhraseEdge; px: number } | null = null;
  for (const edge of ['t0', 't1'] as const) {
    if (p[edge] < start) continue; // off screen
    const px = Math.abs(x - GUTTER - (p[edge] - start) / secPerPx());
    if (px <= (touch ? 18 : 7) && (!best || px < best.px)) best = { edge, px };
  }
  return best;
}

/** What a mouse press would grab: an end of the selected phrase, or a note. Where they
 *  meet, the line itself is the phrase's, unless the note is the picked one. */
function rollHit(e: MouseEvent): { edge: PhraseEdge | null; note: ReturnType<typeof noteHit> } {
  const edge = edgeHit(e.clientX, false), note = noteHit(e, false);
  return edge && (!note || (edge.px <= 3 && note.i !== selNote)) ? { edge: edge.edge, note: null } : { edge: null, note };
}

const regionDrag = (edge: PhraseEdge, t: number): RegionDrag => {
  const p = selectedPhrase()!;
  return { id: p.id, edge, off: p[edge] - t, from: p[edge], resume: false };
};

/** The pointer (or the roll under it) moved: the drag's end follows. */
function dragTo(clientX: number) {
  const d = rollDrag!;
  d.b = clampTime(rollTime(clientX, d.viewStart));
  if (!d.region || !current) return;
  const { id, edge, off, from } = d.region;
  let t = d.b + off;
  // Snaps to beats once it's away from where it was.
  if (Math.abs(d.b - d.a) < 2 * secPerPx()) t = from;
  else if (!d.free && current.tempo) t = snapBeat(current.tempo, t, 'round');
  current.phrases = movePhraseEdge(phrases(), id, edge, t, current.duration);
}

/** Ends a drag that moved: makes the phrase, or keeps the moved end. Cancelled: as it was. */
async function endRollDrag(d: NonNullable<typeof rollDrag>, cancelled: boolean, snap: boolean) {
  if (!d.region) {
    if (cancelled) draw();
    else await makePhrase(Math.min(d.a, d.b), Math.max(d.a, d.b), snap);
    return;
  }
  if (!current) return;
  const { id, edge, from, resume } = d.region;
  if (cancelled) current.phrases = movePhraseEdge(phrases(), id, edge, from, current.duration);
  const saved = updateSong(current);
  showPhrase();
  if (resume && !playing) play();
  else draw();
  await saved;
}

// Dragging out a phrase near either end of the roll scrolls it that way, faster the
// closer to the edge (or past it, with a mouse), so a phrase can be longer than the
// screen. Only towards where the drag is heading, so a press near an edge stays put.
const EDGE = 48; // px
let edgeX = 0, edgeRaf = 0, edgeLast = 0;
function edgeDepth(clientX: number) { // -1…1: how far into the left / right edge, 0 outside
  if (!rollDrag) return 0;
  const r = roll.getBoundingClientRect();
  const x = clientX - r.left;
  if (x < GUTTER + EDGE && clientX < rollDrag.x0 - SLOP) return -Math.min(1, (GUTTER + EDGE - x) / EDGE);
  if (x > r.width - EDGE && clientX > rollDrag.x0 + SLOP) return Math.min(1, (x - r.width + EDGE) / EDGE);
  return 0;
}
function edgeScroll(clientX: number) {
  edgeX = clientX;
  if (edgeRaf || !edgeDepth(clientX)) return;
  edgeLast = performance.now();
  edgeRaf = requestAnimationFrame(edgeStep);
}
function edgeStep(t: number) {
  const d = rollDrag?.moved && current ? edgeDepth(edgeX) : 0;
  if (!d) { edgeRaf = 0; return; }
  const dt = Math.min(50, t - edgeLast) / 1000;
  edgeLast = t;
  // Up to one screen a second, gently at first. The roll follows the playhead.
  const start = Math.max(0, rollStart(now()) + d * Math.abs(d) * windowSec * dt);
  if (start > 0 || rollStart(now()) > 0) offset = clampTime(start + windowSec * LEAD); // at the very start, leave the playhead be
  rollDrag!.viewStart = rollStart(now());
  dragTo(edgeX);
  draw();
  edgeRaf = requestAnimationFrame(edgeStep);
}

roll.addEventListener('pointerdown', (e) => {
  if (!current || noteDrag) return;
  stopCoast();
  const touch = e.pointerType === 'touch';
  // Mouse: any note can be dragged. Touch: only the picked one, so swipes still scrub.
  const grab = !touch && e.button === 0 ? rollHit(e) : null;
  const hit = touch ? noteHit(e, true) : grab?.note;
  if (hit && (!touch || (hit.i === selNote && !touches.size))) return startNoteDrag(e, hit);
  if (touch) return touchDown(e);
  if (e.button !== 0 || e.clientX - roll.getBoundingClientRect().left < GUTTER) return;
  const viewStart = rollStart(now());
  const t = clampTime(rollTime(e.clientX, viewStart));
  rollDrag = { a: t, b: t, x0: e.clientX, moved: false, viewStart, region: grab?.edge ? regionDrag(grab.edge, t) : undefined };
  roll.setPointerCapture(e.pointerId);
});
roll.addEventListener('pointermove', (e) => {
  if (noteDrag) { if (e.pointerId === noteDrag.id) moveNoteDrag(e); return; }
  if (e.pointerType === 'touch') return touchMove(e);
  if (!rollDrag) return hoverCursor(e);
  if (!rollDrag.moved && Math.abs(e.clientX - rollDrag.x0) > (rollDrag.region ? 3 : 6)) {
    rollDrag.moved = true;
    if (playing) { pause(); if (rollDrag.region) rollDrag.region.resume = true; }
    if (practice.active) stopPractice();
    stopHearing();
    rollDrag.viewStart = rollStart(now());
  }
  if (rollDrag.moved) { rollDrag.free = e.altKey; dragTo(e.clientX); edgeScroll(e.clientX); draw(); }
});
roll.addEventListener('pointerup', (e) => {
  if (noteDrag) { if (e.pointerId === noteDrag.id) endNoteDrag(false); return; }
  if (e.pointerType === 'touch') return touchUp(e, false);
  const d = rollDrag;
  rollDrag = null;
  if (!d || !d.moved) return;
  skipClickUntil = performance.now() + 400;
  endRollDrag(d, false, !e.altKey);
});
roll.addEventListener('pointercancel', (e) => {
  if (noteDrag) { if (e.pointerId === noteDrag.id) endNoteDrag(true); return; }
  if (e.pointerType === 'touch') return touchUp(e, true);
  const d = rollDrag;
  rollDrag = null;
  if (d?.moved) endRollDrag(d, true, false);
  else draw();
});
roll.onclick = (e) => {
  if (performance.now() < skipClickUntil) return;
  if (!current) return;
  const r = roll.getBoundingClientRect();
  const x = e.clientX - r.left;
  // The note names: rows back to fitting the notes, if scrolled.
  if (x < GUTTER) { if (pitchOff) { pitchOff = 0; draw(); } return; }
  // A tap on a note picks it and plays it (a mouse did that on the press).
  const hit = noteHit(e, (e as PointerEvent).pointerType !== 'mouse');
  if (hit) { selectNote(hit.i); playNote(current.notes[hit.i]); return; }
  closeNoteBar();
  seek(rollStart(now()) + (x - GUTTER) * secPerPx());
};
// Double-click a note to split it there.
roll.ondblclick = (e) => {
  const hit = noteHit(e, false);
  if (hit) splitNote(hit.i, hit.t);
};

// Touch gestures on the roll.
const touches = new Map<number, { x: number; y: number }>();
let touchMode: 'pending' | 'scrub' | 'phrase' | 'pinch' | 'pitch' | null = null;
let holdTimer: number | undefined;
let resumeAfter = false; // a touch gesture paused playback: play again when it ends
const swipe = { x0: 0, y0: 0, off0: 0, vx: 0, lastX: 0, lastT: 0, lastY: 0 };
let pinchDist = 0; // finger spread at the last zoom step
const spread = () => { const [a, b] = [...touches.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
const pauseForGesture = () => {
  stopHearing();
  if (playing) { pause(); resumeAfter = true; }
};

function touchDown(e: PointerEvent) {
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  clearTimeout(holdTimer);
  if (touches.size === 2) {
    // Second finger: pinch to zoom. Whatever the first finger started is dropped.
    if (touchMode === 'phrase' && rollDrag) { const d = rollDrag; rollDrag = null; endRollDrag(d, true, false); }
    touchMode = 'pinch';
    pinchDist = spread();
    draw();
    return;
  }
  if (touches.size > 2) return;
  touchMode = 'pending';
  Object.assign(swipe, { x0: e.clientX, y0: e.clientY, off0: now(), vx: 0, lastX: e.clientX, lastT: performance.now(), lastY: e.clientY });
  holdTimer = setTimeout(() => {
    if (touchMode !== 'pending' || !current || practice.active) return;
    touchMode = 'phrase';
    resumeAfter = false;
    if (playing) pause();
    stopHearing();
    const viewStart = rollStart(now());
    const t = clampTime(rollTime(swipe.x0, viewStart));
    // Held on an end of the selected phrase: move that end.
    const grip = edgeHit(swipe.x0, true);
    rollDrag = { a: t, b: t, x0: swipe.x0, moved: true, viewStart, region: grip ? regionDrag(grip.edge, t) : undefined };
    navigator.vibrate?.(12);
    draw();
  }, HOLD_MS);
}

function touchMove(e: PointerEvent) {
  const p = touches.get(e.pointerId);
  if (!p) return;
  p.x = e.clientX;
  p.y = e.clientY;
  if (touchMode === 'pinch') {
    if (touches.size < 2) return;
    const d = spread();
    if (d > pinchDist * 1.3) { zoom(-1); pinchDist = d; } // fingers apart: zoom in
    else if (d < pinchDist / 1.3) { zoom(1); pinchDist = d; }
    return;
  }
  if (touchMode === 'pending') {
    const dx = e.clientX - swipe.x0, dy = e.clientY - swipe.y0;
    if (Math.hypot(dx, dy) < SLOP) return;
    clearTimeout(holdTimer);
    if (Math.abs(dx) < Math.abs(dy)) {
      // Mostly up or down. On a phone the rows scroll through the pitches (even while
      // practising: only the view moves); otherwise the page scrolls (a pointercancel follows).
      if (!PHONE || !current) { touchMode = null; return; }
      touchMode = 'pitch';
    } else {
      if (!current || practice.active) { touchMode = null; return; }
      touchMode = 'scrub';
      pauseForGesture();
      swipe.off0 = offset;
    }
  }
  if (touchMode === 'pitch') {
    // The rows follow the finger: down shows higher notes, as if dragging the roll.
    scrollPitch((e.clientY - swipe.lastY) / rowPx());
    swipe.lastY = e.clientY;
    return;
  }
  if (touchMode === 'scrub') {
    // The song follows the finger, like scrolling a page sideways.
    offset = clampTime(swipe.off0 - (e.clientX - swipe.x0) * secPerPx());
    const t = performance.now(), dt = t - swipe.lastT;
    if (dt > 0) swipe.vx = 0.7 * ((e.clientX - swipe.lastX) / dt) + 0.3 * swipe.vx;
    swipe.lastX = e.clientX;
    swipe.lastT = t;
    draw();
  } else if (touchMode === 'phrase' && rollDrag) {
    dragTo(e.clientX);
    edgeScroll(e.clientX);
    draw();
  }
}

function touchUp(e: PointerEvent, cancelled: boolean) {
  if (!touches.delete(e.pointerId)) return;
  clearTimeout(holdTimer);
  if (touchMode === 'pinch') {
    // Stay in pinch until every finger is up, so the last one doesn't scrub.
    if (touches.size === 0) { touchMode = null; skipClickUntil = performance.now() + 400; endGesture(); }
    return;
  }
  const mode = touchMode;
  touchMode = null;
  if (mode === 'pitch') { skipClickUntil = performance.now() + 400; return endGesture(); }
  if (mode === 'phrase') {
    const d = rollDrag;
    rollDrag = null;
    skipClickUntil = performance.now() + 400;
    if (d) endRollDrag(d, cancelled, true);
    else draw();
    return;
  }
  if (mode === 'scrub') {
    skipClickUntil = performance.now() + 400;
    // Flick: coast on, slowing down. A finger that stopped before lifting doesn't.
    const v = !cancelled && performance.now() - swipe.lastT < 80 ? swipe.vx : 0;
    if (Math.abs(v) > 0.25) return coast(v);
  }
  endGesture(); // a tap seeks in the click that follows; playback resumes there
}

function endGesture() {
  if (resumeAfter && current && !playing && !practice.active) play();
  resumeAfter = false;
}

let coastRaf = 0;
function coast(v: number) { // v in px/ms, the finger's speed as it let go
  let last = performance.now();
  const step = (t: number) => {
    const dt = Math.min(50, t - last);
    last = t;
    v *= Math.pow(0.95, dt / 16);
    offset = clampTime(offset - v * dt * secPerPx());
    draw();
    if (Math.abs(v) > 0.02 && offset > 0 && offset < (current?.duration ?? 0)) coastRaf = requestAnimationFrame(step);
    else { coastRaf = 0; endGesture(); }
  };
  coastRaf = requestAnimationFrame(step);
}
// A new touch catches the coasting song where it is (playback still resumes when that touch ends).
function stopCoast() {
  if (coastRaf) { cancelAnimationFrame(coastRaf); coastRaf = 0; }
}

// Once a touch is scrubbing, making a phrase or pinching, the page must not scroll
// or zoom under it; a long press must not open the callout menu.
roll.addEventListener('touchmove', (e) => { if (noteDrag || (touchMode && touchMode !== 'pending')) e.preventDefault(); }, { passive: false });
roll.addEventListener('contextmenu', (e) => e.preventDefault());
roll.addEventListener('gesturestart', (e) => e.preventDefault()); // Safari's own pinch

// ---------------------------------------------------------------- editing notes

// The note estimates can be fixed by hand; the pitch line they came from can't.
// Click or tap a note to hear it and pick it. Drag it by the middle to move it:
// up or down by semitones, sideways in time (each way only once you've moved
// clearly that way, so a pitch change doesn't nudge the timing). Drag an end,
// shown by its handle, to make it shorter or longer; where two notes meet (a
// split) the meeting point slides. Double-click to split where you clicked;
// Split cuts at the playhead (or in the middle). On a touch screen only the
// picked note drags, so swipes still move the song.
// ↑/↓, S, Delete, Esc; Ctrl/⌘+Z undoes. With the bar open, ←/→ pick and play the previous/next note.
type NotePart = 'body' | 't0' | 't1';
let selNote = -1; // index into current.notes, -1 for none
let noteBarOpen = false;
let noteHistory: Note[][] = []; // for undo, newest last
let noteDrag: {
  id: number; i: number; part: NotePart; x0: number; y0: number; midi: number; edgeT: number; rowH: number;
  touch: boolean; moved: boolean; sideways: boolean; before: Note[];
} | null = null;
let hoverNote: { i: number; part: NotePart } | null = null; // under the mouse: its handles show
const noteBar = $('notebar');

/** The note under the pointer and which part of it, or null. Matches drawRoll. */
function noteHit(e: MouseEvent, touch: boolean): { i: number; part: NotePart; t: number } | null {
  if (!current || !notesShown() || practice.active) return null;
  const r = roll.getBoundingClientRect();
  const x = e.clientX - r.left, y = e.clientY - r.top;
  if (x < GUTTER) return null;
  const h = roll.clientHeight, rowH = h / (view.hi - view.lo + 1);
  const pxs = 1 / secPerPx();
  const t = rollStart(now()) + (x - GUTTER) / pxs;
  const midi = view.lo - 0.5 + (h - y) / rowH;
  // The ends can be grabbed a little outside the note, and reach a third of the way in (at most 12 px; 18 by touch).
  const i = noteAt(current.notes, t, midi, (touch ? 14 : 8) / pxs, Math.max(0.5, (touch ? 16 : 6) / rowH));
  if (i < 0) return null;
  const n = current.notes[i];
  const edge = Math.min(touch ? 18 : 12, ((n.t1 - n.t0) * pxs) / 3) / pxs; // s
  return { i, part: t < n.t0 + edge ? 't0' : t > n.t1 - edge ? 't1' : 'body', t };
}

/** Mouse over the roll: a hand over a note's middle, a resize arrow over its ends or the selected phrase's, and the handles drawn. */
function hoverCursor(e: PointerEvent) {
  const over = e.pointerType === 'mouse' ? rollHit(e) : null;
  const hit = over?.note, edge = over?.edge ?? null;
  roll.style.cursor = edge ? 'ew-resize' : !hit ? '' : hit.part === 'body' ? 'grab' : 'ew-resize';
  const h = hit ? { i: hit.i, part: hit.part } : null;
  if (h?.i !== hoverNote?.i || h?.part !== hoverNote?.part || edge !== hoverEdge) { hoverNote = h; hoverEdge = edge; draw(); }
}
roll.addEventListener('pointerleave', () => { if ((hoverNote || hoverEdge) && !noteDrag) { hoverNote = hoverEdge = null; draw(); } });

/** Plays a note on the piano, the key held for the note's length: at least 3 s so it rings out, at most 6 s. */
function playNote(n: Note) {
  audioSession(recorder.ready);
  actx.resume();
  piano.play(n.midi, Math.min(6, Math.max(3, n.t1 - n.t0)));
}

/** Loads the grand piano samples for the open song's range, so a click on a note (or Piano mode) plays at once. */
function preloadPiano() {
  if (!current?.notes.length || piano.sound !== 'grand') return;
  const keys = current.notes.map((n) => Math.round(n.midi));
  piano.preload(Math.min(...keys) - 2, Math.max(...keys) + 2);
}

// The sound of the notes, clicked or in Piano mode, remembered. Picking one plays the picked note.
const soundSel = $<HTMLSelectElement>('pianoSound');
soundSel.value = piano.sound = linePiano.sound = localStorage.getItem('songmatch-piano') === 'electric' ? 'electric' : 'grand';
soundSel.onchange = () => {
  piano.sound = linePiano.sound = soundSel.value as PianoSound;
  localStorage.setItem('songmatch-piano', piano.sound);
  preloadPiano();
  playNote(current?.notes[selNote] ?? { t0: 0, t1: 0, midi: 60 });
};

const notesEditable = () => !!current?.notes.length && notesShown() && !practice.active;

/** Picks and plays the next (1) or previous (-1) note. With none picked, starts from the
 *  playhead. Stopped, the song moves to the note when it's off screen. */
function stepNote(dir: 1 | -1) {
  const notes = current!.notes;
  let i: number;
  if (notes[selNote]) i = Math.max(0, Math.min(notes.length - 1, selNote + dir));
  else {
    const t = now();
    i = dir > 0 ? notes.findIndex((n) => n.t1 > t) : notes.findLastIndex((n) => n.t0 < t);
    if (i < 0) i = dir > 0 ? notes.length - 1 : 0;
  }
  selectNote(i);
  playNote(notes[i]);
  const n = notes[i], start = rollStart(now());
  if (!playing && (n.t0 < start || n.t1 > start + windowSec)) seek(n.t0);
}

function selectNote(i: number) {
  selNote = i;
  noteBarOpen = true;
  showNote();
  draw();
}

function closeNoteBar() {
  if (!noteBarOpen && selNote < 0) return;
  noteBarOpen = false;
  selNote = -1;
  piano.stop();
  showNote();
  draw();
}

function showNote() {
  noteBar.hidden = !noteBarOpen;
  const n = current?.notes[selNote];
  $('noteLabel').textContent = n ? noteName(Math.round(n.midi)) : 'Deleted';
  $('noteLen').textContent = n ? ` · ${(n.t1 - n.t0).toFixed(2)} s` : '';
  for (const id of ['noteDown', 'noteUp', 'noteSplit', 'noteDel']) $<HTMLButtonElement>(id).disabled = !n;
  $<HTMLButtonElement>('noteUndo').disabled = !noteHistory.length;
}

/** Makes `next` the song's notes, remembering `before` for undo, and saves. */
async function commitNotes(next: Note[], before: Note[]) {
  if (!current) return;
  noteHistory.push(before);
  if (noteHistory.length > 100) noteHistory.shift();
  current.notes = next;
  current.notesEdited = true;
  showNote();
  showPhrase();
  draw();
  await updateSong(current);
}

async function undoNotes() {
  const prev = noteHistory.pop();
  if (!current || !prev) return;
  current.notes = prev;
  if (selNote >= prev.length) selNote = -1;
  showNote();
  showPhrase();
  draw();
  await updateSong(current);
}

function nudgeNote(dir: number) {
  const n = current?.notes[selNote];
  if (!n) return;
  const next = setPitch(current!.notes, selNote, Math.round(n.midi) + dir);
  commitNotes(next, current!.notes);
  playNote(next[selNote]);
}

/** Splits note i at t: by default the picked note, at the playhead if it's inside, else in the middle. */
function splitNote(i = selNote, t?: number) {
  const n = current?.notes[i];
  if (!n) return;
  const at = now();
  t ??= at - n.t0 >= MIN_NOTE && n.t1 - at >= MIN_NOTE ? at : (n.t0 + n.t1) / 2;
  const next = splitAt(current!.notes, i, t);
  if (!next) return;
  selNote = i;
  noteBarOpen = true;
  commitNotes(next, current!.notes);
}

function deleteNote() {
  if (!current?.notes[selNote]) return;
  const before = current.notes, i = selNote;
  selNote = -1; // the bar stays open, so Undo is still there
  commitNotes(removeNote(before, i), before);
}

function startNoteDrag(e: PointerEvent, hit: { i: number; part: NotePart }) {
  const n = current!.notes[hit.i];
  noteDrag = {
    id: e.pointerId, i: hit.i, part: hit.part, x0: e.clientX, y0: e.clientY, midi: Math.round(n.midi),
    edgeT: hit.part === 't0' ? n.t0 : n.t1, rowH: roll.clientHeight / (view.hi - view.lo + 1),
    touch: e.pointerType === 'touch', moved: false, sideways: false, before: current!.notes,
  };
  roll.setPointerCapture(e.pointerId);
  roll.style.cursor = hit.part === 'body' ? 'grabbing' : 'ew-resize';
  selectNote(hit.i);
  if (hit.part === 'body') playNote(n);
}

function moveNoteDrag(e: PointerEvent) {
  const d = noteDrag!;
  if (!current) return;
  if (!d.moved && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < (d.touch ? SLOP : 3)) return;
  d.moved = true;
  const dt = (e.clientX - d.x0) * secPerPx();
  if (d.part === 'body') {
    // Pitch follows once you're half a row away; time once you've gone clearly sideways.
    const m = d.midi + Math.round((d.y0 - e.clientY) / d.rowH);
    if (Math.abs(e.clientX - d.x0) > (d.touch ? 16 : 10)) d.sideways = true;
    const shown = Math.round(current.notes[d.i].midi);
    // Back on its own row: the pitch as it was (a slide stays a slide).
    let next = m === d.midi ? d.before : setPitch(d.before, d.i, m);
    if (d.sideways) next = moveNote(next, d.i, dt, current.duration);
    current.notes = next;
    if (m !== shown) playNote(current.notes[d.i]);
  } else {
    // The end keeps the distance it had from the pointer, so it doesn't jump to it.
    current.notes = moveEdge(d.before, d.i, d.part, d.edgeT + dt, current.duration);
  }
  showNote();
  draw();
}

function endNoteDrag(cancelled: boolean) {
  const d = noteDrag!;
  noteDrag = null;
  roll.style.cursor = d.touch ? '' : d.part === 'body' ? 'grab' : 'ew-resize';
  skipClickUntil = performance.now() + 400; // the press already picked and played it
  if (!current) return;
  if (cancelled || current.notes === d.before) { current.notes = d.before; showNote(); draw(); return; }
  commitNotes(current.notes, d.before);
}

for (const [id, fn] of [
  ['noteDown', () => nudgeNote(-1)], ['noteUp', () => nudgeNote(1)], ['noteSplit', () => splitNote()],
  ['noteDel', deleteNote], ['noteUndo', undoNotes], ['noteClose', closeNoteBar],
] as const) $(id).onclick = fn;

async function makePhrase(a: number, b: number, snap: boolean) {
  if (!current) return;
  const tempo = current.tempo;
  if (snap && tempo) { a = snapBeat(tempo, a, 'round'); b = snapBeat(tempo, b, 'round'); }
  if (b - a < MIN_PHRASE) return draw();
  const fresh: Phrase = { id: `u${Date.now()}`, t0: a, t1: b, streak: 0, attempts: [] };
  current.phrases = [...phrases(), fresh].sort(byTime); // others it overlaps stay as they are
  await updateSong(current);
  selectPhrase(fresh.id);
  offset = Math.max(0, a - 0.3);
  draw();
}

async function deletePhrase() {
  const p = selectedPhrase();
  if (!current || !p) return;
  const ps = phrases();
  const i = ps.indexOf(p);
  current.phrases = ps.filter((q) => q !== p);
  await updateSong(current);
  selected = (current.phrases[i] ?? current.phrases[i - 1])?.id ?? null;
  showPhrase();
  draw();
}
$('delPhrase').onclick = deletePhrase;
function zoom(dir: number) {
  const i = ZOOMS.indexOf(windowSec);
  windowSec = ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, i + dir))];
  $('zoomLabel').textContent = `${windowSec} s`;
  draw();
}
$('zoomIn').onclick = () => zoom(-1);
$('zoomOut').onclick = () => zoom(1);
// Trackpad pinch arrives as ctrl+wheel; ⌘/ctrl+scroll works with a mouse.
// A sideways two-finger swipe (or shift+wheel) scrubs the transport; while
// playing, playback pauses during the swipe and picks up from the new spot once
// it settles. Up and down scrolls the rows through the pitches; past the song's
// range, or while the page is still moving (a scroll that started off the roll,
// coasting on), it scrolls the page.
let wheelAcc = 0;
let pageScrolledAt = 0;
document.addEventListener('scroll', () => { pageScrolledAt = performance.now(); }, { passive: true });
let scrubResume = false;
let scrubTimer: number | undefined;
roll.addEventListener('wheel', (e) => {
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    wheelAcc += e.deltaY;
    if (Math.abs(wheelAcc) > 40) { zoom(Math.sign(wheelAcc)); wheelAcc = 0; }
    return;
  }
  const dx = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
  if (!dx || Math.abs(dx) < Math.abs(e.shiftKey ? 0 : e.deltaY)) {
    if (e.shiftKey || !e.deltaY || performance.now() - pageScrolledAt < 300) return;
    const px = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * roll.clientHeight : e.deltaY;
    if (scrollPitch(-px / rowPx())) e.preventDefault();
    return;
  }
  e.preventDefault(); // also keeps the swipe from navigating back/forward
  if (!current || practice.active) return;
  stopHearing();
  if (playing) { pause(); scrubResume = true; }
  const px = e.deltaMode === 1 ? dx * 16 : e.deltaMode === 2 ? dx * roll.clientWidth : dx;
  offset = Math.max(0, Math.min(current.duration, offset + px * (windowSec / Math.max(1, roll.clientWidth - GUTTER))));
  draw();
  clearTimeout(scrubTimer);
  if (scrubResume) scrubTimer = setTimeout(() => { scrubResume = false; if (current && !playing && !practice.active) play(); }, 200);
}, { passive: false });
document.addEventListener('keydown', (e) => {
  if (!current || (e.target as HTMLElement).tagName === 'INPUT') return;
  if (e.key === '=' || e.key === '+') zoom(-1);
  if (e.key === '-') zoom(1);
});
new ResizeObserver(() => draw()).observe(roll); // the window, or the practice settings opening under it
addEventListener('resize', () => draw());

showPianoMode();
refreshLibrary().then(compressOldSongs);

// Dev server only: offer a reload when it has pulled and built a new version.
(async () => {
  const get = () => fetch('/__version', { cache: 'no-store' }).then((r) => (r.ok ? r.text() : null)).catch(() => null);
  const first = await get();
  if (!first) return; // not the dev server (e.g. Vercel)
  const timer = setInterval(async () => {
    const v = await get();
    if (!v || v === first) return;
    clearInterval(timer);
    const bar = document.createElement('div');
    bar.className = 'updatebar';
    bar.innerHTML = 'A new version was pulled. <button>Reload</button>';
    bar.querySelector('button')!.onclick = () => location.reload();
    document.body.appendChild(bar);
  }, 5000);
})();
