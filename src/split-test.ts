// Split test page: decode a song, split it in a worker, report how long it took.

import { samplesToWav } from './split/wav-utils.ts';

const MODEL_BASE = './models/'; // manifest.json + parts, copied from model/ at build
const RATE = 44100; // the model's sample rate

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const fileIn = $<HTMLInputElement>('file');
const go = $<HTMLButtonElement>('go');
const status = $('status');
const bar = $<HTMLProgressElement>('bar');

const worker = new Worker('split-worker.js', { type: 'module' });

const setStatus = (text: string, error = false) => {
  status.textContent = text;
  status.className = error ? 'error' : '';
};

const fmtSec = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

const env = {
  webgpu: 'checking',
  isolated: crossOriginIsolated,
  cores: navigator.hardwareConcurrency,
  ua: navigator.userAgent,
};
if (!env.isolated) {
  setStatus('Warning: page is not cross-origin isolated, so the CPU path runs single-threaded (much slower).', true);
}

(async () => {
  const gpu = (navigator as any).gpu;
  const adapter = gpu && (await gpu.requestAdapter().catch(() => null));
  env.webgpu = adapter ? 'yes' : gpu ? 'API present, no GPU adapter' : 'no';
  if (!adapter) $('nogpu').hidden = false;
})();

fileIn.onchange = () => { go.disabled = !fileIn.files?.length; };

let run: Record<string, any> = {};

go.onclick = async () => {
  const file = fileIn.files?.[0];
  if (!file) return;
  go.disabled = true;
  $('report').hidden = true;
  bar.hidden = false;
  bar.value = 0;
  run = { file: file.name };

  try {
    setStatus('Decoding…');
    let t = performance.now();
    // Decoding at 44.1 kHz resamples for us if the file is 48 kHz.
    const ctx = new OfflineAudioContext(2, 1, RATE);
    const buf = await ctx.decodeAudioData(await file.arrayBuffer());
    let left = buf.getChannelData(0);
    let right = buf.numberOfChannels > 1 ? buf.getChannelData(1) : left;
    if ($<HTMLInputElement>('short').checked && buf.duration > 30) {
      left = left.slice(0, 30 * RATE);
      right = right.slice(0, 30 * RATE);
    } else {
      left = left.slice();
      right = right.slice();
    }
    run.decode = performance.now() - t;
    run.fullDuration = buf.duration;
    run.duration = left.length / RATE;

    worker.postMessage(
      { type: 'split', left, right, sampleRate: RATE, modelBase: MODEL_BASE, preferGpu: $<HTMLInputElement>('gpu').checked },
      [left.buffer, right.buffer],
    );
  } catch (e: any) {
    setStatus(`Could not decode that file: ${e?.message || e}`, true);
    go.disabled = false;
    bar.hidden = true;
  }
};

worker.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'status') {
    setStatus(m.text);
    if (m.backend) Object.assign(run, { backend: m.backend, threads: m.threads });
  } else if (m.type === 'progress' && m.phase === 'split') {
    bar.value = m.total ? m.step / m.total : 0;
    if (m.step > 0) {
      const eta = (m.elapsed / m.step) * (m.total - m.step);
      setStatus(`Splitting on ${String(run.backend).toUpperCase()}… chunk ${m.step}/${m.total}, about ${fmtSec(eta)} left`);
    }
  } else if (m.type === 'done') {
    Object.assign(run, m.timings);
    const f32 = (chs: Int16Array[]) => chs.map((c) => Float32Array.from(c, (v) => v / 0x8000));
    showResult(f32(m.vocals), f32(m.instrumental));
  } else if (m.type === 'error') {
    setStatus(`Split failed: ${m.text}`, true);
    go.disabled = false;
    bar.hidden = true;
  }
};

function wavUrl(ch: Float32Array[]) {
  return URL.createObjectURL(new Blob([samplesToWav(ch, RATE)], { type: 'audio/wav' }));
}

function rows(): [string, string][] {
  const speed = run.split / 1000 / run.duration;
  return [
    ['Split time', fmtSec(run.split)],
    ['Speed', `${speed.toFixed(2)}× song length (${speed <= 1 ? 'faster than' : 'slower than'} real time)`],
    ['Full song estimate', fmtSec(speed * run.fullDuration * 1000)],
    ['Audio split', `${run.duration.toFixed(1)} s of ${run.fullDuration.toFixed(1)} s`],
    ['Backend', `${String(run.backend).toUpperCase()}${run.backend === 'wasm' ? ` · ${run.threads} threads` : ''}`],
    ['Model download / start', run.download != null ? `${fmtSec(run.download)} / ${fmtSec(run.init)}` : 'already loaded'],
    ['Decode', fmtSec(run.decode)],
    ['WebGPU', env.webgpu],
    ['Cross-origin isolated', env.isolated ? 'yes' : 'no'],
    ['CPU cores', String(env.cores)],
    ['Browser', env.ua],
  ];
}

function showResult(vocals: Float32Array[], inst: Float32Array[]) {
  bar.hidden = true;
  go.disabled = false;
  setStatus('Done.');
  const r = rows();
  $('stats').innerHTML = r
    .map(([k, v], i) => `<tr><td>${k}</td><td${i < 3 ? ' class="big"' : ''}>${v.replace(/</g, '&lt;')}</td></tr>`)
    .join('');
  const v = wavUrl(vocals);
  const i = wavUrl(inst);
  $<HTMLAudioElement>('vocals').src = v;
  $<HTMLAnchorElement>('dlv').href = v;
  $<HTMLAudioElement>('inst').src = i;
  $<HTMLAnchorElement>('dli').href = i;
  $('report').hidden = false;
  (window as any).__splitReport = Object.fromEntries(r);
}

$('copy').onclick = async () => {
  await navigator.clipboard.writeText(rows().map(([k, v]) => `${k}: ${v}`).join('\n'));
  $('copy').textContent = 'Copied';
  setTimeout(() => ($('copy').textContent = 'Copy report'), 1500);
};
