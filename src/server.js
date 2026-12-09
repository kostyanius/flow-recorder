// HTTP for the app:
//   GET /health                       -> {ok, uptime, socket, coins, disk}   (no token: for the monitoring)
//   GET /coins                        -> ["xyz:GOLD", ...]
//   GET /trades?coin=xyz:GOLD&from=ms[&to=ms] -> text/csv "t,px,sz,b" lines, oldest first (gzip when asked)
// With TOKEN set, /coins and /trades want "Authorization: Bearer <TOKEN>" (or ?token= for a quick look in a browser).
import http from 'node:http';
import zlib from 'node:zlib';
import { timingSafeEqual } from 'node:crypto';

const MAX_SPAN = 48 * 3600e3;

const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export function createServer({ store, coins, token = '', feed = () => ({}), log = () => {}, now = () => Date.now() }) {
  const started = now();
  const send = (req, res, code, body, type = 'application/json') => {
    const headers = { 'content-type': type, 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization' };
    let buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    if (buf.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) { buf = zlib.gzipSync(buf); headers['content-encoding'] = 'gzip'; }
    headers['content-length'] = buf.length;
    res.writeHead(code, headers);
    res.end(req.method === 'HEAD' ? undefined : buf);
  };
  const authed = (req, url) => {
    if (!token) return true;
    const h = req.headers.authorization || '';
    const got = h.startsWith('Bearer ') ? h.slice(7) : url.searchParams.get('token') || '';
    return same(got, token);
  };

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (req.method === 'OPTIONS') return send(req, res, 204, '');
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(req, res, 405, { error: 'GET only' });
      if (url.pathname === '/health') {
        const f = feed();
        const quiet = f.lastMsg ? now() - f.lastMsg : null;
        return send(req, res, quiet != null && quiet > 5 * 60e3 ? 503 : 200, { ok: quiet != null && quiet <= 5 * 60e3, uptimeSec: Math.round((now() - started) / 1000), socket: { connects: f.connects, quietSec: quiet != null ? Math.round(quiet / 1000) : null }, coins: f.perCoin, disk: await store.stats() });
      }
      if (!authed(req, url)) return send(req, res, 401, { error: 'token' });
      if (url.pathname === '/coins') return send(req, res, 200, coins);
      if (url.pathname === '/trades') {
        const coin = url.searchParams.get('coin') || '';
        if (!coins.includes(coin)) return send(req, res, 404, { error: 'unknown coin', coins });
        const to = Math.min(Number(url.searchParams.get('to')) || now(), now());
        const from = Math.max(Number(url.searchParams.get('from')) || to - 24 * 3600e3, to - MAX_SPAN);
        const list = await store.query(coin, from, to);
        return send(req, res, 200, list.map(x => `${x.t},${x.px},${x.sz},${x.buy ? 1 : 0}`).join('\n'), 'text/csv');
      }
      return send(req, res, 404, { error: 'not found' });
    } catch (e) {
      log('error', `${req.url}: ${e.message}`);
      return send(req, res, 500, { error: 'internal' });
    }
  });
}
