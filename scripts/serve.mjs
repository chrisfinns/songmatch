// Static server for dist/ with the cross-origin isolation headers that
// multi-threaded WASM needs (same headers as vercel.json).
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';

const FIRST_PORT = Number(process.env.PORT) || 5173;
const ROOT = 'dist';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css', '.json': 'application/json', '.map': 'application/json', '.onnx': 'application/octet-stream' };

const server = createServer((req, res) => {
  let path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  if (path.endsWith('/')) path += 'index.html';
  const file = join(ROOT, path);
  let st;
  try { st = statSync(file); } catch { res.writeHead(404).end('not found'); return; }
  res.writeHead(200, {
    'Content-Type': TYPES[extname(file)] || 'application/octet-stream',
    'Content-Length': st.size,
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cache-Control': 'no-store',
  });
  createReadStream(file).pipe(res);
});

// If the port is taken (an old server still running), use the next one.
let port = FIRST_PORT;
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE' && port < FIRST_PORT + 10) {
    console.log(`  Port ${port} is in use (another server still running?), trying ${port + 1}`);
    server.listen(++port);
  } else throw e;
});
server.on('listening', () => console.log(`\n  SongMatch at http://localhost:${port}/\n`));
server.listen(port);
