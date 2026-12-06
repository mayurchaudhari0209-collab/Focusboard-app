'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { ValidationError } = require('./store');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MAX_BODY = 16 * 1024;
const VERSION = process.env.APP_VERSION || require('../package.json').version;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
    "base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

function sendJSON(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (size === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, rel);
  // Block path traversal: resolved path must stay inside PUBLIC_DIR.
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return sendJSON(res, 404, { error: 'Not found' });

  fs.readFile(file, (err, data) => {
    if (err) return sendJSON(res, 404, { error: 'Not found' });
    const type = MIME[path.extname(file)] || 'application/octet-stream';
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': type,
      'Content-Length': data.length,
      'Cache-Control': type.startsWith('text/html') ? 'no-cache' : 'public, max-age=300',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

/**
 * Build the HTTP server. Takes a store so tests can inject their own.
 */
function createServer(store) {
  const startedAt = Date.now();

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;

    try {
      // Health check used by Docker, ECS and load balancers.
      if (pathname === '/health') {
        return sendJSON(res, 200, {
          status: 'ok',
          version: VERSION,
          uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        });
      }

      if (pathname === '/api/stats' && req.method === 'GET') {
        return sendJSON(res, 200, store.stats());
      }

      if (pathname === '/api/tasks') {
        if (req.method === 'GET') {
          const q = Object.fromEntries(url.searchParams);
          return sendJSON(res, 200, { tasks: store.list(q) });
        }
        if (req.method === 'POST') {
          const task = store.create(await readBody(req));
          return sendJSON(res, 201, task);
        }
        if (req.method === 'DELETE' && url.searchParams.get('completed') === 'true') {
          return sendJSON(res, 200, { removed: store.clearCompleted() });
        }
        return sendJSON(res, 405, { error: 'Method not allowed' });
      }

      const match = pathname.match(/^\/api\/tasks\/(\d+)$/);
      if (match) {
        const id = Number(match[1]);
        if (req.method === 'GET') {
          const task = store.get(id);
          return task ? sendJSON(res, 200, task) : sendJSON(res, 404, { error: 'Task not found' });
        }
        if (req.method === 'PATCH') {
          const task = store.update(id, await readBody(req));
          return task ? sendJSON(res, 200, task) : sendJSON(res, 404, { error: 'Task not found' });
        }
        if (req.method === 'DELETE') {
          return store.remove(id)
            ? sendJSON(res, 200, { removed: 1 })
            : sendJSON(res, 404, { error: 'Task not found' });
        }
        return sendJSON(res, 405, { error: 'Method not allowed' });
      }

      if (pathname.startsWith('/api/')) return sendJSON(res, 404, { error: 'Not found' });

      if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, pathname);
      return sendJSON(res, 405, { error: 'Method not allowed' });
    } catch (err) {
      if (err instanceof ValidationError) return sendJSON(res, 400, { error: err.message });
      if (err.status) return sendJSON(res, err.status, { error: err.message });
      console.error(err);
      return sendJSON(res, 500, { error: 'Internal server error' });
    }
  });
}

module.exports = { createServer };
