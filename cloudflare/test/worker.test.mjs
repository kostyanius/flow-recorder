import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { chunkOf, parseChunk, csvOf, splitCoins } from '../src/lib.js';

const T0 = Date.parse('2026-12-09T19:00:00Z');

// a Durable Object context over node:sqlite
function fakeCtx(db = new DatabaseSync(':memory:')) {
  let alarm = null;
  const waits = [];
  return {
    db, waits,
    storage: {
      sql: { exec: (q, ...a) => { const st = db.prepare(q); return /^\s*(SELECT)/i.test(q) ? st.all(...a) : (st.run(...a), []); } },
      getAlarm: async () => alarm, setAlarm: async (t) => { alarm = t; },
    },
    blockConcurrencyWhile: (fn) => fn(),
    waitUntil: (p) => waits.push(p),
  };
}
class FakeWS {
  constructor() { this.sent = []; this.ls = {}; }
  accept() { this.accepted = true; }
  send(s) { this.sent.push(s); }
  close() { this.closed = true; }
  addEventListener(k, f) { this.ls[k] = f; }
  emit(o) { this.ls.message({ data: JSON.stringify(o) }); }
}

test('chunks', () => {
  const c = chunkOf([{ t: T0 + 5, px: 2, sz: 1, buy: false, tid: 'b' }, { t: T0, px: 1, sz: 1, buy: true, tid: 'a' }]);
  assert.equal(c.t0, T0); assert.equal(c.t1, T0 + 5); assert.equal(c.n, 2);
  assert.deepEqual(parseChunk(c.data).map(x => x.tid), ['b', 'a']);
  assert.equal(csvOf(parseChunk(c.data)), `${T0 + 5},2,1,0\n${T0},1,1,1`);
  assert.deepEqual(splitCoins(''), ['xyz:GOLD', 'xyz:SILVER', 'xyz:XYZ100', 'xyz:SP500', 'BTC', 'ETH']);
});

test('recorder: subscribes, writes once per tick without duplicates, serves trades, survives a restart', async () => {
  const { Recorder, default: worker } = await import('../src/worker.js');
  const ws = new FakeWS();
  globalThis.fetch = async () => ({ status: 101, webSocket: ws });
  const env = { COINS: 'xyz:GOLD', KEEP_HOURS: '48', TOKEN: 'secret' };
  const ctx = fakeCtx();
  const r = new Recorder(ctx, env);
  await r.alarm();                 // no socket yet: connects
  await Promise.all(ctx.waits);
  assert.ok(ws.accepted);
  assert.deepEqual(JSON.parse(ws.sent[0]), { method: 'subscribe', subscription: { type: 'trades', coin: 'xyz:GOLD' } });
  const now = Date.now();
  const tr = (tid, px) => ({ coin: 'xyz:GOLD', side: 'B', px: String(px), sz: '0.5', time: now - 1000, tid });
  ws.emit({ channel: 'trades', data: [tr(1, 3757.1), tr(2, 3757.2)] });
  ws.emit({ channel: 'trades', data: [tr(2, 3757.2)] });            // repeated after a resubscribe
  await r.alarm();                 // writes the half minute, pings
  assert.equal(ws.sent.at(-1), '{"method":"ping"}');
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM chunks').get().n, 1);
  const res = await r.fetch(new Request(`https://rec/trades?coin=xyz:GOLD&from=${now - 60e3}`));
  assert.equal((await res.text()).split('\n').length, 2);
  // a restart: the ids of the last 10 min are known again
  const r2 = new Recorder(fakeCtx(ctx.db), env);
  const ws2 = new FakeWS();
  globalThis.fetch = async () => ({ status: 101, webSocket: ws2 });
  await r2.alarm(); await Promise.all([]);
  await new Promise(s => setTimeout(s, 5));
  ws2.emit({ channel: 'trades', data: [tr(2, 3757.2), tr(3, 3757.3)] });
  await r2.alarm();
  assert.equal(ctx.db.prepare('SELECT SUM(n) AS n FROM chunks').get().n, 3);
  // New Relic: one status event + one per coin, to the EU collector
  let posted = null;
  globalThis.fetch = async (url, o) => { posted = { url, body: JSON.parse(o.body), key: o.headers['Api-Key'] }; return { ok: true, status: 202, text: async () => '' }; };
  r2.env.NR_LICENSE_KEY = 'eu01xxNRAL'; r2.env.NR_REGION = 'EU';
  await r2.sendNr(Date.now());
  assert.equal(posted.url, 'https://insights-collector.eu01.nr-data.net/v1/accounts/events');
  assert.deepEqual(posted.body.map(e => e.eventType), ['FlowRecorder', 'FlowRecorderSpicy', 'FlowRecorderCoin', 'FlowRecorderUsage', 'FlowRecorderErrors']);
  assert.equal(posted.body.find(e => e.eventType === 'FlowRecorderErrors').total, 0);   // (the errors by kind, every minute)
  assert.equal(posted.body[0].ok, 1); assert.equal(posted.body[2].trades, 2);
  assert.equal(posted.body[1].signedIn, 0); assert.equal(posted.body[1].ok, 1);   // not signed in: nothing to watch
  // the worker in front: the token
  const env2 = { ...env, REC: { idFromName: () => 'x', get: () => ({ fetch: (u) => r2.fetch(new Request(u)) }) } };
  assert.equal((await worker.fetch(new Request('https://w/trades?coin=xyz:GOLD'), env2)).status, 401);
  assert.equal((await worker.fetch(new Request('https://w/trades?coin=xyz:GOLD', { headers: { authorization: 'Bearer secret' } }), env2)).status, 200);
  assert.equal((await worker.fetch(new Request('https://w/health'), env2)).status, 200);
});

// the live options flow: signed in to Spicytrade, in the US session the recorder looks every 10 s at a watched ETF and
// serves its 1-min buckets; the sign-in goes through the recorder (its own token)
test('recorder: Spicytrade live flow - sign-in through it, looks, buckets served to the app', async () => {
  const { Recorder } = await import('../src/worker.js');
  const realNow = Date.now;
  let now = Date.parse('2026-12-21T15:00:05Z');   // a Monday, 10:00 New York
  Date.now = () => now;
  try {
    let vol = 100, mid = 1, regs = 0;
    globalThis.fetch = async (url, o = {}) => {
      const ok = (j, status = 200) => ({ ok: status < 300, status, headers: { get: () => null }, text: async () => typeof j === 'string' ? j : JSON.stringify(j) });
      if (typeof url === 'string' && url.includes('hyperliquid')) return { status: 101, webSocket: new FakeWS() };
      if (url.endsWith('/oauth2/register')) { regs++; return ok({ client_id: 'CID' }); }
      if (url.includes('/oauth2/authorize')) return ok({ url: '/sign-in?x=1' });
      if (url.endsWith('/oauth2/token')) return ok({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600 });
      assert.equal(o.headers.Origin, undefined);   // a server: no Origin (spicy.trade refuses any)
      const b = JSON.parse(o.body), a = b.params?.arguments || {};
      const res = (x) => ok('data: ' + JSON.stringify({ jsonrpc: '2.0', id: b.id, result: { structuredContent: x } }));
      if (b.params.name === 'read_options' && !a.expiry) return res({ expirationDates: ['2026-12-21'] });
      if (b.params.name === 'read_options') return res({ contracts: [{ expirationDate: '2026-12-21', optionType: 'C', strikePrice: 600, volume: vol, sharesPerContract: 100 }] });
      if (a.symbols) return res({ quotes: [{ mid: 600 }] });
      return res({ quotes: [{ symbol: 'QQQ   261221C00600000', mid }] });
    };
    const ctx = fakeCtx();
    const r = new Recorder(ctx, { COINS: 'xyz:GOLD', UNDS: 'QQQ,SPY' });
    // the sign-in: the app asks for the address, the browser comes back to the app, the app hands the address over
    const lg = await (await r.fetch(new Request('https://rec/spicy/login?redirect=' + encodeURIComponent('mytrading://spicy/callback')))).json();
    assert.equal(lg.url, 'https://spicy.trade/sign-in?x=1');
    const state = r.spCfg.spicy.pk.state;
    const fin = await r.fetch(new Request('https://rec/spicy/finish?u=' + encodeURIComponent(`mytrading://spicy/callback?code=C&state=${state}`)));
    assert.equal(fin.status, 200);
    assert.ok(r.sp.signedIn());
    assert.equal(JSON.parse(ctx.db.prepare("SELECT v FROM kv WHERE k = 'spicy'").get().v).refresh, 'RT');   // kept across restarts
    // an app watches QQQ: looks every 10 s; SPY not watched: once a minute
    await r.fetch(new Request('https://rec/liveflow?und=QQQ'));
    await r.alarm(); await Promise.all(ctx.waits.splice(0));   // the first look: a starting point
    now += 10e3; vol += 10; mid = 1.1;
    await r.alarm(); await Promise.all(ctx.waits.splice(0));
    const lf = await (await r.fetch(new Request('https://rec/liveflow?und=QQQ'))).json();
    assert.equal(lf.signedIn, true);
    assert.equal(lf.b.length, 1);
    assert.equal(lf.bd.length, 1);   // the second way kept beside
    assert.ok(Math.abs(lf.b[0].cb - 10 * 1.1 * 100) < 1e-6);
    assert.equal(new Date(lf.b[0].t * 1000).toISOString().slice(11, 16), '15:00');
    // only the rows from 'since' on (an app polling merges them): none after that minute, the minute itself again
    const t0 = lf.b[0].t;
    const lp = await (await r.fetch(new Request('https://rec/liveflow?und=QQQ&since=' + (t0 + 60)))).json();
    assert.equal(lp.part, true); assert.equal(lp.b.length, 0); assert.equal(lp.day0, lf.day0);
    const lq = await (await r.fetch(new Request('https://rec/liveflow?und=QQQ&since=' + t0))).json();
    assert.equal(lq.b.length, 1);
    const lo = await (await r.fetch(new Request('https://rec/liveflow?und=QQQ&since=' + (lf.day0 - 86400)))).json();   // since yesterday: the whole day
    assert.equal(lo.part, false); assert.equal(lo.b.length, 1);
    assert.equal(r.sps.last.SPY, Date.parse('2026-12-21T15:00:05Z'));   // SPY (not watched): every 30 s, not at 10 s
    assert.equal(await ctx.storage.getAlarm(), now + 10e3);              // the session: every 10 s
    const h = await (await r.fetch(new Request('https://rec/health'))).json();
    assert.equal(h.spicy.signedIn, true); assert.deepEqual(h.spicy.watched, ['QQQ']);
    // a failure: slower for 5 min
    globalThis.fetch = async (url) => (String(url).includes('hyperliquid') ? { status: 101, webSocket: new FakeWS() } : { status: 429, headers: { get: () => null }, text: async () => '{"error":"too many requests"}' });
    now += 10e3;
    await r.alarm(); await Promise.all(ctx.waits.splice(0));
    assert.equal(r.sps.mult, 2); assert.match(r.sps.err, /429/);
    // outside the session: back to 30 s
    now = Date.parse('2026-12-21T23:00:00Z');
    await r.alarm(); await Promise.all(ctx.waits.splice(0));
    assert.equal(await ctx.storage.getAlarm(), now + 30e3);
  } finally { Date.now = realNow; }
});

test('net flow: the tick rule per contract, single-leg only, 1-min buckets (as netflow.py)', async () => {
  const { sideAgg, csvOfRows } = await import('../src/netflow.js');
  const last = {};
  const C = 'QQQ261221C00600000', P = 'QQQ261221P00590000';
  const { agg, used } = sideAgg([
    { sym: C, t: 1000, p: 1.0, s: 1, c: '' },    // the first price of a contract: no side yet
    { sym: C, t: 1010, p: 1.1, s: 2, c: '' },    // up: bought
    { sym: C, t: 1015, p: 1.1, s: 1, c: '' },    // the same price: the side of the previous one
    { sym: P, t: 1030, p: 2.0, s: 1, c: '' },
    { sym: P, t: 1090, p: 1.9, s: 3, c: 'I' },   // down: sold (a single-leg condition)
    { sym: P, t: 1095, p: 1.5, s: 5, c: 'f' },   // multi-leg: left out
  ], last);
  assert.equal(used, 3);
  const b0 = agg.get(960), b1 = agg.get(1080);
  assert.ok(Math.abs(b0[0] - (1.1 * 2 * 100 + 1.1 * 1 * 100)) < 1e-9); assert.equal(b0[4], 3); assert.equal(b0[6], 2);
  assert.ok(Math.abs(b1[3] - 1.9 * 3 * 100) < 1e-9); assert.equal(b1[5], 3);
  assert.deepEqual(last[P], [1.9, -1]);
  assert.equal(csvOfRows([{ und: 'QQQ', t: 960, spot: 600, cb: 330, cs: 0, pb: 0, ps: 0, cv: 3, pv: 0, n: 2 }]),
    'utc,und,spot,call_buy,call_sell,put_buy,put_sell,call_vol,put_vol,trades\n1970-01-01 00:16,QQQ,600.00,330,0,0,0,3,0,2\n');
});

test('recorder: net flow - keys from the app, a run a minute behind the delay, served as netflow.csv', async () => {
  const { Recorder, default: worker } = await import('../src/worker.js');
  const realNow = Date.now;
  let now = Date.parse('2026-12-21T14:47:30Z');   // a Monday, 9:47:30 New York: the free plan has trades up to 9:32
  Date.now = () => now;
  try {
    const asked = [];
    globalThis.fetch = async (url, o = {}) => {
      const ok = (j) => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(j) });
      if (typeof url === 'string' && url.includes('hyperliquid')) return { status: 101, webSocket: new FakeWS() };
      asked.push(url);
      assert.equal(o.headers['APCA-API-KEY-ID'], 'KID');
      if (url.includes('/v2/stocks/')) return ok({ latestTrade: { p: 600 } });
      if (url.includes('/options/snapshots/')) return ok({ snapshots: { QQQ261221C00600000: {}, QQQ261221P00590000: {} } });
      if (url.includes('/options/trades')) {
        const q = new URL(url).searchParams;
        if (!q.get('symbols').startsWith('QQQ')) return ok({ trades: {} });
        return ok({ trades: { QQQ261221C00600000: [{ t: '2026-12-21T14:30:10Z', p: 1.0, s: 1, c: 'I' }, { t: '2026-12-21T14:31:20.5Z', p: 1.2, s: 2, c: 'I' }] } });
      }
      return ok({});
    };
    const ctx = fakeCtx();
    const r = new Recorder(ctx, { COINS: 'xyz:GOLD', UNDS: 'QQQ' });
    // no keys yet: nothing asked
    await r.nfRound();
    assert.match(r.nfs.err, /no Alpaca keys/);
    assert.equal(asked.length, 0);
    // the keys come from the app (a POST, never in a URL), kept across restarts
    const k = await (await r.fetch(new Request('https://rec/alpaca/keys', { method: 'POST', body: JSON.stringify({ id: 'KID', secret: 'SEC' }) }))).json();
    assert.equal(k.state.keys, 'app'); assert.equal(k.state.delay, 905);
    assert.equal(JSON.parse(ctx.db.prepare("SELECT v FROM kv WHERE k = 'alpaca'").get().v).id, 'KID');
    const rr = await r.nfRound();
    assert.equal(r.nfs.err, '', JSON.stringify(rr) + ' ' + asked.join(' '));
    assert.ok(asked.length, JSON.stringify(rr));
    const trq = new URL(asked.find(u => u.includes('/options/trades') && u.includes('QQQ'))).searchParams;
    assert.equal(trq.get('start'), '2026-12-21T14:30:00Z'); assert.equal(trq.get('end'), '2026-12-21T14:32:00Z');   // 9:47:30 - 15:05 -> 9:32
    const csv = await (await r.fetch(new Request('https://rec/netflow'))).text();
    const lines = csv.trim().split('\n');
    assert.equal(lines[0], 'utc,und,spot,call_buy,call_sell,put_buy,put_sell,call_vol,put_vol,trades');
    assert.ok(lines.includes('2026-12-21 14:31,QQQ,600.00,240,0,0,0,2,0,1'));
    assert.ok(lines.includes('2026-12-21 14:30,SPY,600.00,0,0,0,0,0,0,0'));
    // the next minute: only the new one
    now += 60e3; asked.length = 0;
    await r.nfRound();
    assert.equal(new URL(asked.find(u => u.includes('/options/trades'))).searchParams.get('start'), '2026-12-21T14:32:00Z');
    assert.ok(!asked.some(u => u.includes('/options/snapshots/')));   // the contract list kept 15 min
    // the state after a restart
    const r2 = new Recorder(ctx, { COINS: 'xyz:GOLD', UNDS: 'QQQ' });
    assert.equal(r2.nfs.st.QQQ.end, Date.parse('2026-12-21T14:33:00Z') / 1000);
    assert.equal(r2.nfState().keys, 'app');
    // the worker in front: POST only for the keys, with the token
    const env = { TOKEN: 'tok', REC: { idFromName: () => 1, get: () => ({ fetch: async (u, o) => new Response(JSON.stringify({ u, m: o?.method || 'GET' })) }) } };
    assert.equal((await worker.fetch(new Request('https://w/netflow', { method: 'POST' }), env)).status, 405);
    assert.equal((await worker.fetch(new Request('https://w/alpaca/keys', { method: 'POST', body: '{}' }), env)).status, 401);
    const fw = await (await worker.fetch(new Request('https://w/alpaca/keys', { method: 'POST', body: '{"id":"a"}', headers: { authorization: 'Bearer tok' } }), env)).json();
    assert.equal(fw.m, 'POST');
  } finally { Date.now = realNow; }
});

test('recorder: gold kept long, BTC after KEEP_HOURS; the oldest go above the size budget', async () => {
  const { Recorder } = await import('../src/worker.js');
  const ctx = fakeCtx();
  const r = new Recorder(ctx, { COINS: 'xyz:GOLD,BTC', KEEP_HOURS: '48' });
  const now = Date.parse('2026-12-21T15:00:00Z'), old = now - 10 * 86400e3;
  for (const coin of ['xyz:GOLD', 'BTC']) ctx.db.prepare('INSERT INTO chunks (coin, t0, t1, n, data) VALUES (?, ?, ?, ?, ?)').run(coin, old, old + 1, 1, `${old},1,1,1,a`);
  ctx.db.prepare('INSERT INTO chunks (coin, t0, t1, n, data) VALUES (?, ?, ?, ?, ?)').run('xyz:GOLD', now - 1000, now - 999, 1, `${now - 1000},1,1,1,b`);
  r.prune(now);
  const left = () => ctx.db.prepare('SELECT coin, t0 FROM chunks ORDER BY t0').all().map(x => x.coin + '@' + (x.t0 === old ? 'old' : 'new'));
  assert.deepEqual(left(), ['xyz:GOLD@old', 'xyz:GOLD@new']);
  let size = 5e9; r.dbSize = () => { const s = size; size -= 2e9; return s; };   // over the budget once
  r.prune(now);
  assert.deepEqual(left(), ['xyz:GOLD@new']);
});

// the last 2 h from memory (no rows read, nothing written early); older history refused past 70 % of the day's free
// rows read; the recorder out: a 503 with the reason instead of Cloudflare's 1101
test('recorder: recent trades from memory, the day budget, 503 when the recorder is out', async () => {
  const { Recorder, default: worker } = await import('../src/worker.js');
  const ws = new FakeWS();
  globalThis.fetch = async () => ({ status: 101, webSocket: ws });
  const env = { COINS: 'xyz:GOLD', KEEP_HOURS: '48', TOKEN: 'secret' };
  const ctx = fakeCtx();
  const r = new Recorder(ctx, env);
  await r.alarm(); await Promise.all(ctx.waits);
  const now = Date.now();
  ws.emit({ channel: 'trades', data: [{ coin: 'xyz:GOLD', side: 'B', px: '1', sz: '1', time: now - 1000, tid: 1 }] });
  await r.alarm();
  ws.emit({ channel: 'trades', data: [{ coin: 'xyz:GOLD', side: 'A', px: '2', sz: '1', time: now - 500, tid: 2 }] });   // not written yet
  const rows0 = ctx.db.prepare('SELECT COUNT(*) AS n FROM chunks').get().n;
  const res = await r.fetch(new Request(`https://rec/trades?coin=xyz:GOLD&from=${now - 60e3}`));
  assert.equal(res.headers.get('x-from'), 'memory');
  assert.equal((await res.text()).trim().split('\n').length, 2);                     // the written one + the buffered one
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM chunks').get().n, rows0);   // nothing written early
  r.usage.read = 0.8 * 5e6;                                                           // 80 % of the day used
  assert.equal((await r.fetch(new Request(`https://rec/trades?coin=xyz:GOLD&from=${now - 5 * 3600e3}`))).status, 429);
  assert.equal((await r.fetch(new Request(`https://rec/trades?coin=xyz:GOLD&from=${now - 60e3}`))).status, 200);   // memory still served
  const env2 = { ...env, REC: { idFromName: () => 'x', get: () => ({ fetch: async () => { throw new Error('Exceeded allowed rows read'); } }) } };
  const out = await worker.fetch(new Request('https://w/health'), env2);
  assert.equal(out.status, 503); assert.match((await out.json()).why, /rows read/);
});

test('recorder: /liveflow gives QuantWheel to the subscriber only, Spicytrade to the others', async () => {
  const { Recorder, default: worker } = await import('../src/worker.js');
  globalThis.fetch = async () => ({ status: 101, webSocket: new FakeWS() });
  const env = { COINS: 'xyz:GOLD', UNDS: 'QQQ', TOKEN: 'secret', ALLOW_EMAILS: 'me@x.com,friend@x.com' };
  const r = new Recorder(fakeCtx(), env);
  const t0 = Math.floor(Date.now() / 60000) * 60 - 120;
  r.qw.S.bars.set('QQQ', [{ t: t0, cb: 10, cs: 0, pb: 0, ps: 5 }]); r.qw.S.at.QQQ = Date.now();
  const me = await (await r.fetch(new Request('https://rec/liveflow?und=QQQ', { headers: { 'x-user': 'me@x.com' } }))).json();
  assert.equal(me.src, 'qw'); assert.equal(me.signedIn, true); assert.equal(me.b.length, 1);
  const fr = await (await r.fetch(new Request('https://rec/liveflow?und=QQQ', { headers: { 'x-user': 'friend@x.com' } }))).json();
  assert.notEqual(fr.src, 'qw');
  // the worker in front: the shared TOKEN never gets QuantWheel
  const env2 = { ...env, REC: { idFromName: () => 'x', get: () => ({ fetch: (u, init) => r.fetch(new Request(u, init)) }) } };
  const viaTok = await (await worker.fetch(new Request('https://w/liveflow?und=QQQ', { headers: { authorization: 'Bearer secret' } }), env2)).json();
  assert.notEqual(viaTok.src, 'qw');
});

test('recorder: Hyperliquid open interest once a minute per coin (main + xyz dex), served by /oi', async () => {
  const { Recorder } = await import('../src/worker.js');
  const asked = [];
  globalThis.fetch = async (url, o) => {
    const b = JSON.parse(o.body); asked.push(b.dex || 'main');
    const r = b.dex === 'xyz'
      ? [{ universe: [{ name: 'xyz:GOLD' }, { name: 'xyz:TSLA' }] }, [{ openInterest: '1234.5', markPx: '3520.1' }, { openInterest: '9', markPx: '1' }]]
      : [{ universe: [{ name: 'BTC' }] }, [{ openInterest: '25000', markPx: '95000' }]];
    return { ok: true, status: 200, json: async () => r };
  };
  const ctx = fakeCtx(), r = new Recorder(ctx, { COINS: 'xyz:GOLD,BTC', TOKEN: 's' });
  const now = Date.parse('2026-12-31T02:00:30Z');
  assert.equal(await r.oiRound(now), 2);
  assert.deepEqual(asked.sort(), ['main', 'xyz']);
  await r.oiRound(now + 60e3);
  const rows = ctx.db.prepare('SELECT coin, t, oi, px FROM oi ORDER BY coin, t').all();
  assert.deepEqual(rows.map(x => [x.coin, x.t, x.oi]), [['BTC', now / 1000 - 30, 25000], ['BTC', now / 1000 + 30, 25000], ['xyz:GOLD', now / 1000 - 30, 1234.5], ['xyz:GOLD', now / 1000 + 30, 1234.5]]);
  const res = await r.fetch(new Request(`https://rec/oi?coin=xyz:GOLD&from=${now / 1000 - 600}&to=${now / 1000 + 600}`));
  const j = await res.json();
  assert.equal(j.rows.length, 2); assert.deepEqual(j.rows[0], [now / 1000 - 30, 1234.5, 3520.1]);
  assert.equal((await r.fetch(new Request('https://rec/oi?coin=xyz:TSLA'))).status, 404);
});
