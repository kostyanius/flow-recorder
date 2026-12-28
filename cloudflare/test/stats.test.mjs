// the daily comparison of the flow sources (stats.js) and the recorder's /stats/run + /stats
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { dayStats, sumStats } from '../src/stats.js';
import { chunkOf, nyDayStart } from '../src/lib.js';

const DAY = '2026-12-21', day0 = Math.floor(nyDayStart(Date.parse(DAY + 'T17:00:00Z')) / 1000);   // Monday
// a session where the price follows the Hyperliquid flow with a lag (buys -> up later), the options flow the opposite
function session() {
  const hl = [], sp = [], al = [];
  let px = 100;
  for (let m = 540; m < 990; m++) {
    const dir = Math.floor(m / 60) % 2 ? 1 : -1, t = (day0 + m * 60) * 1000;
    px += dir * 0.05;   // the price goes the hour's way
    hl.push({ t: t + 1000, px, sz: 10, buy: dir > 0 }, { t: t + 2000, px, sz: 3, buy: dir < 0 });
    sp.push({ t: day0 + m * 60, cb: dir < 0 ? 50 : 10, cs: 0, pb: dir < 0 ? 10 : 50, ps: 0 });
    al.push({ t: day0 + m * 60, spot: px, cb: dir > 0 ? 5 : 1, cs: 0, pb: dir > 0 ? 1 : 5, ps: 0 });
  }
  return { hl, sp, al };
}

test('agreement and the price prediction per source', () => {
  const s = dayStats(session(), day0);
  assert.equal(s.n.hl, 390); assert.equal(s.n.sp, 390);
  assert.equal(s.agree.hl_sp.m1.same, 0);                     // the options flow always the other way
  assert.equal(s.agree.hl_al.m1.same, s.agree.hl_al.m1.n);   // Alpaca with Hyperliquid
  assert.ok(s.pred.hl.h15.hit / s.pred.hl.h15.n > 0.6, 'the trades flow points where the price goes');
  assert.ok(s.pred.sp.h15.hit / s.pred.sp.h15.n < 0.4);
  const sum = sumStats([{ und: 'QQQ', s }, { und: 'QQQ', s }]);
  assert.equal(sum.QQQ.days, 2); assert.equal(sum.QQQ.agree.hl_sp.m1, 0); assert.ok(sum.QQQ.pred.hl.h15.hit > 60);
});

test('QuantWheel beside Spicytrade: how often they agree (MyTerminal 0.99.512)', () => {
  const src = session();
  src.qw = src.sp.map((r, i) => (i % 4 ? { ...r } : { ...r, cb: r.pb, pb: r.cb }));   // 3 minutes of 4 the same as Spicytrade
  const s = dayStats(src, day0);
  assert.equal(s.n.qw, 390);
  assert.equal(s.agree.sp_qw.m1.n, 390); assert.ok(Math.abs(s.agree.sp_qw.m1.same / 390 - 0.75) < 0.01);
  assert.ok(s.agree.qw_al && s.agree.hl_qw && s.pred.qw);
  assert.ok(Math.abs(sumStats([{ und: 'DIA', s }]).DIA.agree.sp_qw.m1 - 75) < 1);
});

test('recorder: /stats/run over the stored day, /stats sums it', async () => {
  const { Recorder } = await import('../src/worker.js');
  const db = new DatabaseSync(':memory:');
  const ctx = { storage: { sql: { exec: (q, ...a) => { const st = db.prepare(q); return /^\s*(SELECT)/i.test(q) ? st.all(...a) : (st.run(...a), []); } }, getAlarm: async () => 1, setAlarm: async () => {} }, blockConcurrencyWhile: (fn) => fn(), waitUntil: () => {} };
  globalThis.fetch = async () => ({ status: 101, webSocket: { accept() {}, send() {}, close() {}, addEventListener() {} } });
  const r = new Recorder(ctx, { COINS: 'xyz:XYZ100', UNDS: 'QQQ,DIA' });
  const { hl, sp } = session();
  r.sql.exec('INSERT INTO chunks (coin, t0, t1, n, data) VALUES (?, ?, ?, ?, ?)', 'xyz:XYZ100', hl[0].t, hl.at(-1).t, hl.length, chunkOf(hl).data);
  for (const b of sp) r.sql.exec('INSERT INTO lflow (und, t, cb, cs, pb, ps) VALUES (?, ?, ?, ?, ?, ?)', 'QQQ', b.t, b.cb, b.cs, b.pb, b.ps);
  const run = await (await r.fetch(new Request('https://rec/stats/run?day=' + DAY))).json();
  assert.deepEqual(run.done[DAY], ['QQQ']);
  const st = await (await r.fetch(new Request('https://rec/stats?days=5'))).json();
  assert.deepEqual(st.days, [DAY]);
  assert.equal(st.sum.QQQ.agree.hl_sp.m1, 0);
  assert.ok(st.sum.QQQ.pred.hl.h30.n > 0);
});
