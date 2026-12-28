import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUsage, labelOf } from '../src/usage.js';

test('rows read / written summed per kind of query, the day kept and reset at midnight UTC', () => {
  assert.equal(labelOf('SELECT data FROM chunks WHERE coin = ?'), 'SELECT chunks');
  assert.equal(labelOf('SELECT coin, COUNT(*) AS rows FROM chunks GROUP BY coin'), 'SELECT chunks agg');
  assert.equal(labelOf('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)'), 'INSERT kv');
  const t0 = Date.parse('2026-12-28T23:59:00Z');
  const u = createUsage(t0), cur = (r, w) => ({ rowsRead: r, rowsWritten: w });
  let next = [];
  const db = u.wrap({ exec: () => next.shift(), databaseSize: 7 });
  next = [cur(100, 0), cur(50, 0), cur(0, 3)];
  db.exec('SELECT data FROM chunks WHERE coin = ?'); db.exec('SELECT data FROM chunks WHERE coin = ?'); db.exec('INSERT INTO lflow VALUES (?)');
  assert.equal(db.databaseSize, 7);
  const a = u.take(t0);
  assert.equal(a.rowsRead, 150); assert.equal(a.rowsWritten, 3); assert.equal(a.per[0].q, 'SELECT chunks'); assert.equal(a.per[0].calls, 2);
  assert.equal(a.dayRowsRead, 150); assert.equal(a.dayReadPct, 0);
  const saved = u.dump(), v = createUsage(t0); v.load(saved); assert.equal(v.read, 150);
  next = [cur(10, 0)]; db.exec('SELECT v FROM kv');
  const b = u.take(t0 + 120e3);   // past midnight
  assert.equal(b.day, '2026-12-29'); assert.equal(b.dayRowsRead, 10); assert.equal(b.rowsRead, 10);
});
