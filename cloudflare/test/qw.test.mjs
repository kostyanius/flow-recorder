import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQw, qwBucket, qwAllowed } from '../src/qw.js';

test('QuantWheel: bars to buckets, a round, fresh, the finished minutes written once, who may read', async () => {
  assert.deepEqual(qwBucket([1798480020, 1500, -700]), { t: 1798480020, cb: 1500, cs: 0, pb: 0, ps: 700 });
  const now = 1798480200e3;   // 2026-12-28 ... the minute 1798480200 still forming
  let asked = [];
  const fetchFn = async (url, o) => { asked.push([url, o.headers.Authorization]); return { ok: true, status: 200, json: async () => ({ asOf: new Date(now - 15e3).toISOString(), bars: [[1798480020, 100, -50], [1798480080, -20, 30], [1798480140, 5, 5], [1798480200, 1, 1]] }) }; };
  const q = createQw({ QW_KEY: ' qw_live_x ' }, fetchFn);
  await q.round(['QQQ', 'DIA'], now);
  assert.equal(asked.length, 2); assert.match(asked[0][0], /flows\?symbol=QQQ&resolution=1m$/); assert.equal(asked[0][1], 'Bearer qw_live_x');
  assert.ok(q.fresh('QQQ', now)); assert.ok(!q.fresh('SPY', now));
  assert.equal(q.since('QQQ', 1798480080).length, 3);
  const w = q.toWrite(now);   // finished: the minutes before the one forming and the one just before it
  assert.deepEqual(w.filter((x) => x[0] === 'QQQ').map((x) => x[1].t), [1798480020, 1798480080]);
  assert.equal(q.toWrite(now).length, 0);   // not again
  assert.equal(q.state().und.QQQ.lagSec, Math.round((Date.now() - (now - 15e3)) / 1000));
  // no key: no calls
  const n = asked.length; await createQw({}, fetchFn).round(['QQQ'], now); assert.equal(asked.length, n);
  // 429: waits as told
  const q2 = createQw({ QW_KEY: 'k' }, async () => ({ ok: false, status: 429, headers: { get: () => '30' }, text: async () => '' }));
  await q2.round(['QQQ'], now); assert.match(q2.S.err, /429/); assert.ok(q2.S.slowTill > Date.now());
  assert.ok(qwAllowed({ ALLOW_EMAILS: 'me@x.com,friend@x.com' }, 'Me@X.com'));
  assert.ok(!qwAllowed({ ALLOW_EMAILS: 'me@x.com,friend@x.com' }, 'friend@x.com'));
  assert.ok(qwAllowed({ QW_EMAILS: 'a@x.com,b@x.com' }, 'b@x.com'));
  assert.ok(!qwAllowed({ ALLOW_EMAILS: 'me@x.com' }, ''));
});
