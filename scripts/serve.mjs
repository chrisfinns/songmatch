// Static server for dist/ with the cross-origin isolation headers that
// multi-threaded WASM needs (same headers as vercel.json).
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';

const PORT = Number(process.env.PORT) || 5173;
const ROOT = 'dist';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css', '.json': 'application/json', '.map': 'application/json', '.onnx': 'application/octet-stream' };

const server = createServer((req, res) => {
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
server.on('listening', () => console.log(`\n  SongMatch at http://localhost:${PORT}/\n`));
server.listen(PORT);
