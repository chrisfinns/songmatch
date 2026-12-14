# SongMatch

Sing-back practice for real songs. Load a song, split off the vocal, pick a phrase,
hear it, sing it back, get graded on the melody. Runs entirely in the browser.

**Current stage: split test.** One page that separates a song into vocal and
instrumental in the browser and reports how long it took.

## Run locally

```bash
npm install
npm run dev           # http://localhost:5173
```

Pick an MP3, press **Split**, then **Copy report**. Leave "First 30 s only" on for a quick timing.

`npm run dev` serves with `Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy`,
which multi-threaded WASM needs. `vercel.json` sets the same headers in production.

## How the split works

- Model: Hybrid Transformer Demucs v4 (Meta), ONNX port from
  [demucs-js](https://github.com/bakkot/demucs-js), vendored in `src/split/` (MIT).
  The weights are **personal / research use only**.
- Runs in a Web Worker on onnxruntime-web: WebGPU when the browser has a GPU adapter,
  otherwise multi-threaded WASM on the CPU.
- The model is cached in the browser (Cache Storage) after the first download.
- The weights (174 MB) live in this repo as two ~87 MB parts in `model/`, because GitHub
  refuses files over 100 MB. The worker fetches both, joins them and checks the SHA-256
  from `model/manifest.json`. To re-split after changing the model:
  `split -n 2 -d -a 1 htdemucs.onnx model/htdemucs.onnx.part` and update the manifest.

## Measured

| Machine | Backend | Speed |
|---|---|---|
| Cloud container, 4 cores, headless Chromium | WASM, 4 threads | 2.2× song length (30 s took 65 s) |
| Mac mini, Chrome | WebGPU | 0.77× song length (30 s took 23 s; ~2.4 min for a 3-min song) |
