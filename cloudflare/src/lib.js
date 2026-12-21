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

// New York time (the US options session) without a time zone library: the offset of NY from UTC at a moment, in ms
const NYF = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
export function nyOffsetMs(ms) {
  const p = Object.fromEntries(NYF.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}
export const nyDayOf = (sec) => Math.floor((sec + nyOffsetMs(sec * 1000) / 1000) / 86400);
// the US session with a few minutes either side: 9:25-16:20 New York, Monday-Friday
export function usSession(ms) {
  const l = ms + nyOffsetMs(ms), d = new Date(l).getUTCDay(), m = Math.floor((((l % 86400e3) + 86400e3) % 86400e3) / 60e3);
  return d >= 1 && d <= 5 && m >= 9 * 60 + 25 && m < 16 * 60 + 20;
}
// the start of the New York day of a moment, ms
export const nyDayStart = (ms) => nyDayOf(ms / 1000) * 86400e3 - nyOffsetMs(ms);
