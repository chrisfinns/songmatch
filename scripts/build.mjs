// Bundles the app into dist/ (what Vercel serves). No framework, just esbuild.
import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist/ort', { recursive: true });

await build({
  entryPoints: { 'split-test': 'src/split-test.ts', 'split-worker': 'src/split/worker.ts' },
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

// Local copy of the model, if fetched (too big to commit or deploy).
if (existsSync('models/htdemucs.onnx')) {
  mkdirSync('dist/models', { recursive: true });
  cpSync('models/htdemucs.onnx', 'dist/models/htdemucs.onnx');
}
