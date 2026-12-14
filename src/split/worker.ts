/// <reference lib="webworker" />
// Runs the vocal/instrumental split off the main thread, then (optionally)
// finds the melody in the vocal.
// Messages in:  { type: 'split', left, right, sampleRate, modelBase, preferGpu, analyze, sensitivity }
//               { type: 'analyze', id, vocals: Int16Array[], sampleRate, sensitivity } → { type: 'analyzed', id, melody }
//               { type: 'tempo', id, channels: Int16Array[], sampleRate } → { type: 'tempo', id, tempo }
//               { type: 'take', id, audio: Float32Array, sampleRate } → { type: 'take', id, notes, pitch, hop }
// Messages out: { type: 'status' | 'progress' | 'done' | 'error', ... }
//   done: { vocals: Int16Array[2], instrumental: Int16Array[2], melody?, timings, backend }

import * as ort from 'onnxruntime-web';
import { separateTracks } from './apply.ts';
import { ONNXHTDemucs } from './onnx-htdemucs.ts';
import { analyzeVocal } from '../melody/analyze.ts';
import { MODEL_CACHE } from '../store.ts';
import { estimateTempo } from '../melody/tempo.ts';

let model: ONNXHTDemucs | undefined;
const CACHE = MODEL_CACHE;

const post = (msg: any, transfer: Transferable[] = []) => (self as any).postMessage(msg, transfer);

/**
 * The model is stored as parts (GitHub refuses files over 100 MB), listed in
 * manifest.json. Fetch them, join them, check the SHA-256, cache the result.
 */
async function fetchModel(base: string): Promise<{ weights: ArrayBuffer; cached: boolean }> {
  const manifest = await (await fetch(`${base}manifest.json`, { cache: 'no-cache' })).json();
  const key = `${base}${manifest.name}-${manifest.sha256}.onnx`;
  const cache = await caches.open(CACHE);
  const hit = await cache.match(key);
  if (hit) return { weights: await hit.arrayBuffer(), cached: true };

  const buf = new Uint8Array(manifest.size);
  let got = 0;
  for (const part of manifest.parts as string[]) {
    const res = await fetch(base + part);
    if (!res.ok) throw new Error(`model part ${part}: ${res.status} ${res.statusText}`);
    const reader = res.body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (got + value.length > buf.length) throw new Error('model parts are larger than the manifest says');
      buf.set(value, got);
      got += value.length;
      post({ type: 'status', text: `Downloading model… ${(got / 1e6).toFixed(0)} / ${(manifest.size / 1e6).toFixed(0)} MB` });
    }
  }
  if (got !== manifest.size) throw new Error(`model download incomplete (${got} of ${manifest.size} bytes)`);
  post({ type: 'status', text: 'Checking model…' });
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  const hex = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
  if (hex !== manifest.sha256) throw new Error('model checksum mismatch: the parts are corrupt or out of date');
  await cache.put(key, new Response(buf));
  return { weights: buf.buffer, cached: false };
}

self.addEventListener('message', async (e: MessageEvent) => {
  if (e.data.type === 'analyze') {
    const { id, vocals, sampleRate, sensitivity } = e.data;
    try {
      const chs = (vocals as Int16Array[]).map((c) => Float32Array.from(c, (v) => v / 0x8000));
      post({ type: 'analyzed', id, melody: analyzeVocal(chs, sampleRate, undefined, sensitivity) });
    } catch (err: any) {
      post({ type: 'analyzed', id, error: String(err?.message || err) });
    }
    return;
  }
  if (e.data.type === 'tempo') {
    const { id, channels, sampleRate } = e.data;
    const chs = (channels as Int16Array[]).map((c) => Float32Array.from(c, (v) => v / 0x8000));
    post({ type: 'tempo', id, tempo: estimateTempo(chs, sampleRate) });
    return;
  }
  if (e.data.type === 'take') {
    const { id, audio, sampleRate } = e.data;
    const m = analyzeVocal([audio], sampleRate, undefined, 'sensitive');
    post({ type: 'take', id, notes: m.notes, pitch: m.pitch, hop: m.hop });
    return;
  }
  if (e.data.type !== 'split') return;
  const { left, right, sampleRate, modelBase, preferGpu, analyze, sensitivity } = e.data;
  try {
    const timings: Record<string, number> = {};
    if (!model) {
      ort.env.wasm.numThreads = Math.max(1, Math.min(8, navigator.hardwareConcurrency || 4));
      let t = performance.now();
      post({ type: 'status', text: 'Loading model…' });
      const { weights, cached } = await fetchModel(new URL(modelBase, self.location.href).href);
      timings.download = performance.now() - t;
      t = performance.now();
      post({ type: 'status', text: `Starting the model (${cached ? 'from cache' : 'downloaded'})…` });
      model = await ONNXHTDemucs.init(weights, { preferGpu });
      timings.init = performance.now() - t;
    }
    post({
      type: 'status',
      text: `Splitting on ${model.backend.toUpperCase()}…`,
      backend: model.backend,
      threads: ort.env.wasm.numThreads,
      isolated: self.crossOriginIsolated,
    });

    const t = performance.now();
    const tracks = await separateTracks(
      model,
      { channelData: [left, right], sampleRate },
      (step, total) => post({ type: 'progress', phase: 'split', step, total, elapsed: performance.now() - t }),
    );
    timings.split = performance.now() - t;

    // Instrumental = everything that isn't the vocal.
    const n = left.length;
    const inst = [new Float32Array(n), new Float32Array(n)];
    for (const name of ['drums', 'bass', 'other']) {
      for (let c = 0; c < 2; c++) {
        const src = tracks[name].channelData[c];
        const dst = inst[c];
        for (let i = 0; i < n; i++) dst[i] += src[i];
      }
    }
    let melody;
    if (analyze) {
      const t = performance.now();
      post({ type: 'status', text: 'Finding the melody…' });
      melody = analyzeVocal(
        tracks.vocals.channelData,
        sampleRate,
        (p) => post({ type: 'progress', phase: 'melody', step: p, total: 1 }),
        sensitivity,
      );
      timings.melody = performance.now() - t;
    }
    const tempo = analyze ? estimateTempo(inst, sampleRate) : null;
    const voc = tracks.vocals.channelData.map(toInt16);
    const ins = inst.map(toInt16);
    post(
      { type: 'done', vocals: voc, instrumental: ins, melody, tempo, timings, backend: model.backend },
      [...voc, ...ins].map((a) => a.buffer),
    );
  } catch (err: any) {
    post({ type: 'error', text: String(err?.message || err) });
  }
});

function toInt16(x: Float32Array): Int16Array {
  const out = new Int16Array(x.length);
  for (let i = 0; i < x.length; i++) {
    const v = Math.max(-1, Math.min(1, x[i]));
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  return out;
}
