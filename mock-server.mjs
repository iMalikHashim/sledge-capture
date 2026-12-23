// Mock upload endpoint. Plain Node, no dependencies.
//
//   POST /upload     header "Idempotency-Key: <capture id>", JSON body
//   GET  /received   everything stored so far
//
// Env:
//   PORT       default 8787
//   FAIL_RATE  0..1, default 0.3. Share of first-time uploads that get a 500.
//   LATENCY_MS default 600. Artificial delay so "syncing" is visible in the UI.
//
// Half of the simulated failures happen AFTER the upload was stored ("server
// got it, response lost"). The client can't tell those apart from a plain 500,
// retries with the same key, and gets {duplicate: true}. That's the case the
// idempotency key exists for.

import http from 'node:http';
import os from 'node:os';

const PORT = Number(process.env.PORT ?? 8787);
const LATENCY_MS = Number(process.env.LATENCY_MS ?? 600);
const rawFailRate = Number(process.env.FAIL_RATE ?? 0.3);
const FAIL_RATE = Number.isFinite(rawFailRate) ? Math.min(1, Math.max(0, rawFailRate)) : 0.3;
const MAX_BODY_BYTES = 1_000_000;

/** @type {Map<string, {receivedAt: string, body: unknown}>} */
const received = new Map();

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log(new Date().toISOString().slice(11, 23), ...args);

const server = http.createServer(async (req, res) => {
  const path = (req.url ?? '/').split('?')[0];

  if (req.method === 'GET' && path === '/received') {
    return send(res, 200, {
      count: received.size,
      keys: [...received.keys()],
      items: [...received.entries()].map(([key, v]) => ({ key, ...v })),
    });
  }

  if (req.method === 'GET' && path === '/health') {
    return send(res, 200, { ok: true, failRate: FAIL_RATE });
  }

  if (req.method === 'POST' && path === '/upload') {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.trim() === '') {
      return send(res, 400, { ok: false, error: 'Idempotency-Key header is required' });
    }

    let body;
    try {
      const raw = await readBody(req);
      body = raw ? JSON.parse(raw) : null;
    } catch {
      return send(res, 400, { ok: false, error: 'Body must be valid JSON under 1MB' });
    }

    await sleep(LATENCY_MS);

    // Dedupe comes first: a key we already hold always succeeds, whatever FAIL_RATE says.
    if (received.has(key)) {
      log(`dup   ${key}`);
      return send(res, 200, { ok: true, duplicate: true });
    }

    if (Math.random() < FAIL_RATE) {
      const storedAnyway = Math.random() < 0.5;
      if (storedAnyway) received.set(key, { receivedAt: new Date().toISOString(), body });
      log(`500   ${key}${storedAnyway ? '  (stored, response "lost")' : ''}`);
      return send(res, 500, { ok: false, error: 'mock failure' });
    }

    received.set(key, { receivedAt: new Date().toISOString(), body });
    log(`ok    ${key}`);
    return send(res, 200, { ok: true, duplicate: false });
  }

  send(res, 404, { ok: false, error: 'not found' });
});

server.listen(PORT, '0.0.0.0', () => {
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);

  console.log(`Mock upload server on port ${PORT}  (FAIL_RATE=${FAIL_RATE}, LATENCY_MS=${LATENCY_MS})`);
  console.log(`  iOS simulator / this machine:  http://localhost:${PORT}`);
  console.log(`  Android emulator:              http://10.0.2.2:${PORT}`);
  for (const ip of lan) console.log(`  Physical device on same Wi-Fi: http://${ip}:${PORT}`);
  console.log(`  Uploads so far:                curl http://localhost:${PORT}/received`);
});
