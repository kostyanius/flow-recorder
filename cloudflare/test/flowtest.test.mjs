import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flowTestDay } from '../src/flowtest.js';
test('flow test: a signal that leads the price by 20 min hits; the 15-min delay is respected', () => {
  const day0 = 1_800_000_000 - (1_800_000_000 % 86400), rows = [];
  // price goes up all day; calls bought all day
  for (let m = 480; m < 960; m++) rows.push({ t: day0 + m * 60, spot: 100 + m * 0.01, cb: 10, cs: 2, pb: 1, ps: 1, cv: 12, pv: 2 });
  const r = flowTestDay(rows, day0);
  const net = r.find(x => x.v === 'net' && x.win === 30 && x.h === '30');
  assert.ok(net && net.n > 10 && net.hit === net.n && net.bp > 0);
  // flow only in the last 10 min before t is not seen (delay): a day with flow only after 15:50 gives no checks
  const late = flowTestDay([...Array(480).keys()].map(i => ({ t: day0 + (480 + i) * 60, spot: 100 + i * 0.01, cb: i >= 470 ? 5 : 0, cs: 0, pb: 0, ps: 0 })), day0);
  assert.equal(late.length, 0);
});
