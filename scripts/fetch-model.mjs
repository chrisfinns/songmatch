// Downloads the Demucs ONNX weights (~175 MB) into models/ for local dev,
// from the `demucs` npm package, which ships them.
import { execSync } from 'node:child_process';
import { mkdirSync, renameSync, rmSync } from 'node:fs';

mkdirSync('models/tmp', { recursive: true });
execSync('npm pack demucs@1.0.0 --pack-destination models/tmp', { stdio: 'inherit' });
execSync('tar xzf models/tmp/demucs-1.0.0.tgz -C models/tmp package/htdemucs.onnx', { stdio: 'inherit' });
renameSync('models/tmp/package/htdemucs.onnx', 'models/htdemucs.onnx');
rmSync('models/tmp', { recursive: true, force: true });
console.log('models/htdemucs.onnx ready');
