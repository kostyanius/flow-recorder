import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareMinutes } from '../src/reccheck.js';
const T0 = 1_800_000_000_000 - (1_800_000_000_000 % 60000);
test('recorder check: a complete hour matches; a lost minute and a lost trade show', () => {
  const trades = [], candles = [];
  for (let k = 0; k < 60; k++) {
    const t = T0 + k * 60000; candles.push({ t: String(t), n: 5, v: '0.5' });
    for (let j = 0; j < 5; j++) if (!(k === 10) && !(k === 20 && j === 0)) trades.push({ t: t + j * 1000, sz: 0.1 });
  }
  const r = compareMinutes(trades, candles, T0, T0 + 3600e3);
  assert.equal(r.minutes, 60);
  assert.equal(r.missingMin, 1);                 // minute 10: nothing recorded
  assert.equal(r.tradesHl, 300); assert.equal(r.tradesRec, 294);
  assert.equal(r.sameNPct, 96.67);               // 58 of 60 minutes exact
  assert.equal(r.worstAt, T0 + 10 * 60000);
  const ok = compareMinutes(trades.filter(x => x.t < T0 + 600000), candles.slice(0, 10), T0, T0 + 600000);
  assert.equal(ok.sameNPct, 100); assert.equal(ok.volPct, 100);
});
