// Plain helpers of the Cloudflare recorder (no Workers APIs: tested with node --test).
export const DEFAULT_COINS = 'xyz:GOLD,xyz:SILVER,xyz:XYZ100,xyz:SP500,BTC,ETH';
export const splitCoins = (s) => String(s || DEFAULT_COINS).split(',').map(x => x.trim()).filter(Boolean);

export const tradeOf = (x) => ({ t: Number(x.time), px: Number(x.px), sz: Number(x.sz), buy: x.side === 'B', tid: x.tid != null ? String(x.tid) : (x.hash || '') });

// a chunk: the trades of one coin over a short time as text, lines "t,px,sz,b,tid"
export function chunkOf(list) {
  let t0 = Infinity, t1 = -Infinity;
  const lines = list.map((x) => { if (x.t < t0) t0 = x.t; if (x.t > t1) t1 = x.t; return `${x.t},${x.px},${x.sz},${x.buy ? 1 : 0},${x.tid || ''}`; });
  return { t0, t1, n: list.length, data: lines.join('\n') };
}
export function parseChunk(data) {
  const out = [];
  for (const l of String(data).split('\n')) {
    const p = l.split(',');
    if (p.length < 4) continue;
    const t = Number(p[0]), px = Number(p[1]), sz = Number(p[2]);
    if (Number.isFinite(t) && Number.isFinite(px) && Number.isFinite(sz)) out.push({ t, px, sz, buy: p[3] === '1', tid: p[4] || '' });
  }
  return out;
}
export const csvOf = (list) => list.map(x => `${x.t},${x.px},${x.sz},${x.buy ? 1 : 0}`).join('\n');
