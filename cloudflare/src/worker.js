// flow-recorder on Cloudflare (Workers Free plan): one Durable Object keeps the Hyperliquid websocket open 24/7
// and writes the trade.xyz trades into its SQLite, one row per coin and minute. The Worker in front checks the token
// and passes /trades and /health to it.
//
// Alive 24/7: an open outbound websocket keeps a Durable Object in memory (each for up to 15 min at a time), and an
// alarm every 30 s keeps it running, sends the ping Hyperliquid wants, writes the minute's trades and reconnects a
// socket that went quiet. The cron (every minute) wakes the object again if Cloudflare restarted it (a deploy).
//
// Free plan budget per day: duration 128 MB x 86 400 s = 10 800 GB-s of 13 000; rows written ~6 000 (trades) +
// ~2 900 (alarms) + ~6 000 (old rows out) of 100 000; requests ~4 600 of 100 000.
//
// New Relic (optional): secret NR_LICENSE_KEY (Ingest - License), var NR_REGION = EU / US. Once a minute an event
// "FlowRecorder" (ok, socket, uptime) and one "FlowRecorderCoin" per coin (trades of that minute, seconds since the
// last one): uptime dashboards, and alerts (to Discord) on ok = false or on no events at all.
//
//   GET /health                                -> {ok, socket, coins, rows}            (no token)
//   GET /coins                                 -> ["xyz:GOLD", ...]                    (token)
//   GET /trades?coin=xyz:GOLD&from=ms[&to=ms]  -> text/csv lines "t,px,sz,b", oldest first, at most 48 h (token)
// Token: "Authorization: Bearer <TOKEN>" or ?token= (wrangler secret put TOKEN).
import { DurableObject } from 'cloudflare:workers';
import { parseChunk, chunkOf, tradeOf, csvOf, splitCoins } from './lib.js';

const HL_WS = 'https://api.hyperliquid.xyz/ws';
const TICK_MS = 30e3, QUIET_MS = 90e3, MAX_SPAN = 48 * 3600e3;

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization', 'cache-control': 'no-store' };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...cors } });

function sameToken(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

export class Recorder extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.coins = splitCoins(env.COINS);
    this.keepMs = (Number(env.KEEP_HOURS) || 48) * 3600e3;
    this.sql = ctx.storage.sql;
    this.ws = null;
    this.buf = new Map();       // coin -> trades not written yet
    this.seen = new Map();      // coin -> recent trade ids (Hyperliquid repeats the last trades on every subscribe)
    this.st = { connects: 0, lastMsg: 0, lastOpen: 0, lastError: '', alarms: 0, started: Date.now(), perCoin: {} };
    this.lastPrune = 0;
    this.lastNr = 0;
    this.nrPrev = {};     // coin -> trades counted at the last New Relic event
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec('CREATE TABLE IF NOT EXISTS chunks (coin TEXT NOT NULL, t0 INTEGER NOT NULL, t1 INTEGER NOT NULL, n INTEGER NOT NULL, data TEXT NOT NULL)');
      this.sql.exec('CREATE INDEX IF NOT EXISTS chunks_coin_t ON chunks (coin, t1)');
      // the ids of the last 10 min: a restart does not write those trades twice
      const since = Date.now() - 10 * 60e3;
      for (const r of this.sql.exec('SELECT coin, data FROM chunks WHERE t1 >= ?', since)) {
        let s = this.seen.get(r.coin);
        if (!s) this.seen.set(r.coin, s = new Set());
        for (const x of parseChunk(r.data)) if (x.tid) s.add(x.tid);
      }
      if (!(await ctx.storage.getAlarm())) await ctx.storage.setAlarm(Date.now() + 1000);
    });
  }

  connect() {
    if (this.ws) { try { this.ws.close(1000, 'reconnect'); } catch { /* closed */ } this.ws = null; }
    this.st.lastOpen = Date.now();
    // the outbound websocket: fetch with Upgrade, then accept
    this.ctx.waitUntil((async () => {
      try {
        const r = await fetch(HL_WS, { headers: { Upgrade: 'websocket' } });
        const ws = r.webSocket;
        if (!ws) throw new Error('no websocket, HTTP ' + r.status);
        ws.accept();
        this.ws = ws; this.st.connects++; this.st.lastMsg = Date.now();
        ws.addEventListener('message', (ev) => this.onMessage(ev.data));
        ws.addEventListener('close', (ev) => { this.st.lastError = `${new Date().toISOString()} closed ${ev.code} ${ev.reason || ''}`; if (this.ws === ws) this.ws = null; });
        ws.addEventListener('error', (ev) => { this.st.lastError = `${new Date().toISOString()} error ${ev.message || ''}`; if (this.ws === ws) this.ws = null; });
        for (const coin of this.coins) ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'trades', coin } }));
      } catch (e) {
        this.st.lastError = `${new Date().toISOString()} ${e.message}`;
        console.log(JSON.stringify({ level: 'warn', msg: 'connect: ' + e.message }));
      }
    })());
  }

  onMessage(data) {
    this.st.lastMsg = Date.now();
    let m;
    try { m = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data)); } catch { return; }
    if (m.channel !== 'trades' || !Array.isArray(m.data) || !m.data.length) return;
    const coin = m.data[0].coin;
    let s = this.seen.get(coin);
    if (!s) this.seen.set(coin, s = new Set());
    let b = this.buf.get(coin);
    if (!b) this.buf.set(coin, b = []);
    for (const raw of m.data) {
      const x = tradeOf(raw);
      if (!(x.t > 0 && x.px > 0 && x.sz > 0)) continue;
      if (x.tid) { if (s.has(x.tid)) continue; s.add(x.tid); }
      b.push(x);
    }
    if (s.size > 20000) { const keep = [...s].slice(-10000); s.clear(); keep.forEach(k => s.add(k)); }
    const pc = this.st.perCoin[coin] || (this.st.perCoin[coin] = { trades: 0, last: 0 });
    pc.trades += m.data.length; pc.last = Date.now();
  }

  // the trades of the last half minute: one row per coin
  flush() {
    for (const [coin, list] of this.buf) {
      if (!list.length) continue;
      const c = chunkOf(list);
      this.sql.exec('INSERT INTO chunks (coin, t0, t1, n, data) VALUES (?, ?, ?, ?, ?)', coin, c.t0, c.t1, c.n, c.data);
    }
    this.buf.clear();
  }

  async alarm() {
    const now = Date.now();
    this.st.alarms++;
    try {
      this.flush();
      if (!this.ws || now - this.st.lastMsg > QUIET_MS) this.connect();
      else { try { this.ws.send('{"method":"ping"}'); } catch { this.connect(); } }
      if (now - this.lastNr >= 55e3) { this.lastNr = now; this.ctx.waitUntil(this.sendNr(now)); }
      if (now - this.lastPrune > 3600e3) { this.sql.exec('DELETE FROM chunks WHERE t1 < ?', now - this.keepMs); this.lastPrune = now; }
    } finally {
      await this.ctx.storage.setAlarm(now + TICK_MS);
    }
  }

  // the minute's state to New Relic; never breaks the recorder
  async sendNr(now) {
    const key = (this.env.NR_LICENSE_KEY || '').trim();
    if (!key) { this.st.nr = 'no NR_LICENSE_KEY'; return; }
    const region = (this.env.NR_REGION || '').trim().toUpperCase() || (key.toLowerCase().startsWith('eu') ? 'EU' : 'US');
    const host = region === 'EU' ? 'insights-collector.eu01.nr-data.net' : 'insights-collector.newrelic.com';
    const quiet = this.st.lastMsg ? Math.round((now - this.st.lastMsg) / 1000) : -1;
    const ts = Math.floor(now / 1000);
    const events = [{ eventType: 'FlowRecorder', timestamp: ts, ok: quiet >= 0 && quiet < 300 ? 1 : 0, open: this.ws ? 1 : 0, connects: this.st.connects, quietSec: quiet, upSec: Math.round((now - this.st.started) / 1000), alarms: this.st.alarms, lastError: this.st.lastError || '' }];
    for (const coin of this.coins) {
      const pc = this.st.perCoin[coin] || { trades: 0, last: 0 };
      const d = pc.trades - (this.nrPrev[coin] || 0);
      this.nrPrev[coin] = pc.trades;
      events.push({ eventType: 'FlowRecorderCoin', timestamp: ts, coin, trades: Math.max(0, d), lastTradeSec: pc.last ? Math.round((now - pc.last) / 1000) : -1 });
    }
    try {
      const r = await fetch(`https://${host}/v1/accounts/events`, { method: 'POST', headers: { 'content-type': 'application/json', 'Api-Key': key }, body: JSON.stringify(events) });
      this.st.nr = `${new Date(now).toISOString()} ${region} HTTP ${r.status}${r.ok ? '' : ' ' + (await r.text()).slice(0, 200)}`;
      if (!r.ok) console.log(JSON.stringify({ level: 'warn', msg: `New Relic HTTP ${r.status}` }));
    } catch (e) {
      this.st.nr = `${new Date(now).toISOString()} ${e.message}`;
      console.log(JSON.stringify({ level: 'warn', msg: 'New Relic: ' + e.message }));
    }
  }

  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/kick') {
      if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 1000);
      return json({ ok: true });
    }
    if (u.pathname === '/health') {
      const quiet = this.st.lastMsg ? Date.now() - this.st.lastMsg : null;
      const rows = [...this.sql.exec('SELECT coin, COUNT(*) AS rows, SUM(n) AS trades, MIN(t0) AS oldest FROM chunks GROUP BY coin')];
      const ok = quiet != null && quiet < 5 * 60e3;
      return json({ ok, socket: { open: !!this.ws, connects: this.st.connects, quietSec: quiet != null ? Math.round(quiet / 1000) : null, lastError: this.st.lastError || null }, upSec: Math.round((Date.now() - this.st.started) / 1000), alarms: this.st.alarms, newRelic: this.st.nr || 'not sent yet', nextAlarm: await this.ctx.storage.getAlarm(), coins: this.st.perCoin, stored: rows }, ok ? 200 : 503);
    }
    if (u.pathname === '/trades') {
      const coin = u.searchParams.get('coin') || '';
      if (!this.coins.includes(coin)) return json({ error: 'unknown coin', coins: this.coins }, 404);
      this.flush();
      const now = Date.now(), to = Math.min(Number(u.searchParams.get('to')) || now, now);
      const from = Math.max(Number(u.searchParams.get('from')) || to - 24 * 3600e3, to - MAX_SPAN);
      const out = [];
      for (const r of this.sql.exec('SELECT data FROM chunks WHERE coin = ? AND t1 >= ? AND t0 < ? ORDER BY t0', coin, from, to)) {
        for (const x of parseChunk(r.data)) if (x.t >= from && x.t < to) out.push(x);
      }
      out.sort((a, b) => a.t - b.t);
      return new Response(csvOf(out), { headers: { 'content-type': 'text/csv', ...cors } });
    }
    return json({ error: 'not found' }, 404);
  }
}

const rec = (env) => env.REC.get(env.REC.idFromName('rec'));

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'GET') return json({ error: 'GET only' }, 405);
    if (u.pathname === '/health') return rec(env).fetch('https://rec/health');
    const h = req.headers.get('authorization') || '';
    const got = h.startsWith('Bearer ') ? h.slice(7) : (u.searchParams.get('token') || '');
    const want = String(env.TOKEN || '').trim();
    if (!want) return json({ error: 'token', why: 'TOKEN is not set on this worker (npx wrangler secret put TOKEN)' }, 401);
    if (!got) return json({ error: 'token', why: 'no token in the request' }, 401);
    if (!sameToken(got.trim(), want)) return json({ error: 'token', why: `the token does not match (got ${got.trim().length} chars, the worker has ${want.length})` }, 401);   // trimmed: a pasted secret often ends in a newline
    if (u.pathname === '/coins') return json(splitCoins(env.COINS));
    if (u.pathname === '/trades') return rec(env).fetch('https://rec/trades' + u.search);
    return json({ error: 'not found' }, 404);
  },
  // every minute: wake the recorder up if it was restarted (its alarm keeps it going from there)
  async scheduled(_ev, env, ctx) {
    ctx.waitUntil(rec(env).fetch('https://rec/kick'));
  },
};
