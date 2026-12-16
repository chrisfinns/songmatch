// Static server for dist/ with the cross-origin isolation headers that
// multi-threaded WASM needs (same headers as vercel.json).
import { execFileSync } from 'node:child_process';
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';

const PORT = Number(process.env.PORT) || 5173;
const ROOT = 'dist';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css', '.json': 'application/json', '.map': 'application/json', '.onnx': 'application/octet-stream', '.mp3': 'audio/mpeg' };

// Auto-update: every 15 s, fast-forward to what's been pushed to this branch
// and rebuild. The page polls /__version and offers a reload. Off with NO_PULL=1.
let version = Date.now();
const git = (...a) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function pullAndBuild() {
  try {
    if (git('status', '--porcelain', '--untracked-files=no')) return; // local edits: leave them alone
    git('fetch', '-q');
    const behind = Number(git('rev-list', '--count', 'HEAD..@{u}'));
    if (!behind) return;
    const changed = git('diff', '--name-only', 'HEAD', '@{u}').split('\n');
    git('merge', '-q', '--ff-only', '@{u}');
    if (changed.includes('package.json') || changed.includes('package-lock.json')) {
      execFileSync('npm', ['install', '--no-audit', '--no-fund'], { stdio: 'ignore' });
    }
    execFileSync(process.execPath, ['scripts/build.mjs'], { stdio: 'ignore' });
    version = Date.now();
    console.log(`  ${new Date().toLocaleTimeString()}  updated to: ${git('log', '-1', '--format=%s')}`);
    if (changed.includes('scripts/serve.mjs')) {
      console.log('  (the dev server itself changed: press Ctrl+C and run npm run dev again)');
    }
  } catch (e) {
    console.log(`  auto-update skipped: ${String(e.stderr || e.message).split('\n')[0]}`);
  }
}

const server = createServer((req, res) => {
  if (req.url === '/__version') {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', 'X-SongMatch': '1' }).end(String(version));
    return;
  }
  let path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  if (path.endsWith('/')) path += 'index.html';
  const file = join(ROOT, path);
  let st;
  try { st = statSync(file); } catch { res.writeHead(404, { 'X-SongMatch': '1' }).end('not found'); return; }
  res.writeHead(200, {
    'Content-Type': TYPES[extname(file)] || 'application/octet-stream',
    'Content-Length': st.size,
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cache-Control': 'no-store',
    'X-SongMatch': '1',
  });
  createReadStream(file).pipe(res);
});

// Always the same port: the browser keeps each origin's storage (the song
// library) separately, and the port is part of the origin. If SongMatch is
// already running there, it is serving dist/, which we just rebuilt, so reuse it.
server.on('error', async (e) => {
  if (e.code !== 'EADDRINUSE') throw e;
  // Time-limited: a server that was paused (Ctrl+Z) holds the port but never answers.
  const ours = await fetch(`http://localhost:${PORT}/`, { method: 'HEAD', signal: AbortSignal.timeout(1500) })
    .then((r) => r.headers.get('x-songmatch') === '1')
    .catch(() => false);
  if (ours) {
    console.log(`\n  SongMatch is already running at http://localhost:${PORT}/ and now serves this build. Reload the page.\n`);
    process.exit(0);
  }
  console.error(`\n  Port ${PORT} is held by another program, or by an old server that isn't answering\n` +
    `  (paused with Ctrl+Z?). Stop it with:  lsof -ti :${PORT} | xargs kill -9\n` +
    `  (Use the same port every time: songs are saved per address, so another port shows an empty library.)\n`);
  process.exit(1);
});
server.on('listening', () => {
  console.log(`\n  SongMatch at http://localhost:${PORT}/\n`);
  if (!process.env.NO_PULL) {
    console.log('  Auto-update is on: new pushes to this branch are pulled and built every 15 s.\n');
    setInterval(pullAndBuild, Number(process.env.PULL_EVERY) || 15000);
  }
});
server.listen(PORT);
