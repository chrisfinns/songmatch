// Bundles the app into dist/ (what Vercel serves). No framework, just esbuild.
import { build } from 'esbuild';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { writeStretch } from './stretch.mjs';

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist/ort', { recursive: true });

await build({
  entryPoints: {
    app: 'src/app.ts', 'split-test': 'src/split-test.ts', 'split-worker': 'src/split/worker.ts', 'codec-worker': 'src/codec/worker.ts',
  },
  bundle: true,
  format: 'esm',
  target: 'es2022',
  outdir: 'dist',
  sourcemap: true,
  logLevel: 'info',
  // SONGMATCH_YOUTUBE=off builds the app without the YouTube link box (src/youtube.ts).
  dropLabels: process.env.SONGMATCH_YOUTUBE === 'off' ? ['youtube'] : [],
});

cpSync('web', 'dist', { recursive: true });

// onnxruntime-web loads its .wasm/.mjs at runtime from dist/ort/. The package
// ships several builds (~61 MB); copy only the ones the bundled worker names
// (the JSEP pair, ~24 MB), so every deploy doesn't carry the unused ones.
const ortDist = 'node_modules/onnxruntime-web/dist';
const worker = readFileSync('dist/split-worker.js', 'utf8');
const ortFiles = readdirSync(ortDist).filter((f) => /^ort-wasm.*\.(wasm|mjs)$/.test(f) && worker.includes(f));
if (!ortFiles.some((f) => f.endsWith('.wasm'))) throw new Error('split-worker.js names no onnxruntime .wasm file');
for (const f of ortFiles) cpSync(`${ortDist}/${f}`, `dist/ort/${f}`);

// The MP3 encoder the codec worker loads (src/codec/worker.ts).
cpSync('node_modules/wasm-media-encoders/wasm/mp3.wasm', 'dist/mp3.wasm');

// The time-stretcher for slowed-down playback, loaded only when it's used.
writeStretch('dist/signalsmith-stretch.mjs');

// The model, in parts (see model/manifest.json).
cpSync('model', 'dist/models', { recursive: true });
