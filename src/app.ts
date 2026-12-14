import { PitchDetector } from './melody/pitch.js';
// SongMatch app shell: library, adding songs (split + melody), playback, and
// the waveform / piano-roll views.

import { ANALYSIS_VERSION, type Note, type Sensitivity } from './melody/analyze.ts';
import { beatsBetween, TEMPO_VERSION, type Tempo } from './melody/tempo.ts';
import { gradeTake, type Grade } from './practice/grade.ts';
import { detectPhrases, MASTERED, notesIn, record, status, type Phrase } from './practice/phrases.ts';
import { Recorder } from './practice/recorder.ts';
import { StemPlayer } from './playback/player.ts';
import {
  clearModel, clearSongs, deleteSong, listSongs, loadStem, modelCached, saveSong, updateSong, usage,
  type SongMeta, type Stem,
} from './store.ts';

const RATE = 44100;
const DEFAULT_SENSITIVITY: Sensitivity = 'sensitive';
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
      { type: 'split', left, right, sampleRate: RATE, modelBase: MODEL_BASE, preferGpu: true, analyze: true, sensitivity: DEFAULT_SENSITIVITY },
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
      analysis: { version: ANALYSIS_VERSION, sensitivity: DEFAULT_SENSITIVITY },
      tempo: m.tempo ? { ...m.tempo, version: TEMPO_VERSION } : null,
    };
    meta.phrases = detectPhrases(meta.notes, meta.tempo ?? null);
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
const player = new StemPlayer(actx);
// player → mode/fader gain per stem → master. While practising the levels are set
// per segment on the player instead, and these sit at 1.
const gains: Record<Stem, GainNode> = { vocals: actx.createGain(), instrumental: actx.createGain() };
const master = actx.createGain();
player.out.vocals.connect(gains.vocals);
player.out.instrumental.connect(gains.instrumental);
gains.vocals.connect(master);
gains.instrumental.connect(master);
master.connect(actx.destination);

// Fader levels, 0–1.5 (1 = as split), remembered between visits.
type Levels = { vocals: number; instrumental: number; master: number };
const levels: Levels = { vocals: 1, instrumental: 1, master: 0.8, ...JSON.parse(localStorage.getItem('songmatch-levels') || '{}') };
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
const now = () => {
  if (practice.active) return practiceTime();
  return playing ? Math.max(offset, Math.min(offset + (actx.currentTime - startedAt - heardDelay()) * player.speed, current?.duration ?? 0)) : offset;
};

function applyMode() {
  const set = (g: GainNode, v: number) => g.gain.setTargetAtTime(v, actx.currentTime, 0.015); // no clicks
  set(gains.vocals, practice.active ? 1 : mode === 'instrumental' ? 0 : levels.vocals);
  set(gains.instrumental, practice.active ? 1 : mode === 'vocals' ? 0 : levels.instrumental);
  set(master, levels.master);
  localStorage.setItem('songmatch-levels', JSON.stringify(levels));
  document.querySelectorAll<HTMLButtonElement>('#mode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
}

const stopSources = () => player.stop();

function play() {
  if (!buffers || !current || !player.ready) return;
  if (practice.active) stopPractice();
  actx.resume();
  if (offset >= current.duration - 0.05) offset = 0;
  stopSources();
  const when = actx.currentTime + player.lead;
  player.play(when, offset, current.duration - offset, { vocals: 1, instrumental: 1 }, () => {
    if (playing) { offset = current!.duration; pause(); }
  });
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
for (const key of ['vocals', 'instrumental', 'master'] as (keyof Levels)[]) {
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
  if (!current || ['INPUT', 'SELECT'].includes((e.target as HTMLElement).tagName)) return;
  if (e.code === 'Space') { e.preventDefault(); if (practice.active) stopPractice(); else playing ? pause() : play(); }
  if (e.key === 't' || e.key === 'T') tap();
  if (e.key === 'h' || e.key === 'H') { hideBox.checked = !hideBox.checked; hideBox.onchange!(new Event('change')); }
  if (e.key === '[') stepPhrase(-1);
  if (e.key === ']') stepPhrase(1);
  if (e.key === ',' || e.key === '.') {
    const i = SPEEDS.indexOf(player.speed) + (e.key === ',' ? 1 : -1);
    setSpeed(SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, i))]);
  }
  if (e.code === 'ArrowLeft') seek(now() - 5);
  if (e.code === 'ArrowRight') seek(now() + 5);
});

// ---------------------------------------------------------------- opening a song

let peaks: Float32Array = new Float32Array(0); // max |vocal| per 10 ms
let view = { lo: 55, hi: 67 }; // pitch rows shown (fractional while easing)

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
  player.setBuffers(buffers);
  peaks = computePeaks(v[0], v[1]);
  $<HTMLSelectElement>('sensitivity').value = meta.analysis?.sensitivity ?? DEFAULT_SENSITIVITY;
  view = fitView(rollStart(0), true) ?? view;
  preparePlayer();
  if (meta.tempo === undefined) requestTempo(meta, i);
  if (!meta.phrases) { meta.phrases = detectPhrases(meta.notes, meta.tempo ?? null); updateSong(meta); }
  selected = meta.phrases[0]?.id ?? null;
  lastTake = null;
  $('presult').innerHTML = '';
  showTempo();
  showPhrase();
  applyMode();
  draw();
  if ((meta.analysis?.version ?? 1) < ANALYSIS_VERSION) reanalyse(meta, meta.analysis?.sensitivity ?? DEFAULT_SENSITIVITY, v);
}

// ---------------------------------------------------------------- re-analysing the melody

// A second worker, so re-analysing never waits on (or interrupts) a split.
const analyser = new Worker('split-worker.js', { type: 'module' });
const analysing = new Map<string, Sensitivity>();

async function reanalyse(meta: SongMeta, sensitivity: Sensitivity, vocals?: Int16Array[]) {
  const v = vocals ?? (await loadStem(meta.id, 'vocals'));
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
  if (error || !sensitivity) { if (error) alert(`Could not analyse the melody: ${error}`); return; }
  const update = { hop: melody.hop, pitch: melody.pitch, notes: melody.notes, analysis: { version: ANALYSIS_VERSION, sensitivity } };
  const open = current && current.id === id ? current : null;
  const meta = open ?? songs.find((s) => s.id === id);
  if (!meta) return;
  Object.assign(meta, update);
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
  if (current) reanalyse(current, (e.target as HTMLSelectElement).value as Sensitivity);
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
  $('tempo').textContent = t ? `♩ ${t.bpm.toFixed(1)}${t.tapped ? ' ✓' : ''}` : current?.tempo === null ? '♩ none found' : '♩ …';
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
const hideBox = $<HTMLInputElement>('hideMelody');
hideBox.checked = hideMelody;
hideBox.onchange = () => { hideMelody = hideBox.checked; localStorage.setItem('songmatch-hide', hideMelody ? '1' : '0'); draw(); };
const lane = $<HTMLCanvasElement>('lane');
const phrases = () => current?.phrases ?? [];
const selectedPhrase = () => phrases().find((p) => p.id === selected) ?? null;
const STATUS_COLOR = { new: '#3a404a', practice: '#d9534f', mastered: '#5fd38d' };

function drawLane() {
  const { g, w, h } = fit(lane);
  const dur = current!.duration;
  g.clearRect(0, 0, w, h);
  for (const p of phrases()) {
    const x = (p.t0 / dur) * w, wd = Math.max(3, ((p.t1 - p.t0) / dur) * w - 2);
    g.fillStyle = STATUS_COLOR[status(p)];
    g.beginPath();
    g.roundRect(x, 4, wd, h - 8, 4);
    g.fill();
    if (p.id === selected) { g.strokeStyle = '#fff'; g.lineWidth = 2; g.stroke(); }
  }
}

lane.onclick = (e) => {
  if (!current) return;
  const r = lane.getBoundingClientRect();
  const t = ((e.clientX - r.left) / r.width) * current.duration;
  const hit = phrases().find((p) => t >= p.t0 && t <= p.t1)
    ?? phrases().reduce<Phrase | null>((best, p) => (!best || Math.abs((p.t0 + p.t1) / 2 - t) < Math.abs((best.t0 + best.t1) / 2 - t) ? p : best), null);
  if (hit) selectPhrase(hit.id);
};

function selectPhrase(id: string) {
  selected = id;
  const p = selectedPhrase()!;
  if (!practice.active) { pause(); offset = Math.max(0, p.t0 - 0.5); }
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

function showPhrase() {
  const ps = phrases();
  const p = selectedPhrase();
  $<HTMLButtonElement>('practiceBtn').disabled = !p;
  if (!p) { $('phraseName').textContent = ps.length ? 'No phrase selected' : 'No phrases found'; $('phraseInfo').textContent = ''; return; }
  const n = notesIn(current!.notes, p).length;
  const st = status(p);
  const fmt = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
  $('phraseName').textContent = `Phrase ${ps.indexOf(p) + 1} of ${ps.length}`;
  $('phraseInfo').textContent = `${fmt(p.t0)}–${fmt(p.t1)} · ${n} notes · ` +
    (st === 'mastered' ? 'mastered' : st === 'new' ? 'not tried yet' : `${p.streak}/${MASTERED} in a row`);
}

async function savePhrase(p: Phrase) {
  if (!current) return;
  current.phrases = phrases().map((q) => (q.id === p.id ? p : q));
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
  if (phrases().some((p) => p.attempts.length) && !confirm('Find the phrases again? Their scores and streaks are reset.')) return;
  current.phrases = detectPhrases(current.notes, current.tempo ?? null);
  selected = current.phrases[0]?.id ?? null;
  await updateSong(current);
  showPhrase();
  draw();
};

// Practice settings, remembered.
const SETTINGS = ['preroll', 'countin', 'guide', 'autoNext'] as const;
const saved = JSON.parse(localStorage.getItem('songmatch-practice') || '{"preroll":"4","countin":"1","guide":"0","autoNext":false}');
for (const k of SETTINGS) {
  const el = $<HTMLInputElement>(k);
  if (el.type === 'checkbox') el.checked = !!saved[k]; else el.value = saved[k] ?? el.value;
  el.onchange = () => {
    const out: Record<string, unknown> = {};
    for (const j of SETTINGS) { const e2 = $<HTMLInputElement>(j); out[j] = e2.type === 'checkbox' ? e2.checked : e2.value; }
    localStorage.setItem('songmatch-practice', JSON.stringify(out));
  };
}

// ---------------------------------------------------------------- practice loop
//
// One rep: [pre-roll + phrase, with the vocal] → count-in clicks →
// [pre-roll + phrase, instrumental only] while the mic records → grade.
// Then again, until you stop.

const recorder = new Recorder(actx);
type Seg = { ctx0: number; ctx1: number; song0: number; rate: number };
const practice = { active: false, segs: [] as Seg[], timers: [] as number[], rep: 0, hold: 0 };
let lastTake: { phraseId: string; start: number; hop: number; pitch: Float32Array; grade: Grade } | null = null;
// Live pitch while you sing: song-time points, drawn green on pitch, red off.
type LivePt = { t: number; midi: number };
const live = { on: false, ctxStart: 0, songStart: 0, rate: 1, phraseId: '', pts: [] as LivePt[], lastAt: 0 };
const LIVE_SIZE = 2048;
const liveDet = new PitchDetector(actx.sampleRate, LIVE_SIZE, { minFreq: 65, maxFreq: 1100, threshold: 0.15 });

/** Distance in semitones from the melody note sung at song time t, ignoring
 *  octave (so a low voice singing a high melody still matches); null = no note. */
function offTarget(t: number, midi: number): number | null {
  if (!current) return null;
  for (const n of current.notes) {
    if (t < n.t0 - 0.08 || t > n.t1 + 0.08) continue;
    const d = (((midi - n.midi) % 12) + 12) % 12;
    return Math.min(d, 12 - d);
  }
  return null;
}
function matchColour(t: number, midi: number) {
  const d = offTarget(t, midi);
  if (d === null) return 'rgba(200,205,215,0.55)';
  return d <= 0.5 ? '#6dff9e' : d <= 1 ? '#ffd166' : '#ff5c5c';
}

function liveTick() {
  if (!live.on || !recorder.recording) return;
  const now = performance.now();
  if (now - live.lastAt < 25) return;
  live.lastAt = now;
  const got = recorder.latest(LIVE_SIZE);
  if (!got) return;
  const r = liveDet.detect(got.data);
  if (!r.freq || r.clarity < 0.75 || r.rms < 0.01) return;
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

/** Plays song time [from, from + dur) at ctx time `when`; returns when it ends. */
function playSeg(when: number, from: number, dur: number, vocal: number, inst: number) {
  const end = player.play(when, from, dur, { vocals: vocal, instrumental: inst });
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

const pstatus = (text: string, sing = false) => { $('pstatus').textContent = text; $('pstatus').className = sing ? 'sing' : ''; };
const later = (ctxTime: number, fn: () => void) => {
  practice.timers.push(window.setTimeout(fn, Math.max(0, (ctxTime - actx.currentTime) * 1000)));
};

async function startPractice() {
  if (!current || !buffers || !selectedPhrase()) return;
  pause();
  try {
    await actx.resume();
    await recorder.start();
  } catch (e: any) {
    pstatus(`Can't use the microphone: ${e?.message || e}. Allow it in the browser's site settings.`);
    return;
  }
  if (!(await preparePlayer())) return;
  practice.active = true;
  applyMode();
  $('practiceBtn').textContent = 'Stop';
  rep();
  loop();
}

function stopPractice() {
  if (!practice.active) return;
  practice.active = false;
  applyMode();
  practice.timers.forEach(clearTimeout);
  practice.timers = [];
  practice.segs = [];
  recorder.recording = false;
  live.on = false;
  stopSources();
  offset = practice.hold;
  $('practiceBtn').textContent = 'Practice';
  $('meterWrap').hidden = true;
  if (!/Score|Can't/.test($('pstatus').textContent || '')) pstatus('Stopped.');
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
  const from = Math.max(0, p.t0 - pre);
  const listenDur = p.t1 - from;
  const turnDur = p.t1 + 0.4 - from;

  // Song times above; ctx times below, which run 1/speed as long when slowed down.
  const rate = player.speed;
  const T0 = actx.currentTime + Math.max(0.15, player.lead);
  practice.hold = from;
  const listenEnd = playSeg(T0, from, listenDur, levels.vocals, levels.instrumental);
  pstatus(rate === 1 ? 'Listen…' : `Listen… (${Math.round(rate * 100)}% speed)`);

  const beatCtx = P / rate;
  const clickStart = listenEnd + 0.3;
  for (let k = 0; k < count; k++) click(clickStart + k * beatCtx, k === 0);
  later(clickStart - 0.1, () => pstatus(`Your turn in ${count}…`));
  const turn = clickStart + count * beatCtx;
  later(turn - 0.25, () => {
    recorder.begin();
    Object.assign(live, { on: true, ctxStart: turn + heardDelay() + recorder.inputLatency, songStart: from, rate, phraseId: p.id, pts: [] });
  });
  const turnEnd = playSeg(turn, from, turnDur, guide * levels.vocals, levels.instrumental);
  later(turn + Math.max(0, (p.t0 - from) / rate - 0.2), () => { pstatus('Sing!', true); $('meterWrap').hidden = false; });

  const lat = heardDelay() + recorder.inputLatency; // you hear late, and the mic hears you late
  later(turnEnd + lat + 0.05, () => {
    $('meterWrap').hidden = true;
    live.on = false;
    // Song time `from` was heard at ctx time `turn + heardDelay`; you sang it back
    // and the mic got it `inputLatency` later.
    const windowStart = turn + lat;
    const audio = recorder.end(windowStart, turnEnd + lat);
    pstatus('Scoring…');
    const id = `${p.id}:${++practice.rep}`;
    takes.set(id, { phraseId: p.id, start: from, rate });
    analyser.postMessage({ type: 'take', id, audio, sampleRate: actx.sampleRate }, [audio.buffer]);
  });
}

const takes = new Map<string, { phraseId: string; start: number; rate: number }>();

async function onTake(m: { id: string; notes: Note[]; pitch: Float32Array; hop: number }) {
  const info = takes.get(m.id);
  takes.delete(m.id);
  if (!info || !current || !practice.active) return;
  const p = phrases().find((q) => q.id === info.phraseId);
  if (!p) return;
  // Take time → song time (sung slower when slowed down); keep what you sang around the phrase.
  const sung = m.notes
    .map((n) => ({ ...n, t0: info.start + n.t0 * info.rate, t1: info.start + n.t1 * info.rate }))
    .filter((n) => n.t1 > p.t0 - 0.4 && n.t0 < p.t1 + 0.4);
  const grade = gradeTake(notesIn(current.notes, p), sung);
  lastTake = { phraseId: p.id, start: info.start, hop: m.hop * info.rate, pitch: m.pitch, grade };
  const updated = record(p, grade.score);
  await savePhrase(updated);
  showResult(grade, updated);

  if (!practice.active) return;
  if (status(updated) === 'mastered' && $<HTMLInputElement>('autoNext').checked) {
    const ps = phrases();
    const next = ps.slice(ps.indexOf(updated) + 1).find((q) => status(q) !== 'mastered');
    if (next) { selected = next.id; showPhrase(); }
  }
  practice.timers.push(window.setTimeout(rep, 1600));
}

function showResult(g: Grade, p: Phrase) {
  const pct = Math.round(g.score * 100);
  const pass = p.attempts[p.attempts.length - 1].pass;
  const st = status(p);
  pstatus(`Score ${pct}% · ${g.hits} of ${g.total} notes · ` +
    (st === 'mastered' ? 'Mastered!' : pass ? `${p.streak}/${MASTERED} in a row` : 'again'));
  const chips = g.notes.map((n) => {
    const name = noteName(Math.round(n.target.midi));
    const detail = n.cents == null ? 'missed' : `${n.cents > 0 ? '+' : ''}${Math.round(n.cents)}¢`;
    return `<span class="chip ${n.hit ? 'hit' : 'miss'}" title="${detail}">${name} ${n.hit ? '✓' : detail}</span>`;
  }).join('');
  const oct = g.octave ? `<span class="note">Sung ${Math.abs(g.octave / 12)} octave${Math.abs(g.octave) > 12 ? 's' : ''} ${g.octave > 0 ? 'lower' : 'higher'}, which counts.</span>` : '';
  const extra = g.extra ? `<span class="note">${g.extra} extra note${g.extra > 1 ? 's' : ''} sung (not counted against you).</span>` : '';
  $('presult').innerHTML = `<span class="score ${pass ? 'pass' : 'fail'}">${pct}%</span>${chips}${oct}${extra}`;
}

function closeSong() {
  stopPractice();
  pause();
  current = null;
  buffers = null;
  player.setBuffers(null);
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

/** Pitch rows that fit the notes in the visible window, at least an octave tall. */
function fitView(t0: number, snap = false) {
  const notes = current!.notes.filter((n: Note) => n.t1 >= t0 && n.t0 <= t0 + windowSec);
  if (!notes.length) return null;
  let lo = Math.min(...notes.map((n) => Math.round(n.midi))) - 2;
  let hi = Math.max(...notes.map((n) => Math.round(n.midi))) + 2;
  if (hi - lo < MIN_SPAN) {
    const mid = (lo + hi) / 2;
    lo = Math.round(mid - MIN_SPAN / 2);
    hi = lo + MIN_SPAN;
  }
  if (snap) return { lo, hi };
  // Ease toward the target so the roll doesn't jump while playing.
  const k = playing || practice.active ? 0.12 : 1;
  return { lo: view.lo + (lo - view.lo) * k, hi: view.hi + (hi - view.hi) * k };
}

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
  // Playhead.
  g.fillStyle = '#fff';
  g.fillRect((t / dur) * w - 1, 0, 2, h);
}

function drawRoll(t: number) {
  const { g, w, h } = fit(roll);
  const t0 = rollStart(t);
  view = fitView(t0) ?? view;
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
    g.fillStyle = 'rgba(255,209,102,0.7)';
    g.fillRect(X(ph.t0) - 1, 0, 2, h);
    g.fillRect(X(ph.t1) - 1, 0, 2, h);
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

  // Notes (names drawn last, over the pitch line). Hidden: sing it from memory.
  const labels: [string, number, number][] = [];
  for (const n of hideMelody ? [] : current!.notes) {
    if (n.t1 < t0 || n.t0 > t0 + windowSec) continue;
    const m = Math.round(n.midi);
    const x = X(n.t0), wd = Math.max(2, (n.t1 - n.t0) * pxs);
    const active = t >= n.t0 && t <= n.t1;
    g.beginPath();
    g.roundRect(x, Y(m) - rowH * 0.42, wd, rowH * 0.84, 3);
    if (n.glide) {
      // A slide that never settled: hollow, at the pitch it lingered on.
      g.fillStyle = active ? 'rgba(155,231,181,0.35)' : 'rgba(95,211,141,0.18)';
      g.fill();
      g.setLineDash([4, 3]);
      g.lineWidth = 1.5;
      g.strokeStyle = '#5fd38d';
      g.stroke();
      g.setLineDash([]);
    } else {
      g.fillStyle = active ? '#9be7b5' : '#5fd38d';
      g.fill();
    }
    if (wd > 26 && rowH >= 10) labels.push([(n.glide ? '~' : '') + noteName(m), x + 4, Y(m)]);
  }

  // Pitch track.
  const { pitch, hop } = current!;
  g.strokeStyle = 'rgba(255,255,255,0.75)';
  g.lineWidth = 1.5;
  g.beginPath();
  let pen = false;
  for (let k = Math.floor(t0 / hop); k < (hideMelody ? 0 : Math.min(pitch.length, (t0 + windowSec) / hop)); k++) {
    const p = pitch[k];
    if (Number.isNaN(p) || p < lo - 1 || p > hi + 1) { pen = false; continue; }
    const x = X(k * hop), y = h - (p - lo + 0.5) * rowH;
    pen ? g.lineTo(x, y) : g.moveTo(x, y);
    pen = true;
  }
  g.stroke();

  // Your pitch, coloured by how close it is to the melody: live while you sing,
  // then your last take. Works with the melody hidden too.
  // Sung an octave away from the view? Shift it in so you still see the shape.
  const fold = (m: number) => { while (m < lo - 1) m += 12; while (m > hi + 1) m -= 12; return m; };
  const drawSung = (pts: Iterable<LivePt>, gapSec: number) => {
    let prev: LivePt | null = null;
    for (const q of pts) {
      if (q.t < t0 || q.t > t0 + windowSec) { prev = null; continue; }
      const m = fold(q.midi);
      const x = X(q.t), y = h - (m - lo + 0.5) * rowH;
      g.fillStyle = matchColour(q.t, q.midi);
      if (prev && q.t - prev.t <= gapSec) {
        const pm = fold(prev.midi);
        g.strokeStyle = g.fillStyle;
        g.lineWidth = 3;
        g.beginPath();
        g.moveTo(X(prev.t), h - (pm - lo + 0.5) * rowH);
        g.lineTo(x, y);
        g.stroke();
      } else {
        g.beginPath();
        g.arc(x, y, 2, 0, Math.PI * 2);
        g.fill();
      }
      prev = q;
    }
  };
  if (live.on && ph && live.phraseId === ph.id) drawSung(live.pts, 0.08);
  else if (lastTake && ph && lastTake.phraseId === ph.id) {
    const lt = lastTake;
    const pts: LivePt[] = [];
    for (let k = 0; k < lt.pitch.length; k++) if (!Number.isNaN(lt.pitch[k])) pts.push({ t: lt.start + k * lt.hop, midi: lt.pitch[k] + lt.grade.octave });
    drawSung(pts, lt.hop * 1.5);
  }
  if (!live.on && lastTake && ph && lastTake.phraseId === ph.id) {
    for (const gn of lastTake.grade.notes) {
      if (gn.hit || hideMelody) continue;
      const n = gn.target;
      g.strokeStyle = '#ff6b6b';
      g.lineWidth = 2;
      g.beginPath();
      g.roundRect(X(n.t0) - 2, Y(Math.round(n.midi)) - rowH * 0.5, Math.max(4, (n.t1 - n.t0) * pxs) + 4, rowH, 4);
      g.stroke();
    }
  }

  g.font = `600 ${Math.min(13, rowH * 0.6)}px system-ui`;
  g.textBaseline = 'middle';
  for (const [text, x, y] of labels) {
    g.lineWidth = 3;
    g.strokeStyle = 'rgba(95,211,141,0.9)';
    g.strokeText(text, x, y);
    g.fillStyle = '#0b1a10';
    g.fillText(text, x, y);
  }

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
  if (playing || practice.active) requestAnimationFrame(loop);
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
  seek(rollStart(now()) + (x - GUTTER) / ((r.width - GUTTER) / windowSec));
};
function zoom(dir: number) {
  const i = ZOOMS.indexOf(windowSec);
  windowSec = ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, i + dir))];
  $('zoomLabel').textContent = `${windowSec} s`;
  draw();
}
$('zoomIn').onclick = () => zoom(-1);
$('zoomOut').onclick = () => zoom(1);
// Trackpad pinch arrives as ctrl+wheel; ⌘/ctrl+scroll works with a mouse.
let wheelAcc = 0;
roll.addEventListener('wheel', (e) => {
  if (!(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  wheelAcc += e.deltaY;
  if (Math.abs(wheelAcc) > 40) { zoom(Math.sign(wheelAcc)); wheelAcc = 0; }
}, { passive: false });
document.addEventListener('keydown', (e) => {
  if (!current || (e.target as HTMLElement).tagName === 'INPUT') return;
  if (e.key === '=' || e.key === '+') zoom(-1);
  if (e.key === '-') zoom(1);
});
addEventListener('resize', () => draw());

refreshLibrary();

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
