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
  assert.deepEqual(posted.body.map(e => e.eventType), ['FlowRecorder', 'FlowRecorderSpicy', 'FlowRecorderCoin']);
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
      if (b.params.name === 'find_option_contracts' && !a.expiry) return res({ expirationDates: ['2026-12-21'] });
      if (b.params.name === 'find_option_contracts') return res({ contracts: [{ expirationDate: '2026-12-21', optionType: 'C', strikePrice: 600, volume: vol, sharesPerContract: 100 }] });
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
