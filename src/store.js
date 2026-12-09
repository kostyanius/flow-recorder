// Trades on disk: one CSV file per coin and UTC hour, lines "t,px,sz,b,tid" (t = ms, b = 1 buy / 0 sell).
// Appended every couple of seconds; files older than keepHours deleted. Plain files: easy to look at, to copy
// to another host, to back up.
import { promises as fs } from 'node:fs';
import path from 'node:path';

const HOUR = 3600e3;
export const safeName = (coin) => coin.replace(/[^A-Za-z0-9_-]+/g, '_');
export const hourKey = (t) => new Date(Math.floor(t / HOUR) * HOUR).toISOString().slice(0, 13).replace(/[-T]/g, '');   // 2026120918
export const lineOf = (x) => `${x.t},${x.px},${x.sz},${x.buy ? 1 : 0},${x.tid ?? ''}\n`;
export function parseLine(s) {
  const p = s.split(',');
  if (p.length < 4) return null;
  const t = Number(p[0]), px = Number(p[1]), sz = Number(p[2]);
  if (!Number.isFinite(t) || !Number.isFinite(px) || !Number.isFinite(sz)) return null;
  return { t, px, sz, buy: p[3] === '1', tid: p[4] || '' };
}

export function createStore({ dir, keepHours = 48, flushMs = 2000, now = () => Date.now(), log = () => {} }) {
  const pending = new Map();   // file -> lines
  const seen = new Map();      // coin -> Set of the recent trade ids (Hyperliquid sends the last trades again on every subscribe)
  const SEEN_MAX = 20000;
  let timer = null;

  const fileOf = (coin, t) => path.join(dir, safeName(coin), hourKey(t) + '.csv');

  // the ids already on disk for the current and the previous hour (a restart does not write them twice)
  async function warm(coin) {
    const s = new Set();
    for (const t of [now() - HOUR, now()]) {
      try { for (const l of (await fs.readFile(fileOf(coin, t), 'utf8')).split('\n')) { const x = parseLine(l); if (x && x.tid) s.add(x.tid); } } catch { /* no file */ }
    }
    seen.set(coin, s);
    return s.size;
  }

  function add(coin, trades) {
    let s = seen.get(coin);
    if (!s) seen.set(coin, s = new Set());
    let n = 0;
    for (const x of trades) {
      if (x.tid) { if (s.has(x.tid)) continue; s.add(x.tid); }
      const f = fileOf(coin, x.t);
      let a = pending.get(f);
      if (!a) pending.set(f, a = []);
      a.push(lineOf(x)); n++;
    }
    if (s.size > SEEN_MAX) { const keep = [...s].slice(-SEEN_MAX / 2); s.clear(); keep.forEach(k => s.add(k)); }
    if (n && !timer) timer = setTimeout(flush, flushMs);
    return n;
  }

  async function flush() {
    timer = null;
    const batch = [...pending]; pending.clear();
    for (const [f, lines] of batch) {
      try { await fs.mkdir(path.dirname(f), { recursive: true }); await fs.appendFile(f, lines.join('')); }
      catch (e) { log('error', 'write ' + f + ': ' + e.message); }
    }
  }

  // the trades of a coin in [from, to), oldest first
  async function query(coin, from, to = now()) {
    const out = [];
    for (let h = Math.floor(from / HOUR) * HOUR; h < to; h += HOUR) {
      let txt;
      try { txt = await fs.readFile(fileOf(coin, h), 'utf8'); } catch { continue; }
      for (const l of txt.split('\n')) { const x = parseLine(l); if (x && x.t >= from && x.t < to) out.push(x); }
    }
    out.sort((a, b) => a.t - b.t);
    return out;
  }

  async function prune() {
    const cut = hourKey(now() - keepHours * HOUR);
    let n = 0;
    let coins = [];
    try { coins = await fs.readdir(dir); } catch { return 0; }
    for (const c of coins) {
      let files = [];
      try { files = await fs.readdir(path.join(dir, c)); } catch { continue; }
      for (const f of files) if (f.endsWith('.csv') && f.slice(0, 10) < cut) { await fs.rm(path.join(dir, c, f), { force: true }); n++; }
    }
    return n;
  }

  // what is on disk per coin: files, oldest hour
  async function stats() {
    const out = {};
    let coins = [];
    try { coins = await fs.readdir(dir); } catch { return out; }
    for (const c of coins) {
      try { const files = (await fs.readdir(path.join(dir, c))).filter(f => f.endsWith('.csv')).sort(); out[c] = { files: files.length, oldest: files[0]?.slice(0, 10) || null }; } catch { /* not a dir */ }
    }
    return out;
  }

  return { add, flush, query, prune, warm, stats, fileOf };
}
