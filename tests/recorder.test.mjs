import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createStore, hourKey, parseLine, lineOf } from '../src/store.js';
import { createServer } from '../src/server.js';
import { tradeOf, connect } from '../src/hyperliquid.js';

const H = 3600e3, T0 = Date.parse('2026-12-09T18:30:00Z');

test('lines and hours', () => {
  assert.equal(hourKey(T0), '2026120918');
  assert.deepEqual(parseLine(lineOf({ t: T0, px: 3757.1, sz: 0.5, buy: true, tid: '42' }).trim()), { t: T0, px: 3757.1, sz: 0.5, buy: true, tid: '42' });
  assert.equal(parseLine('junk'), null);
  assert.deepEqual(tradeOf({ coin: 'xyz:GOLD', side: 'A', px: '3757.1', sz: '2', time: T0, tid: 7 }), { t: T0, px: 3757.1, sz: 2, buy: false, tid: '7' });
});

test('store: hourly files, no duplicates, query across hours, prune', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fr-'));
  let now = T0;
  const st = createStore({ dir, keepHours: 2, now: () => now });
  st.add('xyz:GOLD', [{ t: T0 - H, px: 1, sz: 1, buy: true, tid: 'a' }, { t: T0, px: 2, sz: 1, buy: false, tid: 'b' }]);
  st.add('xyz:GOLD', [{ t: T0, px: 2, sz: 1, buy: false, tid: 'b' }]);   // sent again on a resubscribe
  await st.flush();
  assert.deepEqual((await readdir(path.join(dir, 'xyz_GOLD'))).sort(), ['2026120917.csv', '2026120918.csv']);
  const q = await st.query('xyz:GOLD', T0 - 2 * H, T0 + 1);
  assert.deepEqual(q.map(x => x.tid), ['a', 'b']);
  // a restart: the ids on disk are known again
  const st2 = createStore({ dir, keepHours: 2, now: () => now });
  assert.equal(await st2.warm('xyz:GOLD'), 2);
  assert.equal(st2.add('xyz:GOLD', [{ t: T0, px: 2, sz: 1, buy: false, tid: 'b' }]), 0);
  now = T0 + 2 * H;   // keep 2 h: the 17:00 file goes, the 18:00 one stays
  assert.equal(await st2.prune(), 1);
  await rm(dir, { recursive: true });
});

test('server: token, trades as csv, health', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fr-'));
  const st = createStore({ dir, now: () => T0 + 60e3 });
  st.add('xyz:GOLD', [{ t: T0, px: 3757.1, sz: 0.5, buy: true, tid: '1' }]);
  await st.flush();
  const srv = createServer({ store: st, coins: ['xyz:GOLD'], token: 'secret', now: () => T0 + 60e3, feed: () => ({ connects: 1, lastMsg: T0 + 59e3, perCoin: {} }) });
  await new Promise(r => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  assert.equal((await fetch(base + '/trades?coin=xyz:GOLD')).status, 401);
  const r = await fetch(base + `/trades?coin=xyz:GOLD&from=${T0 - 1000}`, { headers: { authorization: 'Bearer secret' } });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), `${T0},3757.1,0.5,1`);
  assert.equal((await fetch(base + '/trades?coin=xyz:NOPE&token=secret')).status, 404);
  const h = await (await fetch(base + '/health')).json();
  assert.equal(h.ok, true);
  srv.close();
  await rm(dir, { recursive: true });
});

test('hyperliquid: subscribes every coin, passes trades on, reconnects when quiet', async () => {
  const made = [];
  class FakeWS {
    constructor(url) { this.url = url; this.sent = []; made.push(this); setTimeout(() => this.onopen && this.onopen(), 0); }
    send(s) { this.sent.push(JSON.parse(s)); }
    close() { this.closed = true; }
  }
  const got = [];
  const c = connect({ coins: ['xyz:GOLD', 'xyz:SILVER'], WS: FakeWS, onTrades: (coin, l) => got.push([coin, l.length]), quietMs: 50 });
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(made[0].sent.map(m => m.subscription.coin), ['xyz:GOLD', 'xyz:SILVER']);
  made[0].onmessage({ data: JSON.stringify({ channel: 'trades', data: [{ coin: 'xyz:GOLD', side: 'B', px: '1', sz: '1', time: T0, tid: 1 }] }) });
  assert.deepEqual(got, [['xyz:GOLD', 1]]);
  c.close();
});
