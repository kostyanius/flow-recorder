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
  assert.deepEqual(posted.body.map(e => e.eventType), ['FlowRecorder', 'FlowRecorderCoin']);
  assert.equal(posted.body[0].ok, 1); assert.equal(posted.body[1].trades, 2);
  // the worker in front: the token
  const env2 = { ...env, REC: { idFromName: () => 'x', get: () => ({ fetch: (u) => r2.fetch(new Request(u)) }) } };
  assert.equal((await worker.fetch(new Request('https://w/trades?coin=xyz:GOLD'), env2)).status, 401);
  assert.equal((await worker.fetch(new Request('https://w/trades?coin=xyz:GOLD', { headers: { authorization: 'Bearer secret' } }), env2)).status, 200);
  assert.equal((await worker.fetch(new Request('https://w/health'), env2)).status, 200);
});
