import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { providers } from './providers/index.js';
import { claudeUsage } from './lib/claude-code.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const KEYS_FILE = path.join(DIR, 'keys.json');
const PUBLIC = path.join(DIR, 'public');
const PORT = Number(process.env.PORT) || 4321;
const HOST = '127.0.0.1';
const CACHE_TTL = 5 * 60 * 1000;

// ---------- key storage (local file, chmod 600; keys never sent to the browser) ----------
function loadKeys() {
  let keys = [];
  try {
    keys = JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8'));
  } catch {}
  if (process.env.OPENAI_ADMIN_KEY) {
    keys.unshift({ id: 'env-openai', provider: 'openai', label: 'OPENAI_ADMIN_KEY (env)', key: process.env.OPENAI_ADMIN_KEY, fromEnv: true });
  }
  return keys;
}
function saveKeys(keys) {
  const own = keys.filter((k) => !k.fromEnv);
  fs.writeFileSync(KEYS_FILE, JSON.stringify(own, null, 2), { mode: 0o600 });
  fs.chmodSync(KEYS_FILE, 0o600);
}
const mask = (k) => (k.length > 14 ? `${k.slice(0, 9)}…${k.slice(-4)}` : '••••');
const publicKey = ({ id, provider, label, key, fromEnv }) => ({ id, provider, label, masked: mask(key), fromEnv: !!fromEnv });

// ---------- usage with a small in-memory cache ----------
const cache = new Map();
async function usageFor(k, days, force) {
  const ck = `${k.id}:${days}`;
  const hit = cache.get(ck);
  if (!force && hit && Date.now() - hit.at < CACHE_TTL) return hit.data;
  const p = providers[k.provider];
  let data;
  try {
    data = { ok: true, ...(await p.fetchUsage(k.key, { days })) };
  } catch (err) {
    data = { ok: false, error: err.message };
  }
  data.fetchedAt = new Date().toISOString();
  if (data.ok) cache.set(ck, { at: Date.now(), data });
  return data;
}

// ---------- http ----------
const send = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};
const readJson = (req) =>
  new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (c) => {
      s += c;
      if (s.length > 1e5) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(s || '{}'));
      } catch (e) {
        reject(e);
      }
    });
  });
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };

const server = http.createServer(async (req, res) => {
  // Only answer requests addressed to localhost (blocks DNS-rebinding attacks).
  const host = (req.headers.host || '').split(':')[0];
  if (!['localhost', '127.0.0.1'].includes(host)) return send(res, 403, { error: 'forbidden host' });

  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    // Mutations must be JSON (forces a CORS preflight, which we never approve).
    if (req.method !== 'GET' && !String(req.headers['content-type']).startsWith('application/json')) {
      return send(res, 415, { error: 'expected application/json' });
    }

    if (url.pathname === '/api/providers' && req.method === 'GET') {
      return send(res, 200, Object.values(providers).map(({ id, name, keyHint }) => ({ id, name, keyHint })));
    }
    if (url.pathname === '/api/keys' && req.method === 'GET') {
      return send(res, 200, loadKeys().map(publicKey));
    }
    if (url.pathname === '/api/keys' && req.method === 'POST') {
      const { provider, label, key } = await readJson(req);
      if (!providers[provider]) return send(res, 400, { error: 'unknown provider' });
      if (!key || typeof key !== 'string') return send(res, 400, { error: 'key required' });
      const keys = loadKeys();
      const entry = { id: crypto.randomUUID(), provider, label: (label || '').trim() || providers[provider].name, key: key.trim() };
      keys.push(entry);
      saveKeys(keys);
      return send(res, 201, publicKey(entry));
    }
    const del = url.pathname.match(/^\/api\/keys\/([\w-]+)$/);
    if (del && req.method === 'DELETE') {
      const keys = loadKeys();
      const target = keys.find((k) => k.id === del[1]);
      if (!target) return send(res, 404, { error: 'not found' });
      if (target.fromEnv) return send(res, 400, { error: 'remove the environment variable instead' });
      saveKeys(keys.filter((k) => k.id !== del[1]));
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/api/claude' && req.method === 'GET') {
      const days = Math.min(Math.max(parseInt(url.searchParams.get('days')) || 30, 1), 365);
      const root = url.searchParams.get('root') || '~';
      return send(res, 200, { ...claudeUsage({ root, days }), fetchedAt: new Date().toISOString() });
    }
    if (url.pathname === '/api/usage' && req.method === 'GET') {
      const days = Math.min(Math.max(parseInt(url.searchParams.get('days')) || 30, 1), 180);
      const force = url.searchParams.get('force') === '1';
      const keys = loadKeys();
      const results = await Promise.all(
        keys.map(async (k) => ({ ...publicKey(k), providerName: providers[k.provider]?.name, days, ...(await usageFor(k, days, force)) })),
      );
      return send(res, 200, results);
    }

    // static files
    if (req.method === 'GET') {
      const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const file = path.join(PUBLIC, path.normalize(rel));
      if (file.startsWith(PUBLIC) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
        return fs.createReadStream(file).pipe(res);
      }
    }
    send(res, 404, { error: 'not found' });
  } catch (err) {
    send(res, 500, { error: err.message });
  }
});

server.listen(PORT, HOST, () => console.log(`API usage dashboard → http://localhost:${PORT}`));
