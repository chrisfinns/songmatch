// Bundles the app into dist/ (what Vercel serves). No framework, just esbuild.
import { build } from 'esbuild';
import { cpSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { writeStretch } from './stretch.mjs';

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist/ort', { recursive: true });

await build({
  entryPoints: { app: 'src/app.ts', 'split-test': 'src/split-test.ts', 'split-worker': 'src/split/worker.ts' },
  bundle: true,
  format: 'esm',
  target: 'es2022',
  outdir: 'dist',
  sourcemap: true,
  logLevel: 'info',
});

cpSync('web', 'dist', { recursive: true });

// onnxruntime-web loads its .wasm/.mjs at runtime from dist/ort/.
const ortDist = 'node_modules/onnxruntime-web/dist';
for (const f of readdirSync(ortDist)) {
  if (/^ort-wasm.*\.(wasm|mjs)$/.test(f)) cpSync(`${ortDist}/${f}`, `dist/ort/${f}`);
}

// The time-stretcher for slowed-down playback, loaded only when it's used.
writeStretch('dist/signalsmith-stretch.mjs');

// The model, in parts (see model/manifest.json).
cpSync('model', 'dist/models', { recursive: true });
