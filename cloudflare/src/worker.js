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
// Live options flow (Spicytrade, tastytrade's option volumes and quotes): in the US session the recorder looks every
// 10 s at the ETFs an app asked for in the last 2 min (QQQ, SPY, DIA, GLD; the others every 30 s), as MyTerminal did
// itself - but around the clock, so every device gets the same line from the open, the phone asleep or not. It signs
// in to Spicytrade once on its own (its own token: one token shared with an app would be rotated away by the other).
//
//   GET /health                                -> {ok, socket, coins, rows, spicy}     (no token)
//   GET /coins                                 -> ["xyz:GOLD", ...]                    (token)
//   GET /trades?coin=xyz:GOLD&from=ms[&to=ms]  -> text/csv lines "t,px,sz,b", oldest first, at most 48 h a request (token);
//                                                 gold / silver / US100 / US500 kept as long as 4 GB allows, BTC / ETH 48 h
//   GET /liveflow?und=QQQ[&from=ms]            -> {signedIn, err, at, b, bd: [{t, cb, cs, pb, ps}], mv: [{t, d}]} 1-min buckets, d = the ETF's move (token)
//   GET /spicy/login?redirect=<app address>    -> {url}: open it, sign in, the app gets the code back      (token)
//   GET /spicy/finish?u=<the address it came back to>  -> {ok}                                    (token)
//   GET /spicy/out                             -> {ok}                                                 (token)
//   GET /netflow[?from=ms&to=ms]               -> text/csv as gex-levels' netflow.csv: the options net flow by trade (Alpaca),
//                                                 1-min buckets, made here every minute of the session (default: the last 6 days)  (token)
//   GET /netflow/state                         -> {keys, delay, err, lastOk, end: {und: s}}                (token)
//   POST /alpaca/keys  {id, secret, delay}     -> {ok}: the Alpaca keys for the net flow (from the app, never in a URL;
//                                                 env ALPACA_KEY_ID / ALPACA_SECRET win); delay s: 905 free plan, 5 real-time OPRA (token)
// Token: "Authorization: Bearer <TOKEN>" or ?token= (wrangler secret put TOKEN).
import { DurableObject } from 'cloudflare:workers';
import { dayStats, sumStats, HL_OF } from './stats.js';
import { parseChunk, chunkOf, tradeOf, csvOf, splitCoins, nyDayOf, usSession, nyDayStart, nyOffsetMs } from './lib.js';
import { createSpicy, createLiveFlow } from './spicy.js';   // the same file as MyTerminal's www/js/spicy.js
import { createNetflow, csvOfRows, NF_UNDS } from './netflow.js';
import { verifyFirebase, looksJwt } from './fbauth.js';
import { createUsage, FREE_READ } from './usage.js';
import { createQw, qwAllowed } from './qw.js';
import { flowTestDay } from './flowtest.js';
import { compareMinutes } from './reccheck.js';
// (2027-01-01) the QuantWheel subscription ended: no more polls (the rows already kept stay for the comparison);
// true again only with a paid key
const QW_ON = false;

const HL_WS = 'https://api.hyperliquid.xyz/ws';
const TICK_MS = 30e3, QUIET_MS = 90e3, MAX_SPAN = 48 * 3600e3, CHUNK_MAX = 600e3;   // (a chunk: the trades of half a minute; 10 min of slack)
// the last MEM_MS of every coin also in memory: /trades inside it reads no rows (the live tails of every device, the
// recent big trades); the day's budget of rows read: past BUDGET_SOFT of the free 5 M the history reads are refused,
// past BUDGET_HARD everything but the recording and the live options flow - the recording never stops
const MEM_MS = 2 * 3600e3, BUDGET_SOFT = 0.7, BUDGET_HARD = 0.9;
const NF_KEEP = 400 * 86400e3, NF_DELAY = 905;   // the net flow: kept 400 days; the free plan: nothing of the last 15 min
const SP_FAST = 10e3, SP_SLOW = 30e3, SP_WATCH = 120e3, LF_KEEP = 120 * 86400e3;   // (120 days: the app's tester tries the live flow as it was)

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'cache-control': 'no-store' };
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
    this.fsm = new Map(); this.nrq = [];
    this.errs = {};   // errors by kind since the last New Relic send (FlowRecorderErrors)   // the flow sources for New Relic (fsAdd, statsRun -> nr)
    this.coins = splitCoins(env.COINS);
    this.keepMs = (Number(env.KEEP_HOURS) || 48) * 3600e3;
    // (the coins kept as long as the space allows, for the history tests of real order flow - a DAO turn backed by
    // real buying or not; BTC / ETH are huge and their history is on Binance: KEEP_HOURS for them)
    this.longCoins = new Set(String(env.LONG_COINS ?? 'xyz:GOLD,xyz:SILVER,xyz:XYZ100,xyz:SP500').split(',').map(x => x.trim()).filter(Boolean));
    this.dbMax = (Number(env.DB_MAX_GB) || 4) * 1e9;   // the Free plan has 5 GB per account: the oldest go first above this
    // (usage.js) every query's rows read / written counted against the free plan's day, to New Relic each minute
    this.usage = createUsage();
    this.sql = this.usage.wrap(ctx.storage.sql);
    this.ws = null;
    this.buf = new Map();       // coin -> trades not written yet
    this.mem = new Map();       // coin -> the trades of the last MEM_MS, written or not, oldest first
    this.memFrom = new Map();   // coin -> from when mem is complete (ms)
    this.seen = new Map();      // coin -> recent trade ids (Hyperliquid repeats the last trades on every subscribe)
    this.st = { connects: 0, lastMsg: 0, lastOpen: 0, lastError: '', alarms: 0, started: Date.now(), perCoin: {} };
    this.lastPrune = 0;
    this.lastNr = 0;
    this.nrPrev = {};     // coin -> trades counted at the last New Relic event
    this.lastFlush = 0;
    // Spicytrade: its sign-in kept in the kv table; the live flow's state in memory (a restart: the first look only
    // takes a starting point)
    this.spCfg = { spicy: {} };
    this.sp = createSpicy({ getCfg: () => this.spCfg, saveCfg: async () => { this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', 'spicy', JSON.stringify(this.spCfg.spicy || {})); }, fetchFn: (u, o) => fetch(u, o), toolOrigin: null });
    this.lf = createLiveFlow(this.sp, nyDayOf);
    this.qw = createQw(env);   // QuantWheel's live flow (secret QW_KEY), the first source when it is fresh
    this.unds = String(env.UNDS || 'QQQ,SPY,DIA,GLD').split(',').map(x => x.trim().toUpperCase()).filter(Boolean);
    // the options net flow by trade (Alpaca): keys from env or the kv table (sent by the app), the state per ETF
    this.nfKeys = {};
    this.nf = createNetflow({ fetchFn: (u, o) => fetch(u, o), keys: () => (env.ALPACA_KEY_ID && env.ALPACA_SECRET ? { id: String(env.ALPACA_KEY_ID).trim(), secret: String(env.ALPACA_SECRET).trim() } : this.nfKeys) });
    this.nfs = { busy: false, st: {}, err: '', lastOk: 0, runs: 0, info: {} };
    this.sps = { busy: false, last: {}, watch: {}, mult: 1, slowTill: 0, err: '', lastOk: 0, polls: 0, fails: 0, nrPolls: 0, nrFails: 0 };
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec('DROP TABLE IF EXISTS oi');   // (the open interest recording is gone: its rows too)
      this.sql.exec('CREATE TABLE IF NOT EXISTS chunks (coin TEXT NOT NULL, t0 INTEGER NOT NULL, t1 INTEGER NOT NULL, n INTEGER NOT NULL, data TEXT NOT NULL)');
      this.sql.exec('CREATE INDEX IF NOT EXISTS chunks_coin_t ON chunks (coin, t1)');
      // the ids of the last 10 min: a restart does not write those trades twice
      const since = Date.now() - 10 * 60e3;
      // per coin, through the (coin, t1) index: "t1 >= ?" alone scanned the whole table on every restart - millions of
      // Durable Object rows_read a day once the long-kept coins had grown (the free plan: 5 M a day)
      // the same look fills the memory of the last MEM_MS (a few hundred rows a coin, once per restart)
      const memSince = Date.now() - MEM_MS;
      for (const coin of this.coins) {
        const m = [];
        for (const r of this.sql.exec('SELECT data FROM chunks WHERE coin = ? AND t1 >= ? ORDER BY t0', coin, memSince)) {
          let s = this.seen.get(coin);
          if (!s) this.seen.set(coin, s = new Set());
          for (const x of parseChunk(r.data)) { if (x.t >= since && x.tid) s.add(x.tid); if (x.t >= memSince) m.push(x); }
        }
        m.sort((a, b) => a.t - b.t);
        this.mem.set(coin, m); this.memFrom.set(coin, memSince);
      }
      this.sql.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
      { const k = [...this.sql.exec("SELECT v FROM kv WHERE k = 'usage'")][0]; if (k) this.usage.load(k.v); }
      this.sql.exec('CREATE TABLE IF NOT EXISTS qflow (und TEXT NOT NULL, t INTEGER NOT NULL, cb REAL, cs REAL, pb REAL, ps REAL, PRIMARY KEY (und, t))');
      this.sql.exec('CREATE TABLE IF NOT EXISTS lflow (und TEXT NOT NULL, t INTEGER NOT NULL, cb REAL, cs REAL, pb REAL, ps REAL, PRIMARY KEY (und, t))');
      // the second way (the underlying's move taken off the option's price; MyTerminal compares both with the job)
      this.sql.exec('CREATE TABLE IF NOT EXISTS lflowd (und TEXT NOT NULL, t INTEGER NOT NULL, cb REAL, cs REAL, pb REAL, ps REAL, PRIMARY KEY (und, t))');
      this.sql.exec('CREATE TABLE IF NOT EXISTS lmove (und TEXT NOT NULL, t INTEGER NOT NULL, d REAL, PRIMARY KEY (und, t))');
      this.sql.exec('CREATE TABLE IF NOT EXISTS nflow (und TEXT NOT NULL, t INTEGER NOT NULL, spot REAL, cb REAL, cs REAL, pb REAL, ps REAL, cv REAL, pv REAL, n INTEGER, PRIMARY KEY (und, t))');
      // the daily comparison of the flow sources (stats.js), one row per NY day and ETF
      this.sql.exec('CREATE TABLE IF NOT EXISTS fstats (day TEXT NOT NULL, und TEXT NOT NULL, s TEXT NOT NULL, PRIMARY KEY (day, und))');
      for (const r of this.sql.exec("SELECT k, v FROM kv WHERE k IN ('alpaca', 'nfstate')")) {
        try { if (r.k === 'alpaca') this.nfKeys = JSON.parse(r.v); else this.nfs.st = JSON.parse(r.v); } catch { /* fresh */ }
      }
      const kv = [...this.sql.exec("SELECT v FROM kv WHERE k = 'spicy'")][0];
      try { this.spCfg.spicy = kv ? JSON.parse(kv.v) : {}; } catch { this.spCfg.spicy = {}; }
      // (Dec 2026) an alarm left in the past counts as none: after a day over the free rows the alarm's retries gave up,
      // the stale time stayed set and the recorder stood still (the cron's kick saw an alarm and did nothing)
      { const a = await ctx.storage.getAlarm(); if (!a || a < Date.now() - 60e3) await ctx.storage.setAlarm(Date.now() + 1000); }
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
        ws.addEventListener('close', (ev) => { this.err('socket'); this.st.lastError = `${new Date().toISOString()} closed ${ev.code} ${ev.reason || ''}`; if (this.ws === ws) this.ws = null; });
        ws.addEventListener('error', (ev) => { this.err('socket'); this.st.lastError = `${new Date().toISOString()} error ${ev.message || ''}`; if (this.ws === ws) this.ws = null; });
        for (const coin of this.coins) ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'trades', coin } }));
      } catch (e) {
        this.err('socket'); this.st.lastError = `${new Date().toISOString()} ${e.message}`;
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
      this.memAdd(coin, list);
    }
    this.buf.clear();
  }
  memAdd(coin, list) {
    let m = this.mem.get(coin);
    if (!m) { this.mem.set(coin, m = []); this.memFrom.set(coin, Date.now()); }
    for (const x of list) m.push(x);
    m.sort((a, b) => a.t - b.t);
    const cut = Date.now() - MEM_MS;
    let i = 0; while (i < m.length && m[i].t < cut) i++;
    if (i) m.splice(0, i);
    if ((this.memFrom.get(coin) || 0) < cut) this.memFrom.set(coin, cut);
  }
  // the day's rows read against the free plan, 0..1 (now, the cursors so far counted)
  budget() { this.usage.flush(); return this.usage.read / FREE_READ; }
  err(kind) { this.errs[kind] = (this.errs[kind] || 0) + 1; }
  refuse(why) { this.err('refused'); return json({ error: 'budget', why: `the recorder saves its free daily rows read (${Math.round(this.budget() * 100)} % used): ${why}; again after 00:00 UTC` }, 429); }

  async alarm() {
    const now = Date.now();
    this.st.alarms++;
    const live = usSession(now) && this.sp.signedIn();
    try {
      // the trades: a row per coin every 30 s, also when the alarm comes every 10 s (the live flow in the session)
      if (!live || now - this.lastFlush >= TICK_MS - 1000) { this.flush(); this.lastFlush = now; }
      if (live && !this.sps.busy) this.ctx.waitUntil(this.spRound(now));
      // QuantWheel: every 30 s in the session, its finished minutes written once
      if (QW_ON && usSession(now) && this.qw.S && now - this.qw.S.last >= 29e3) this.ctx.waitUntil(this.qw.round(this.unds, now).then(() => {
        for (const [und, b] of this.qw.toWrite()) { this.sql.exec('INSERT OR REPLACE INTO qflow (und, t, cb, cs, pb, ps) VALUES (?, ?, ?, ?, ?, ?)', und, b.t, b.cb, b.cs, b.pb, b.ps); this.fsAdd('qw', und, b); }
      }).catch((e) => { this.err('quantwheel'); this.qw.S.err = e.message; }));
      if (!this.ws || now - this.st.lastMsg > QUIET_MS) this.connect();
      else { try { this.ws.send('{"method":"ping"}'); } catch { this.connect(); } }
      if (now - this.lastNr >= 55e3) { this.lastNr = now; this.ctx.waitUntil(this.sendNr(now)); }
      // (2027-01-02) once an hour: the last hour of every coin against Hyperliquid's 1-minute candles (RecorderCheck)
      if (now - (this.lastCheck || 0) >= 3600e3) { this.lastCheck = now; this.ctx.waitUntil(this.recCheck(now).catch((e) => { this.err('check'); this.st.checkErr = e.message; })); }
      // the day's comparison of the flow sources once its session is over (16:45 NY, Mon-Fri)
      { const l = now + nyOffsetMs(now), d = new Date(l), m = d.getUTCHours() * 60 + d.getUTCMinutes(), day = d.toISOString().slice(0, 10);
        if (d.getUTCDay() >= 1 && d.getUTCDay() <= 5 && m >= 16 * 60 + 45 && this.statsDone !== day) { this.statsDone = day; try { this.statsRun(day); } catch (e) { this.err('stats'); this.st.statsErr = e.message; } } }
      // the days before the comparison was added: once, a few per alarm (the trades of 120 days may be there)
      if (this.statsBack == null) {
        const have = new Set([...this.sql.exec('SELECT DISTINCT day FROM fstats')].map(r => r.day)), list = [];
        for (let i = 1; i <= 120; i++) { const l = new Date(now + nyOffsetMs(now) - i * 86400e3); if (l.getUTCDay() >= 1 && l.getUTCDay() <= 5 && !have.has(l.toISOString().slice(0, 10))) list.push(l.toISOString().slice(0, 10)); }
        this.statsBack = have.size ? [] : list;
      }
      // (2027-01-01) the flow signal test over the days already recorded: once (kv 'ftest1'), two days per alarm
      if (this.ftBack == null) {
        const done = [...this.sql.exec("SELECT v FROM kv WHERE k = 'ftest1'")].length > 0, list = [];
        if (!done) { for (let i = 1; i <= 120; i++) { const l = new Date(now + nyOffsetMs(now) - i * 86400e3); if (l.getUTCDay() >= 1 && l.getUTCDay() <= 5) list.push(l.toISOString().slice(0, 10)); } this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES ('ftest1', '1')"); }
        this.ftBack = list;
      }
      for (let k = 0; k < 2 && this.ftBack.length && (this.nrq || []).length < 600; k++) { const dd = this.ftBack.shift(); try { this.ftestRun(dd); } catch (e) { this.err('ftest'); } }
      for (let k = 0; k < 2 && this.statsBack.length; k++) { const dd = this.statsBack.shift(); try { this.statsRun(dd); } catch (e) { this.err('stats'); this.st.statsErr = e.message; } }
      if (now - this.lastPrune > 3600e3) { this.prune(now); this.pruneFlow(now); this.lastPrune = now; }
      // once a day: QuantWheel's minutes kept as long as the live flow (the oldest day goes, the last 120 days stay),
      // per ETF so only the rows that go are read (the key is (und, t)); the source comparison kept 400 days
      if (now - (this.lastQPrune || 0) > 86400e3) {
        const cut = Math.floor((now - LF_KEEP) / 1000);
        for (const und of new Set([...this.unds, ...this.qw.S.bars.keys()])) this.sql.exec('DELETE FROM qflow WHERE und = ? AND t < ?', und, cut);
        this.sql.exec('DELETE FROM fstats WHERE day < ?', new Date(now - NF_KEEP).toISOString().slice(0, 10));
        this.lastQPrune = now;
      }
    } catch (e) {
      this.err(/Exceeded allowed rows/i.test(e.message || '') ? 'rowsLimit' : 'alarm'); throw e;
    } finally {
      await this.ctx.storage.setAlarm(now + (live ? SP_FAST : TICK_MS));
    }
  }

  // one round of the live flow: the ETFs due now (watched by an app: every 10 s, the rest every 30 s); a failure
  // (429 too many requests or any other) doubles the pause for 5 min, a minute at most
  async spRound(now) {
    const S = this.sps;
    if (now >= S.slowTill) S.mult = 1;
    const due = this.unds.filter(u => now - (S.last[u] || 0) >= Math.min(60e3, ((now - (S.watch[u] || 0) < SP_WATCH) ? SP_FAST : SP_SLOW) * S.mult) - 1000);
    if (!due.length) return;
    S.busy = true;
    try {
      // the ETFs side by side (one after another a round took most of a minute); one failing does not stop the others
      const res = await Promise.allSettled(due.map(und => this.lf.poll(und).then(r => ({ und, r }))));
      const since = Math.floor((Date.now() - 3 * 60e3) / 1000);   // the minutes that can still change: the last three
      let bad = null;
      for (const x of res) {
        if (x.status !== 'fulfilled') { bad = bad || x.reason; continue; }
        const { und, r } = x.value;
        S.last[und] = Date.now();
        for (const b of r.buckets) if (b.t >= since) { this.sql.exec('INSERT OR REPLACE INTO lflow (und, t, cb, cs, pb, ps) VALUES (?, ?, ?, ?, ?, ?)', und, b.t, b.cb, b.cs, b.pb, b.ps); this.fsAdd('sp', und, b); }
        for (const b of r.bucketsD || []) if (b.t >= since) this.sql.exec('INSERT OR REPLACE INTO lflowd (und, t, cb, cs, pb, ps) VALUES (?, ?, ?, ?, ?, ?)', und, b.t, b.cb, b.cs, b.pb, b.ps);
        for (const m of r.moves || []) if (m.t >= since) this.sql.exec('INSERT OR REPLACE INTO lmove (und, t, d) VALUES (?, ?, ?)', und, m.t, m.d);
      }
      if (bad) throw bad;
      S.polls++; S.lastOk = Date.now(); S.err = '';
    } catch (e) {
      S.fails++; this.err('spicytrade'); S.err = `${new Date().toISOString()} ${e.message || e}`;
      S.mult = Math.min(6, (S.mult || 1) * 2); S.slowTill = Date.now() + 5 * 60e3;
      console.log(JSON.stringify({ level: 'warn', msg: 'spicytrade: ' + (e.message || e) }));
    } finally { S.busy = false; }
  }

  // the short-kept coins after KEEP_HOURS; the long-kept ones while the database stays under DB_MAX_GB (then the
  // oldest day of them goes, a day at a time)
  prune(now) {
    for (const c of this.coins) if (!this.longCoins.has(c)) this.sql.exec('DELETE FROM chunks WHERE coin = ? AND t1 < ?', c, now - this.keepMs);
    for (let k = 0; k < 30; k++) {
      const size = this.dbSize(); if (!(size > this.dbMax)) break;
      const o = [...this.sql.exec('SELECT MIN(t0) AS t FROM chunks')][0]?.t; if (!o) break;
      this.sql.exec('DELETE FROM chunks WHERE t1 < ?', Math.min(o + 86400e3, now - this.keepMs));
    }
  }
  // (per ETF through the (und, t) key: "t < ?" alone read the four tables whole every hour, ~15 k rows an hour round the clock)
  pruneFlow(now) {
    const lc = Math.floor((now - LF_KEEP) / 1000), nc = Math.floor((now - NF_KEEP) / 1000);
    for (const und of new Set([...this.unds, ...Object.keys(this.sps?.watch || {})])) {
      for (const tb of ['lflow', 'lflowd', 'lmove']) this.sql.exec(`DELETE FROM ${tb} WHERE und = ? AND t < ?`, und, lc);
    }
    for (const und of new Set([...NF_UNDS, ...this.unds])) this.sql.exec('DELETE FROM nflow WHERE und = ? AND t < ?', und, nc);
  }
  dbSize() { try { return Number(this.ctx.storage.sql.databaseSize) || 0; } catch { return 0; } }

  nfDelay() { return Math.max(1, Number(this.env.NF_DELAY) || Number(this.nfKeys.delay) || NF_DELAY); }
  // one minute of the net flow (the cron asks every minute; a run still going is not doubled): every ETF from where it
  // stopped to the last whole minute the plan gives (now - delay), 9:30-16:15 New York on a weekday
  async nfRound() {
    const S = this.nfs;
    if (S.busy) return { busy: true };
    const now = Date.now(), nowS = Math.floor(now / 1000), off = nyOffsetMs(now) / 1000;
    const day = nyDayOf(nowS), dow = new Date(day * 86400e3).getUTCDay();
    if (dow === 0 || dow === 6) return { idle: 'weekend' };
    const openTs = day * 86400 - off + 570 * 60, closeTs = day * 86400 - off + 975 * 60;
    const end = Math.min(Math.floor((nowS - this.nfDelay()) / 60) * 60, closeTs);
    if (end <= openTs) return { idle: 'before the first whole minute' };
    const dayIso = new Date(day * 86400e3).toISOString().slice(0, 10);
    S.busy = true;
    try {
      const errs = [];
      for (const und of NF_UNDS) {
        const st = S.st[und] || {};
        if (st.end >= end) continue;
        try {
          const r = await this.nf.step(und, st, end, openTs, dayIso);
          for (const x of r.rows) { this.sql.exec('INSERT OR REPLACE INTO nflow (und, t, spot, cb, cs, pb, ps, cv, pv, n) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', und, x.t, x.spot, x.cb, x.cs, x.pb, x.ps, x.cv, x.pv, x.n); this.fsAdd('al', und, x); }
          S.st[und] = r.st; if (r.info) S.info[und] = r.info;
        } catch (e) { this.err('alpaca'); errs.push(`${und}: ${e.message || e}`); }   // this ETF waits for the next minute, the others go on
      }
      this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', 'nfstate', JSON.stringify(S.st));
      S.runs++;
      if (errs.length) { S.err = `${new Date().toISOString()} ${errs.join('; ')}`.slice(0, 400); console.log(JSON.stringify({ level: 'warn', msg: 'netflow: ' + S.err })); }
      else { S.err = ''; S.lastOk = Date.now(); }
      return { ok: !errs.length, end };
    } finally { S.busy = false; }
  }
  nfState() {
    const k = this.env.ALPACA_KEY_ID && this.env.ALPACA_SECRET ? 'env' : this.nfKeys.id ? 'app' : 'none';
    return { keys: k, delay: this.nfDelay(), err: this.nfs.err || null, lastOk: this.nfs.lastOk || null, runs: this.nfs.runs, end: Object.fromEntries(Object.entries(this.nfs.st).map(([u, x]) => [u, x.end || 0])), info: this.nfs.info };
  }

  spicyState() {
    const S = this.sps;
    return { signedIn: this.sp.signedIn(), session: usSession(Date.now()), lastOk: S.lastOk || null, err: S.err || null, polls: S.polls, fails: S.fails, slower: Date.now() < S.slowTill ? S.mult : 1, watched: Object.keys(S.watch).filter(u => Date.now() - S.watch[u] < SP_WATCH) };
  }

  // the minute's state to New Relic; never breaks the recorder
  async sendNr(now) {
    const us = this.usage.take(now);
    if (now - this.usage.savedAt > 600e3) { this.usage.savedAt = now; this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', 'usage', this.usage.dump()); }
    const key = (this.env.NR_LICENSE_KEY || '').trim();
    if (!key) { this.st.nr = 'no NR_LICENSE_KEY'; return; }
    const region = (this.env.NR_REGION || '').trim().toUpperCase() || (key.toLowerCase().startsWith('eu') ? 'EU' : 'US');
    const host = region === 'EU' ? 'insights-collector.eu01.nr-data.net' : 'insights-collector.newrelic.com';
    const quiet = this.st.lastMsg ? Math.round((now - this.st.lastMsg) / 1000) : -1;
    const ts = Math.floor(now / 1000);
    const events = [{ eventType: 'FlowRecorder', timestamp: ts, ok: quiet >= 0 && quiet < 300 ? 1 : 0, open: this.ws ? 1 : 0, connects: this.st.connects, quietSec: quiet, upSec: Math.round((now - this.st.started) / 1000), alarms: this.st.alarms, lastError: this.st.lastError || '' }];
    const sp = this.spicyState();
    events.push({ eventType: 'FlowRecorderSpicy', timestamp: ts, signedIn: sp.signedIn ? 1 : 0, session: sp.session ? 1 : 0, ok: !sp.session || !sp.signedIn ? 1 : sp.lastOk && now - sp.lastOk < 120e3 ? 1 : 0, polls: sp.polls - this.sps.nrPolls, fails: sp.fails - this.sps.nrFails, slower: sp.slower, lastError: sp.err || '' });
    this.sps.nrPolls = sp.polls; this.sps.nrFails = sp.fails;
    for (const coin of this.coins) {
      const pc = this.st.perCoin[coin] || { trades: 0, last: 0 };
      const d = pc.trades - (this.nrPrev[coin] || 0);
      this.nrPrev[coin] = pc.trades;
      events.push({ eventType: 'FlowRecorderCoin', timestamp: ts, coin, trades: Math.max(0, d), lastTradeSec: pc.last ? Math.round((now - pc.last) / 1000) : -1 });
    }
    // the minute's Durable Object SQL use: the totals and the day against the free plan, then the queries that read most
    events.push({ eventType: 'FlowRecorderUsage', timestamp: ts, rowsRead: us.rowsRead, rowsWritten: us.rowsWritten, day: us.day,
      dayRowsRead: us.dayRowsRead, dayRowsWritten: us.dayRowsWritten, dayReadPct: us.dayReadPct, dayWritePct: us.dayWritePct,
      dbMB: Math.round(this.dbSize() / 1e5) / 10, dbPct: this.dbMax ? Math.round(this.dbSize() / this.dbMax * 1000) / 10 : null, ...this.burn(us, now) });   // the storage too (the size budget)
    for (const x of us.per.slice(0, 10)) events.push({ eventType: 'FlowRecorderQuery', timestamp: ts, ...x });
    // (MyTerminal 0.99.512) the flow sources side by side, minute by minute (FlowSourceMinute: a Spicytrade minute once it is
    // over - it is rewritten by each look until then; QuantWheel's and Alpaca's come finished), and the daily comparison
    // (FlowSourceAgree / FlowSourcePred, after the close) - in New Relic instead of the app's log
    let nfs = 0;
    for (const [k, x] of this.fsm) {
      if (x.src === 'sp' && x.t * 1000 > now - 120e3) continue;
      if (nfs++ >= 400) break;
      events.push({ eventType: 'FlowSourceMinute', timestamp: x.t * 1000, src: x.src, und: x.und, net: x.net, prem: x.prem, callNet: x.cn, putNet: x.pn });
      this.fsm.delete(k);
    }
    events.push(...this.nrq.splice(0, 300));
    // errors by kind since the last send, one event a minute (all kinds, zeros too, so the chart has its baseline)
    { const e = this.errs; this.errs = {}; const kinds = ['refused', 'socket', 'spicytrade', 'quantwheel', 'alpaca', 'stats', 'alarm', 'rowsLimit'];
      events.push({ eventType: 'FlowRecorderErrors', timestamp: ts, total: kinds.reduce((a, k) => a + (e[k] || 0), 0), ...Object.fromEntries(kinds.map(k => [k, e[k] || 0])) }); }
    try {
      const r = await fetch(`https://${host}/v1/accounts/events`, { method: 'POST', headers: { 'content-type': 'application/json', 'Api-Key': key }, body: JSON.stringify(events) });
      this.st.nr = `${new Date(now).toISOString()} ${region} HTTP ${r.status}${r.ok ? '' : ' ' + (await r.text()).slice(0, 200)}`;
      if (!r.ok) console.log(JSON.stringify({ level: 'warn', msg: `New Relic HTTP ${r.status}` }));
    } catch (e) {
      this.st.nr = `${new Date(now).toISOString()} ${e.message}`;
      console.log(JSON.stringify({ level: 'warn', msg: 'New Relic: ' + e.message }));
    }
  }

  // how fast the free day goes: rows read / written an hour (over the last hour of minutes) and where the day would end
  // at that pace (% of the free limit at 00:00 UTC)
  burn(us, now) {
    const r = this.rr || (this.rr = []);
    r.push([now, us.rowsRead || 0, us.rowsWritten || 0]); while (r.length && now - r[0][0] > 3600e3) r.shift();
    const span = Math.max(60e3, now - r[0][0] + 60e3), rd = r.reduce((a, x) => a + x[1], 0) / span * 3600e3, wr = r.reduce((a, x) => a + x[2], 0) / span * 3600e3;
    const left = (86400e3 - (now % 86400e3)) / 3600e3;
    return { readPerHour: Math.round(rd), writePerHour: Math.round(wr), readPctPerHour: Math.round(rd / 5e6 * 1000) / 10, writePctPerHour: Math.round(wr / 1e5 * 1000) / 10,
      readEndPct: Math.round(((us.dayRowsRead || 0) + rd * left) / 5e6 * 1000) / 10, writeEndPct: Math.round(((us.dayRowsWritten || 0) + wr * left) / 1e5 * 1000) / 10 };
  }

  // a minute of one flow source for New Relic (net: calls bought - sold minus puts bought - sold, money)
  fsAdd(src, und, b) {
    const m = this.fsm || (this.fsm = new Map());
    if (m.size > 5000) return;   // New Relic away for long: not without end
    const cn = (b.cb || 0) - (b.cs || 0), pn = (b.pb || 0) - (b.ps || 0);
    m.set(src + '|' + und + '|' + b.t, { src, und, t: b.t, cn, pn, net: cn - pn, prem: (b.cb || 0) + (b.cs || 0) + (b.pb || 0) + (b.ps || 0) });
  }

  // the flow sources of one NY day ('YYYY-MM-DD') compared per ETF (stats.js); kept in fstats
  statsRun(day) {
    const day0 = Math.floor(nyDayStart(Date.parse(day + 'T17:00:00Z')) / 1000), a = day0 * 1000, b = (day0 + 86400) * 1000, out = {};
    for (const und of this.unds) {
      const coin = HL_OF[und], hl = [];
      if (coin) for (const r of this.sql.exec('SELECT data FROM chunks WHERE coin = ? AND t1 >= ? AND t1 < ? AND t0 < ? ORDER BY t0', coin, a, b + CHUNK_MAX, b)) for (const x of parseChunk(r.data)) if (x.t >= a && x.t < b) hl.push(x);
      const sp = [...this.sql.exec('SELECT t, cb, cs, pb, ps FROM lflow WHERE und = ? AND t >= ? AND t < ?', und, day0, day0 + 86400)];
      const al = [...this.sql.exec('SELECT t, spot, cb, cs, pb, ps FROM nflow WHERE und = ? AND t >= ? AND t < ?', und, day0, day0 + 86400)];
      const qw = [...this.sql.exec('SELECT t, cb, cs, pb, ps FROM qflow WHERE und = ? AND t >= ? AND t < ?', und, day0, day0 + 86400)];
      const st = dayStats({ hl, sp, al, qw }, day0);
      if (!st.n.hl && !st.n.sp && !st.n.al && !st.n.qw) continue;
      this.sql.exec('INSERT OR REPLACE INTO fstats (day, und, s) VALUES (?, ?, ?)', day, und, JSON.stringify(st));
      out[und] = st;
      const nm = { hl: 'Hyperliquid', sp: 'Spicytrade', al: 'Alpaca', qw: 'QuantWheel' }, q = this.nrq || (this.nrq = []);
      if (q.length < 1000) {
        for (const [pair, v] of Object.entries(st.agree)) {
          const [a, b] = pair.split('_');
          q.push({ eventType: 'FlowSourceAgree', day, und, pair: nm[a] + ' / ' + nm[b], m1Pct: v.m1.n ? Math.round(v.m1.same / v.m1.n * 1000) / 10 : null, m5Pct: v.m5.n ? Math.round(v.m5.same / v.m5.n * 1000) / 10 : null, minutes: v.m1.n });
        }
        for (const [src, v] of Object.entries(st.pred)) q.push({ eventType: 'FlowSourcePred', day, und, src: nm[src], h15Pct: v.h15.n ? Math.round(v.h15.hit / v.h15.n * 1000) / 10 : null, h30Pct: v.h30.n ? Math.round(v.h30.hit / v.h30.n * 1000) / 10 : null, h30Bp: v.h30.n ? +(v.h30.bp / v.h30.n).toFixed(2) : null, n: v.h30.n });   // (2027-01-01) the mean per check (was the day's sum)
      }
    }
    this.ftestRun(day);
    return out;
  }

  // (2027-01-02) is the recording complete: the hour that ended 10 min ago, from memory (no rows read), against the
  // venue's own candles; a coin whose memory starts later (a restart) is skipped this time
  async recCheck(now) {
    const end = Math.floor((now - 10 * 60e3) / 60000) * 60000, from = end - 3600e3, q = this.nrq || (this.nrq = []);
    for (const coin of this.coins) {
      if (!this.memFrom.has(coin) || this.memFrom.get(coin) > from) continue;
      const trades = (this.mem.get(coin) || []).concat(this.buf.get(coin) || []);
      const r = await fetch('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: '1m', startTime: from, endTime: end - 1 } }) });
      if (!r.ok) { this.err('check'); continue; }
      const candles = await r.json();
      if (!Array.isArray(candles) || !candles.length) continue;
      const c = compareMinutes(trades, candles, from, end);
      if (c.minutes) q.push({ eventType: 'RecorderCheck', coin, from: Math.floor(from / 1000), ...c, worstAt: Math.floor(c.worstAt / 1000) });
    }
  }

  // (2027-01-01) the Alpaca flow signal test of one NY day (flowtest.js) -> New Relic FlowSignalTest events
  ftestRun(day) {
    const day0 = Math.floor(nyDayStart(Date.parse(day + 'T17:00:00Z')) / 1000), q = this.nrq || (this.nrq = []);
    for (const und of NF_UNDS) {
      const rows = [...this.sql.exec('SELECT t, spot, cb, cs, pb, ps, cv, pv FROM nflow WHERE und = ? AND t >= ? AND t < ?', und, day0, day0 + 86400)];
      if (rows.length < 60) continue;
      for (const x of flowTestDay(rows, day0)) if (q.length < 1000) q.push({ eventType: 'FlowSignalTest', day, und, variant: x.v, win: x.win, h: x.h, n: x.n, hit: x.hit, pct: Math.round(x.hit / x.n * 1000) / 10, bp: x.bp });
    }
  }

  async fetch(req) {
    const u = new URL(req.url);
    if ((u.pathname === '/stats' || u.pathname === '/stats/run') && this.budget() > BUDGET_SOFT) return this.refuse('the flow source statistics');
    if (u.pathname === '/stats') {
      const days = Math.max(1, Math.min(400, Number(u.searchParams.get('days')) || 30));
      const rows = [...this.sql.exec('SELECT day, und, s FROM fstats ORDER BY day DESC')].map(r => ({ day: r.day, und: r.und, s: JSON.parse(r.s) }));
      const dl = [...new Set(rows.map(r => r.day))].slice(0, days), sel = rows.filter(r => dl.includes(r.day));
      return json({ days: dl, sum: sumStats(sel), rows: u.searchParams.get('rows') ? sel : undefined });
    }
    if (u.pathname === '/stats/run') {   // a past day again (or the days back: &back=N), e.g. right after this was added
      const back = Math.max(0, Math.min(150, Number(u.searchParams.get('back')) || 0)), done = {};
      const days = u.searchParams.get('day') ? [u.searchParams.get('day')] : [];
      for (let i = 1; i <= back; i++) { const l = new Date(Date.now() + nyOffsetMs(Date.now()) - i * 86400e3); if (l.getUTCDay() >= 1 && l.getUTCDay() <= 5) days.push(l.toISOString().slice(0, 10)); }
      for (const d of days) { if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue; done[d] = Object.keys(this.statsRun(d)); }
      return json({ ok: true, done });
    }
    if (u.pathname === '/kick') {
      { const a = await this.ctx.storage.getAlarm(); if (!a || a < Date.now() - 60e3) await this.ctx.storage.setAlarm(Date.now() + 1000); }   // a stale alarm in the past re-armed too
      return json({ ok: true });
    }
    if (u.pathname === '/health') {
      const quiet = this.st.lastMsg ? Date.now() - this.st.lastMsg : null;
      // (the per-coin count scans the whole trades table: once a day, kept in kv so a restart does not count again -
      // hourly and after every restart it was a big part of the free plan's 5 M rows_read a day)
      if (!this.hRows) { try { const k = [...this.sql.exec("SELECT v FROM kv WHERE k = 'hrows'")][0]; if (k) this.hRows = JSON.parse(k.v); } catch (e) { /* none yet */ } }
      if (!this.hRows || (Date.now() - this.hRows.at > 24 * 3600e3 && this.budget() < BUDGET_SOFT)) {
        this.hRows = { at: Date.now(), rows: [...this.sql.exec('SELECT coin, COUNT(*) AS rows, SUM(n) AS trades, MIN(t0) AS oldest FROM chunks GROUP BY coin')] };
        this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', 'hrows', JSON.stringify(this.hRows));
      }
      const rows = this.hRows.rows;
      const ok = quiet != null && quiet < 5 * 60e3;
      this.usage.flush();
      const usage = { day: this.usage.day, rowsRead: this.usage.read, readPct: Math.round(this.usage.read / 5e3) / 10, rowsWritten: this.usage.written, writePct: Math.round(this.usage.written / 1e2) / 10 };
      return json({ ok, usage, quantwheel: this.qw.state(), dbMB: Math.round(this.dbSize() / 1e6), dbMaxMB: Math.round(this.dbMax / 1e6), longCoins: [...this.longCoins], spicy: this.spicyState(), netflow: this.nfState(), socket: { open: !!this.ws, connects: this.st.connects, quietSec: quiet != null ? Math.round(quiet / 1000) : null, lastError: this.st.lastError || null }, upSec: Math.round((Date.now() - this.st.started) / 1000), alarms: this.st.alarms, newRelic: this.st.nr || 'not sent yet', fstats: { days: [...this.sql.exec('SELECT COUNT(DISTINCT day) AS n FROM fstats')][0]?.n || 0, pending: this.statsBack ? this.statsBack.length : null, err: this.st.statsErr || null }, nextAlarm: await this.ctx.storage.getAlarm(), coins: this.st.perCoin, stored: rows }, ok ? 200 : 503);
    }
    if (u.pathname === '/liveflow') {
      // QuantWheel first, for the subscriber only (x-user: the signed-in email the worker in front checked)
      { const und = String(u.searchParams.get('und') || '').toUpperCase(), user = req.headers.get('x-user') || '';
        if (this.qw.fresh(und) && qwAllowed(this.env, user)) {
          const from = Math.floor((Number(u.searchParams.get('from')) || nyDayStart(Date.now())) / 1000), since = Math.floor(Number(u.searchParams.get('since')) || 0), f2 = since > from ? since : from;
          this.sps.watch[und] = Date.now();
          return json({ signedIn: true, src: 'qw', err: null, at: this.qw.S.at[und], day0: from, part: f2 > from, since: f2, b: this.qw.since(und, f2), bd: [], mv: [] });
        } }
      if (this.budget() > BUDGET_HARD && !Number(u.searchParams.get('since'))) return this.refuse('the whole day of the live flow (only since= now)');
      const und = String(u.searchParams.get('und') || '').toUpperCase();
      if (!this.unds.includes(und)) return json({ error: 'unknown und', unds: this.unds }, 404);
      this.sps.watch[und] = Date.now();
      const from = Math.floor((Number(u.searchParams.get('from')) || nyDayStart(Date.now())) / 1000);
      const to = Math.floor((Number(u.searchParams.get('to')) || Date.now() + 86400e3) / 1000);   // (a past range: the tester)
      // since (s): only the rows from then on - an app polling every 10 s read the whole day's rows of three tables
      // each time, past the free 5M rows read a day; the app merges them into what it has (part: true)
      const since = Math.floor(Number(u.searchParams.get('since')) || 0), f2 = since > from ? since : from;
      const b = [...this.sql.exec('SELECT t, cb, cs, pb, ps FROM lflow WHERE und = ? AND t >= ? AND t < ? ORDER BY t', und, f2, to)];
      const bd = [...this.sql.exec('SELECT t, cb, cs, pb, ps FROM lflowd WHERE und = ? AND t >= ? AND t < ? ORDER BY t', und, f2, to)];
      const mv = [...this.sql.exec('SELECT t, d FROM lmove WHERE und = ? AND t >= ? AND t < ? ORDER BY t', und, f2, to)];
      const sp = this.spicyState();
      return json({ signedIn: sp.signedIn, err: sp.err, at: sp.lastOk, day0: from, part: f2 > from, since: f2, b, bd, mv });
    }
    if (u.pathname === '/nftick' && this.budget() > BUDGET_HARD) return json({ skipped: 'budget' });
    if (u.pathname === '/nftick') { const r = await this.nfRound().catch(e => ({ error: e.message })); return json(r); }
    if (u.pathname === '/netflow') {
      if (this.budget() > BUDGET_SOFT) return this.refuse('the net flow history');
      const now = Date.now(), from = Math.floor((Number(u.searchParams.get('from')) || now - 6 * 86400e3) / 1000), to = Math.floor((Number(u.searchParams.get('to')) || now + 86400e3) / 1000);
      // (per ETF through the (und, t) key: "t >= ?" alone scanned the whole table on every call - the apps' top-up every
      // 50 s read the 400 days each time)
      const rows = [...new Set([...NF_UNDS, ...this.unds])].flatMap(und => [...this.sql.exec('SELECT und, t, spot, cb, cs, pb, ps, cv, pv, n FROM nflow WHERE und = ? AND t >= ? AND t < ?', und, from, to)])
        .sort((x, y) => x.t - y.t || (x.und < y.und ? -1 : x.und > y.und ? 1 : 0));
      return new Response(csvOfRows(rows), { headers: { 'content-type': 'text/csv', ...cors } });
    }
    if (u.pathname === '/netflow/state') return json(this.nfState());
    if (u.pathname === '/alpaca/keys') {
      let b = {}; try { b = await req.json(); } catch { /* empty */ }
      const id = String(b.id || '').trim(), secret = String(b.secret || '').trim();
      const keep = id ? { id, secret } : (b.keepKeys && this.nfKeys.id ? { id: this.nfKeys.id, secret: this.nfKeys.secret } : {});
      this.nfKeys = { ...keep, ...(Number(b.delay) > 0 ? { delay: Math.round(Number(b.delay)) } : {}) };
      this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', 'alpaca', JSON.stringify(this.nfKeys));
      this.nfs.err = '';
      return json({ ok: true, state: this.nfState() });
    }
    if (u.pathname === '/spicy/login') {
      try { return json({ url: await this.sp.loginUrl(u.searchParams.get('redirect') || '') }); } catch (e) { return json({ error: e.message || String(e) }, 400); }
    }
    if (u.pathname === '/spicy/finish') {
      try { await this.sp.finish(u.searchParams.get('u') || ''); this.sps.err = ''; return json({ ok: true }); } catch (e) { return json({ error: e.message || String(e) }, 400); }
    }
    if (u.pathname === '/spicy/out') { this.sp.signOut(); return json({ ok: true }); }
    if (u.pathname === '/trades') {
      const coin = u.searchParams.get('coin') || '';
      if (!this.coins.includes(coin)) return json({ error: 'unknown coin', coins: this.coins }, 404);
      const now = Date.now(), to = Math.min(Number(u.searchParams.get('to')) || now, now);
      const from = Math.max(Number(u.searchParams.get('from')) || to - 24 * 3600e3, to - MAX_SPAN);
      // inside the memory: no rows read, nothing written early (the trades not written yet come from the buffer)
      if (this.memFrom.has(coin) && from >= this.memFrom.get(coin)) {
        const out = (this.mem.get(coin) || []).concat(this.buf.get(coin) || []).filter(x => x.t >= from && x.t < to);
        out.sort((a, b) => a.t - b.t);
        return new Response(csvOf(out), { headers: { 'content-type': 'text/csv', 'x-from': 'memory', ...cors } });
      }
      if (this.budget() > BUDGET_SOFT) return this.refuse('trades older than ' + Math.round(MEM_MS / 3600e3) + ' h');
      this.flush();
      const out = [];
      // (the index range bounded at both ends: "t0 < to" is no part of the (coin, t1) index, so a past day read every row
      // from that day to now - the trades archive's backfill read 3.4 M rows in one minute. A chunk is half a minute of
      // trades, so no chunk that starts before "to" ends 10 min after it)
      for (const r of this.sql.exec('SELECT data FROM chunks WHERE coin = ? AND t1 >= ? AND t1 < ? AND t0 < ? ORDER BY t0', coin, from, to + CHUNK_MAX, to)) {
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
    // the recorder out (the free plan's daily limit hit, a restart): a plain 503 with the reason, not Cloudflare's 1101
    const fw = (path, init) => rec(env).fetch(path, init).catch((e) => json({ error: 'recorder unavailable', why: String((e && e.message) || e) }, 503));
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'GET' && !(req.method === 'POST' && u.pathname === '/alpaca/keys')) return json({ error: 'GET only' }, 405);
    if (u.pathname === '/health') return fw('https://rec/health');
    const h = req.headers.get('authorization') || '';
    const got = h.startsWith('Bearer ') ? h.slice(7) : (u.searchParams.get('token') || '');
    const want = String(env.TOKEN || '').trim();
    if (!got) return json({ error: 'token', why: 'no token in the request' }, 401);
    // the app's Google sign-in (a Firebase ID token): nothing shared built into the app; the old TOKEN still works
    let user = '';
    if (looksJwt(got.trim())) {
      try { user = (await verifyFirebase(got.trim(), env)).email || ''; }
      catch (e) { return json({ error: 'token', why: 'sign-in: ' + e.message }, 401); }
    } else {
      if (!want) return json({ error: 'token', why: 'TOKEN is not set on this worker (npx wrangler secret put TOKEN)' }, 401);
      if (!sameToken(got.trim(), want)) return json({ error: 'token', why: `the token does not match (got ${got.trim().length} chars, the worker has ${want.length})` }, 401);   // trimmed: a pasted secret often ends in a newline
    }
    if (u.pathname === '/coins') return json(splitCoins(env.COINS));
    if (u.pathname === '/trades') return fw('https://rec/trades' + u.search);
    if (u.pathname === '/liveflow') return fw('https://rec/liveflow' + u.search, { headers: { 'x-user': user } });
    if (u.pathname.startsWith('/spicy/')) return fw('https://rec' + u.pathname + u.search);
    if (u.pathname === '/netflow' || u.pathname === '/netflow/state') return fw('https://rec' + u.pathname + u.search);
    if (u.pathname === '/stats' || u.pathname === '/stats/run') return fw('https://rec' + u.pathname + u.search);
    if (u.pathname === '/alpaca/keys') return fw('https://rec/alpaca/keys', { method: 'POST', body: await req.text(), headers: { 'content-type': 'application/json' } });
    return json({ error: 'not found' }, 404);
  },
  // every minute: wake the recorder up if it was restarted (its alarm keeps it going from there)
  async scheduled(_ev, env, ctx) {
    ctx.waitUntil(rec(env).fetch('https://rec/kick').catch(() => {}));
    // the options net flow: a minute's run in its own request (its own subrequest budget)
    const now = Date.now();   // (to 16:40: the free plan's last minutes come 15 min after the 16:15 close)
    if (usSession(now) || usSession(now - 20 * 60e3)) ctx.waitUntil(rec(env).fetch('https://rec/nftick').catch(() => {}));
  },
};
