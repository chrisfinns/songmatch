/// <reference lib="webworker" />
// Runs the vocal/instrumental split off the main thread.
// Messages in:  { type: 'split', left, right, sampleRate, modelUrls }
// Messages out: { type: 'status' | 'progress' | 'done' | 'error', ... }

import * as ort from 'onnxruntime-web';
import { separateTracks } from './apply.ts';
import { ONNXHTDemucs } from './onnx-htdemucs.ts';

let model: ONNXHTDemucs | undefined;
const CACHE = 'songmatch-model-v1';

const post = (msg: any, transfer: Transferable[] = []) => (self as any).postMessage(msg, transfer);

async function fetchModel(urls: string[]): Promise<{ weights: ArrayBuffer; from: string; cached: boolean }> {
  const cache = await caches.open(CACHE);
  for (const url of urls) {
    const hit = await cache.match(url);
    if (hit) return { weights: await hit.arrayBuffer(), from: url, cached: true };
  }
  let lastErr: unknown;
  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      const total = Number(res.headers.get('content-length')) || 0;
      const reader = res.body!.getReader();
      const parts: Uint8Array[] = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        got += value.length;
        post({ type: 'status', text: `Downloading model… ${(got / 1e6).toFixed(0)}${total ? ` / ${(total / 1e6).toFixed(0)}` : ''} MB` });
      }
      const buf = new Uint8Array(got);
      let o = 0;
      for (const p of parts) { buf.set(p, o); o += p.length; }
      await cache.put(url, new Response(buf.slice()));
      return { weights: buf.buffer, from: url, cached: false };
    } catch (e) {
      lastErr = e;
      console.warn(`model fetch failed: ${url}`, e);
    }
  }
  throw new Error(`Could not load the model from any source (${String(lastErr)})`);
}

self.addEventListener('message', async (e: MessageEvent) => {
  if (e.data.type !== 'split') return;
  const { left, right, sampleRate, modelUrls, preferGpu } = e.data;
  try {
    const timings: Record<string, number> = {};
    if (!model) {
      ort.env.wasm.numThreads = Math.max(1, Math.min(8, navigator.hardwareConcurrency || 4));
      let t = performance.now();
      post({ type: 'status', text: 'Loading model…' });
      const { weights, from, cached } = await fetchModel(modelUrls);
      timings.download = performance.now() - t;
      t = performance.now();
      post({ type: 'status', text: `Starting the model (${cached ? 'cached' : 'downloaded'} from ${from})…` });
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
      (step, total) => post({ type: 'progress', step, total, elapsed: performance.now() - t }),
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
    const voc = tracks.vocals.channelData.map((ch) => ch.slice());
    post(
      { type: 'done', vocals: voc, instrumental: inst, timings, backend: model.backend },
      [...voc, ...inst].map((a) => a.buffer),
    );
  } catch (err: any) {
    post({ type: 'error', text: String(err?.message || err) });
  }
});
