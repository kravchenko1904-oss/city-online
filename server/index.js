'use strict';
/* HTTP (статика) + WebSocket (игра) + Telegram-бот. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { createStore } = require('./store');
const { CityServer } = require('./game');
const { startBot } = require('./telegram');

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const WEBAPP_URL = (process.env.WEBAPP_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
const ALLOW_GUESTS = process.env.ALLOW_GUESTS === '1' || !BOT_TOKEN;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
const HOOK_KEY = BOT_TOKEN ? crypto.createHash('sha256').update('hook:' + BOT_TOKEN).digest('hex') : '';
const HOOK_PATH = HOOK_KEY ? '/tg/' + HOOK_KEY.slice(0, 24) : '';
const HOOK_SECRET = HOOK_KEY.slice(24, 64);
let onUpdate = null;
let botName = '';

const store = createStore();
const city = new CityServer(store);

function cleanName(s) { return String(s).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 20) || 'Житель'; }

/** Проверка подписи данных Telegram WebApp. */
function verifyInitData(initData) {
  if (!BOT_TOKEN || typeof initData !== 'string' || initData.length > 4096) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const check = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(check).digest('hex');
  if (calc.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) return null;
  if (Date.now() / 1000 - Number(params.get('auth_date') || 0) > 7 * 24 * 3600) return null;
  try {
    const u = JSON.parse(params.get('user') || 'null');
    if (!u || !u.id) return null;
    return { id: 'tg:' + u.id, name: cleanName([u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || 'Житель') };
  } catch { return null; }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, online: city.online.size })); }
  if (url.pathname === '/config.json') { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); return res.end(JSON.stringify({ bot: botName, guests: ALLOW_GUESTS })); }
  if (HOOK_PATH && url.pathname === HOOK_PATH && req.method === 'POST') {
    const got = String(req.headers['x-telegram-bot-api-secret-token'] || '');
    if (got.length !== HOOK_SECRET.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(HOOK_SECRET))) { res.writeHead(401); return res.end(); }
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 1e6) req.destroy(); else chunks.push(c); });
    req.on('end', () => { res.writeHead(200); res.end(); try { if (onUpdate) onUpdate(JSON.parse(Buffer.concat(chunks).toString())); } catch { /* */ } });
    return;
  }
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': p === '/index.html' ? 'no-cache' : 'public, max-age=300', 'x-content-type-options': 'nosniff' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
wss.on('connection', (ws) => {
  let user = null, detach = null, tokens = 40;
  const refill = setInterval(() => { tokens = Math.min(40, tokens + 20); }, 1000);
  const send = (o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
  const authTimer = setTimeout(() => { if (!user) ws.close(4001, 'auth'); }, 10000);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (raw) => {
    if (--tokens < 0) return;
    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    if (!user) {
      if (m.t !== 'auth') return;
      user = verifyInitData(m.initData);
      if (!user && ALLOW_GUESTS && typeof m.guestId === 'string' && /^[a-z0-9]{8,32}$/i.test(m.guestId)) user = { id: 'guest:' + m.guestId, name: cleanName(m.name || 'Гость') };
      if (!user) { send({ t: 'error', msg: 'Открой игру через Telegram-бота' }); return ws.close(4003, 'auth'); }
      clearTimeout(authTimer);
      city.connect(user, send).then((d) => { detach = d; if (ws.readyState !== 1) d(); })
        .catch((e) => { console.error('connect', e); send({ t: 'error', msg: 'Сервер недоступен' }); ws.close(); });
      return;
    }
    if (detach) city.handle(user.id, m);
  });
  ws.on('close', () => { clearInterval(refill); clearTimeout(authTimer); if (detach) detach(); });
});
const hb = setInterval(() => { for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); } }, 30000);
wss.on('close', () => clearInterval(hb));

async function main() {
  await store.init();
  await city.init();
  server.listen(PORT, () => {
    console.log(`Новоград: http://localhost:${PORT} (база: ${store.persistent ? 'PostgreSQL' : 'временная'}, гости: ${ALLOW_GUESTS ? 'да' : 'нет'})`);
    if (BOT_TOKEN) {
      startBot({ token: BOT_TOKEN, webAppUrl: WEBAPP_URL, webhook: WEBAPP_URL ? { url: WEBAPP_URL + HOOK_PATH, secret: HOOK_SECRET } : null })
        .then((b) => { botName = b.username; onUpdate = b.handleUpdate; })
        .catch((e) => console.error('Бот не запустился:', e.message));
    }
    if (/^https:\/\//.test(WEBAPP_URL) && process.env.KEEPALIVE !== '0') {
      setInterval(() => { fetch(WEBAPP_URL + '/health').catch(() => {}); }, 9 * 60 * 1000).unref();
    }
  });
}
main().catch((e) => { console.error(e); process.exit(1); });
