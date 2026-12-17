/**
 * Tiny shop API for the planted-bug demo.
 * AutoQA proxies `/api/*` here and serves `public/` itself. Tests can also
 * import `startShopServer` and hit this process directly.
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function send(res, status, body, type) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body);
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': String(payload.length),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function createShopHandler() {
  let count = 0;

  return async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    try {
      await readBody(req);
    } catch {
      send(res, 400, JSON.stringify({ error: 'bad_request' }), 'application/json; charset=utf-8');
      return;
    }

    if (req.method === 'GET' && url.pathname === '/healthz') {
      send(res, 200, 'ok', 'text/plain; charset=utf-8');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/cart') {
      send(res, 200, JSON.stringify({ count }), 'application/json; charset=utf-8');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/cart') {
      count += 1;
      send(res, 200, JSON.stringify({ count, sku: 'mug' }), 'application/json; charset=utf-8');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/checkout') {
      send(res, 200, JSON.stringify({ ok: true, orderId: '1001' }), 'application/json; charset=utf-8');
      return;
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      send(res, 200, fs.readFileSync(path.join(publicDir, 'index.html')), MIME['.html']);
      return;
    }

    if (req.method === 'GET') {
      const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      const abs = path.resolve(publicDir, rel);
      const root = publicDir.endsWith(path.sep) ? publicDir : publicDir + path.sep;
      if (rel && (abs === publicDir || abs.startsWith(root)) && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        const ext = path.extname(abs).toLowerCase();
        send(res, 200, fs.readFileSync(abs), MIME[ext] || 'application/octet-stream');
        return;
      }
    }

    send(res, 404, JSON.stringify({ error: 'not_found' }), 'application/json; charset=utf-8');
  };
}

export function startShopServer({ port = 0, host = '127.0.0.1' } = {}) {
  const server = http.createServer(createShopHandler());
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const bound = server.address().port;
      resolve({
        server,
        port: bound,
        url: `http://${host}:${bound}`,
        close() {
          return new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const port = Number(process.env.PORT || 18080);
  startShopServer({ port }).then(
    ({ port: bound }) => {
      console.log(`listening ${bound}`);
    },
    (err) => {
      console.error(err.message);
      process.exit(1);
    },
  );
}
