// SongMatch app shell: library, adding songs (split + melody), playback, and
// the waveform / piano-roll views.

import type { Note } from './melody/analyze.ts';
import {
  clearModel, clearSongs, deleteSong, listSongs, loadStem, modelCached, saveSong, usage,
  type SongMeta, type Stem,
} from './store.ts';

const RATE = 44100;
const MODEL_BASE = './models/';
const MODEL_MB = 174;
const NOTE_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
const noteName = (m: number) => `${NOTE_NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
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
    li.innerHTML = `<div class="t"><div class="name"></div><div class="sub">${fmtTime(s.duration)} · ${s.notes.length} notes · ${fmtMB(s.bytes)}</div></div><button title="Delete this song">×</button>`;
    li.querySelector('.name')!.textContent = s.title;
    li.onclick = () => openSong(s);
    li.querySelector('button')!.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete “${s.title}”? You'd have to split it again to get it back.`)) return;
      if (current?.id === s.id) closeSong();
      await deleteSong(s.id);
      refreshLibrary();
    };
    ul.appendChild(li);
  }
  $('noSongs').hidden = songs.length > 0;
  refreshStorage();
}

async function refreshStorage() {
  const songBytes = songs.reduce((a, s) => a + s.bytes, 0);
  const model = await modelCached();
  const u = await usage();
  $('storage').innerHTML = `
    <div>Songs: <b>${songs.length}</b> · <b>${fmtMB(songBytes)}</b></div>
    <div>Separation model: <b>${model ? `cached (${MODEL_MB} MB)` : 'not downloaded'}</b></div>
    ${u ? `<div>This site in total: <b>${fmtMB(u.used)}</b> of ${fmtMB(u.quota)} available <span title="The browser updates this figure with a delay after you clear something">(updates with a delay)</span></div>` : ''}`;
  $<HTMLButtonElement>('clearSongs').disabled = songs.length === 0;
  $<HTMLButtonElement>('clearModel').disabled = !model;
}

$('clearSongs').onclick = async () => {
  if (!confirm(`Delete all ${songs.length} songs? Each would have to be split again.`)) return;
  closeSong();
  await clearSongs();
  refreshLibrary();
};

$('clearModel').onclick = async () => {
  if (!confirm(`Clear the separation model? Your songs stay. The next song you add downloads it again (${MODEL_MB} MB).`)) return;
  await clearModel();
  refreshStorage();
};

// ---------------------------------------------------------------- adding a song

const worker = new Worker('split-worker.js', { type: 'module' });
const addFile = $<HTMLInputElement>('addFile');
const addStatus = $('addStatus');
const addBar = $<HTMLProgressElement>('addBar');
let pending: { title: string; duration: number } | null = null;

const setAdd = (text: string, error = false) => {
  addStatus.textContent = text;
  addStatus.className = error ? 'error' : '';
};
const busy = (on: boolean) => {
  $<HTMLButtonElement>('addBtn').disabled = on;
  addFile.disabled = on;
  addBar.hidden = !on;
};

addFile.onchange = async () => {
  const file = addFile.files?.[0];
  addFile.value = '';
  if (!file) return;
  busy(true);
  addBar.value = 0;
  try {
    setAdd('Decoding…');
    const ctx = new OfflineAudioContext(2, 1, RATE); // decodes straight to 44.1 kHz
    const buf = await ctx.decodeAudioData(await file.arrayBuffer());
    // ?short=30 splits only the first 30 s (for quick testing).
    const short = Number(new URLSearchParams(location.search).get('short')) || 0;
    const n = short ? Math.min(buf.length, short * RATE) : buf.length;
    const left = buf.getChannelData(0).slice(0, n);
    const right = (buf.numberOfChannels > 1 ? buf.getChannelData(1) : buf.getChannelData(0)).slice(0, n);
    pending = { title: file.name.replace(/\.[^.]+$/, ''), duration: n / RATE };
    worker.postMessage(
      { type: 'split', left, right, sampleRate: RATE, modelBase: MODEL_BASE, preferGpu: true, analyze: true },
      [left.buffer, right.buffer],
    );
  } catch (e: any) {
    setAdd(`Could not read that file: ${e?.message || e}`, true);
    busy(false);
  }
};

worker.onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'status') setAdd(m.text);
  else if (m.type === 'progress') {
    if (m.phase === 'split') {
      addBar.value = m.total ? (m.step / m.total) * 0.95 : 0;
      if (m.step > 0) {
        const eta = (m.elapsed / m.step) * (m.total - m.step) / 1000;
        setAdd(`Splitting vocal from instrumental… about ${Math.ceil(eta)} s left`);
      }
    } else addBar.value = 0.95 + 0.05 * m.step;
  } else if (m.type === 'done') {
    const id = crypto.randomUUID();
    const stems: Record<Stem, Int16Array[]> = { vocals: m.vocals, instrumental: m.instrumental };
    const meta: SongMeta = {
      id,
      title: pending!.title,
      duration: pending!.duration,
      addedAt: Date.now(),
      sampleRate: RATE,
      bytes: [...m.vocals, ...m.instrumental].reduce((a: number, c: Int16Array) => a + c.byteLength, 0),
      hop: m.melody.hop,
      pitch: m.melody.pitch,
      notes: m.melody.notes,
    };
    try {
      setAdd('Saving…');
      await saveSong(meta, stems);
      setAdd(`Added “${meta.title}” (split in ${Math.round(m.timings.split / 1000)} s).`);
      await refreshLibrary();
      openSong(meta, stems);
    } catch (err: any) {
      setAdd(`Could not save the song: ${err?.message || err}. Try freeing space under Storage.`, true);
    }
    busy(false);
  } else if (m.type === 'error') {
    setAdd(`Split failed: ${m.text}`, true);
    busy(false);
  }
};

// ---------------------------------------------------------------- playback

type Mode = 'mix' | Stem;
const actx = new AudioContext();
let buffers: Record<Stem, AudioBuffer> | null = null;
let sources: AudioBufferSourceNode[] = [];
const gains: Record<Stem, GainNode> = { vocals: actx.createGain(), instrumental: actx.createGain() };
gains.vocals.connect(actx.destination);
gains.instrumental.connect(actx.destination);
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

const now = () => (playing ? Math.min(offset + actx.currentTime - startedAt, current?.duration ?? 0) : offset);

function applyMode() {
  gains.vocals.gain.value = mode === 'instrumental' ? 0 : 1;
  gains.instrumental.gain.value = mode === 'vocals' ? 0 : 1;
  document.querySelectorAll<HTMLButtonElement>('#mode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
}

function stopSources() {
  for (const s of sources) { s.onended = null; try { s.stop(); } catch {} }
  sources = [];
}

function play() {
  if (!buffers || !current) return;
  actx.resume();
  if (offset >= current.duration - 0.05) offset = 0;
  stopSources();
  const when = actx.currentTime + 0.03;
  for (const stem of ['vocals', 'instrumental'] as Stem[]) {
    const s = actx.createBufferSource();
    s.buffer = buffers[stem];
    s.connect(gains[stem]);
    s.start(when, offset);
    sources.push(s);
  }
  sources[0].onended = () => { if (playing) { offset = current!.duration; pause(); } };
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

function seek(t: number) {
  if (!current) return;
  offset = Math.max(0, Math.min(t, current.duration));
  if (playing) play();
  else draw();
}

$('play').onclick = () => (playing ? pause() : play());
document.querySelectorAll<HTMLButtonElement>('#mode button').forEach((b) => {
  b.onclick = () => { mode = b.dataset.mode as Mode; applyMode(); };
});
document.addEventListener('keydown', (e) => {
  if (!current || (e.target as HTMLElement).tagName === 'INPUT') return;
  if (e.code === 'Space') { e.preventDefault(); playing ? pause() : play(); }
  if (e.code === 'ArrowLeft') seek(now() - 5);
  if (e.code === 'ArrowRight') seek(now() + 5);
});

// ---------------------------------------------------------------- opening a song

let peaks: Float32Array = new Float32Array(0); // max |vocal| per 10 ms
let range = { lo: 48, hi: 72 };

async function openSong(meta: SongMeta, stems?: Record<Stem, Int16Array[]>) {
  pause();
  current = meta;
  offset = 0;
  document.querySelectorAll('#songs li').forEach((li, i) => li.classList.toggle('sel', songs[i]?.id === meta.id));
  $('placeholder').hidden = true;
  $('song').hidden = false;
  $('title').textContent = meta.title;
  $<HTMLButtonElement>('play').disabled = true;
  buffers = null;
  const v = stems?.vocals ?? (await loadStem(meta.id, 'vocals'));
  const i = stems?.instrumental ?? (await loadStem(meta.id, 'instrumental'));
  if (current !== meta) return; // another song was picked meanwhile
  if (!v || !i) { alert('This song’s audio is missing. Delete it and add it again.'); return; }
  buffers = { vocals: toBuffer(v), instrumental: toBuffer(i) };
  peaks = computePeaks(v[0], v[1]);
  range = pitchRange(meta.notes);
  $<HTMLButtonElement>('play').disabled = false;
  applyMode();
  draw();
}

function closeSong() {
  pause();
  current = null;
  buffers = null;
  $('song').hidden = true;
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

function pitchRange(notes: Note[]) {
  if (!notes.length) return { lo: 48, hi: 72 };
  const ms = notes.map((n) => n.midi).sort((a, b) => a - b);
  const lo = Math.floor(ms[Math.floor(ms.length * 0.02)]) - 2;
  const hi = Math.ceil(ms[Math.floor(ms.length * 0.98)]) + 2;
  return hi - lo < 14 ? { lo: Math.floor((lo + hi) / 2) - 7, hi: Math.floor((lo + hi) / 2) + 7 } : { lo, hi };
}

// ---------------------------------------------------------------- drawing

const overview = $<HTMLCanvasElement>('overview');
const roll = $<HTMLCanvasElement>('roll');
const WINDOW = 10; // seconds shown in the roll
const LEAD = 0.25; // playhead position in the roll, as a fraction of its width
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

const rollStart = (t: number) => Math.max(0, t - WINDOW * LEAD);

function draw() {
  if (!current) return;
  const t = now();
  $('time').textContent = `${fmtTime(t)} / ${fmtTime(current.duration)}`;
  drawOverview(t);
  drawRoll(t);
}

function drawOverview(t: number) {
  const { g, w, h } = fit(overview);
  const dur = current!.duration;
  g.clearRect(0, 0, w, h);
  // Roll window.
  const x0 = (rollStart(t) / dur) * w;
  g.fillStyle = 'rgba(255,255,255,0.05)';
  g.fillRect(x0, 0, (WINDOW / dur) * w, h);
  // Vocal waveform.
  g.fillStyle = '#7cb7ff';
  const per = peaks.length / w;
  for (let x = 0; x < w; x++) {
    let m = 0;
    for (let k = Math.floor(x * per), e = Math.floor((x + 1) * per); k < e; k++) if (peaks[k] > m) m = peaks[k];
    const bh = Math.max(1, m * (h - 8));
    g.fillRect(x, (h - bh) / 2, 1, bh);
  }
  // Playhead.
  g.fillStyle = '#fff';
  g.fillRect((t / dur) * w - 1, 0, 2, h);
}

function drawRoll(t: number) {
  const { g, w, h } = fit(roll);
  const { lo, hi } = range;
  const rows = hi - lo + 1;
  const rowH = h / rows;
  const t0 = rollStart(t);
  const pxs = (w - GUTTER) / WINDOW;
  const X = (s: number) => GUTTER + (s - t0) * pxs;
  const Y = (m: number) => h - (m - lo + 0.5) * rowH; // centre of the row for MIDI m
  g.clearRect(0, 0, w, h);

  // Rows: black keys darker, C rows labelled.
  for (let m = lo; m <= hi; m++) {
    const black = [1, 3, 6, 8, 10].includes(((m % 12) + 12) % 12);
    g.fillStyle = black ? '#121418' : '#181b20';
    g.fillRect(GUTTER, Y(m) - rowH / 2, w - GUTTER, rowH);
    if (m % 12 === 0 || rowH >= 14) {
      g.fillStyle = m % 12 === 0 ? '#c9ced6' : '#69717c';
      g.font = `${Math.min(11, rowH * 0.8)}px system-ui`;
      g.textBaseline = 'middle';
      g.fillText(noteName(m), 6, Y(m));
    }
  }
  // Second lines.
  g.fillStyle = 'rgba(255,255,255,0.06)';
  for (let s = Math.ceil(t0); s < t0 + WINDOW; s++) g.fillRect(X(s), 0, 1, h);

  // Vocal loudness, faint, along the bottom.
  g.fillStyle = 'rgba(124,183,255,0.12)';
  const f0 = Math.floor(t0 / 0.01);
  for (let k = f0; k < Math.min(peaks.length, f0 + WINDOW * 100); k++) {
    const bh = peaks[k] * h * 0.5;
    g.fillRect(X(k * 0.01), h - bh, Math.max(1, pxs * 0.01), bh);
  }

  // Notes.
  for (const n of current!.notes) {
    if (n.t1 < t0 || n.t0 > t0 + WINDOW) continue;
    const m = Math.round(n.midi);
    const x = X(n.t0), wd = Math.max(2, (n.t1 - n.t0) * pxs);
    const active = t >= n.t0 && t <= n.t1;
    g.fillStyle = active ? '#9be7b5' : '#5fd38d';
    g.beginPath();
    g.roundRect(x, Y(m) - rowH * 0.42, wd, rowH * 0.84, 3);
    g.fill();
    if (wd > 26 && rowH >= 10) {
      g.fillStyle = '#0b1a10';
      g.font = `600 ${Math.min(11, rowH * 0.7)}px system-ui`;
      g.textBaseline = 'middle';
      g.fillText(noteName(m), x + 4, Y(m));
    }
  }

  // Pitch track.
  const { pitch, hop } = current!;
  g.strokeStyle = 'rgba(255,255,255,0.75)';
  g.lineWidth = 1.5;
  g.beginPath();
  let pen = false;
  for (let k = Math.floor(t0 / hop); k < Math.min(pitch.length, (t0 + WINDOW) / hop); k++) {
    const p = pitch[k];
    if (Number.isNaN(p) || p < lo - 1 || p > hi + 1) { pen = false; continue; }
    const x = X(k * hop), y = h - (p - lo + 0.5) * rowH;
    pen ? g.lineTo(x, y) : g.moveTo(x, y);
    pen = true;
  }
  g.stroke();

  // Gutter edge and playhead.
  g.fillStyle = '#2a2f37';
  g.fillRect(GUTTER - 1, 0, 1, h);
  g.fillStyle = '#fff';
  g.fillRect(X(t) - 1, 0, 2, h);
}

function loop() {
  draw();
  if (playing) requestAnimationFrame(loop);
}

overview.onclick = (e) => {
  if (!current) return;
  const r = overview.getBoundingClientRect();
  seek(((e.clientX - r.left) / r.width) * current.duration);
};
roll.onclick = (e) => {
  if (!current) return;
  const r = roll.getBoundingClientRect();
  const x = e.clientX - r.left;
  if (x < GUTTER) return;
  seek(rollStart(now()) + (x - GUTTER) / ((r.width - GUTTER) / WINDOW));
};
addEventListener('resize', () => draw());

refreshLibrary();
