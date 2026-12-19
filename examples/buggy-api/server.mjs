#!/usr/bin/env node
/**
 * Minimal zero-dependency buggy HTTP API example for PTAL `target.kind: 'api'`.
 *
 * Planted bugs:
 *   1. POST /api/orders has no idempotency guard under concurrent `drive race`.
 *   2. GET /api/orders/:id leaks another user's order (missing owner check).
 *   3. POST /api/orders with malformed JSON returns 500 with raw stack trace.
 */

import http from 'node:http';

const port = Number(process.env.PORT || 18190);
const orders = new Map();
let nextId = 1;

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
  const send = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };

  if (req.method === 'GET' && url.pathname === '/healthz') {
    return send(200, { ok: true });
  }

  const user = req.headers['x-user'] || 'anonymous';

  if (req.method === 'GET' && url.pathname === '/api/orders') {
    return send(200, { orders: [...orders.values()].filter((o) => o.owner === user) });
  }

  if (req.method === 'POST' && url.pathname === '/api/orders') {
    try {
      const body = await readJson(req);
      // Intentional race window for `drive race`
      await new Promise((r) => setTimeout(r, 20));
      const id = String(nextId++);
      const order = { id, owner: user, item: body.item || 'widget', qty: Number(body.qty) || 1 };
      orders.set(id, order);
      return send(201, order);
    } catch (err) {
      // Planted bug: leaks raw stack trace on malformed JSON
      return send(500, { error: err.message, stack: err.stack });
    }
  }

  const m = url.pathname.match(/^\/api\/orders\/([^/]+)$/);
  if (req.method === 'GET' && m) {
    const order = orders.get(m[1]);
    if (!order) return send(404, { error: 'not found' });
    // Planted bug: does not check `order.owner === user`
    return send(200, order);
  }

  return send(404, { error: 'not found' });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`buggy-api listening on http://127.0.0.1:${port}`);
});
