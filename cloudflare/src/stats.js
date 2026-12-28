// Daily comparison of the flow sources (MyTerminal 0.99.385): the Hyperliquid perp's trades (hl: buys - sells, money),
// the live options flow from Spicytrade (sp) and the options net flow by trade from Alpaca (al: (calls bought - sold) -
// (puts bought - sold)). For one ETF and one New York day, over the regular session:
//  - agree: how often two sources point the same way, per minute and per 5 minutes (where both are not zero)
//  - pred: how often the sign of a source's last 30 minutes was where the price went in the next 15 / 30 minutes
//    (checked every 5 min from 10:00), and the mean move that way in basis points
// The price: the Hyperliquid perp's last trade of each minute, else the ETF's spot from the Alpaca rows.
export const HL_OF = { QQQ: 'xyz:XYZ100', GLD: 'xyz:GOLD', SPY: 'xyz:SP500' };
const OPEN = 570, CLOSE = 960, WIN = 30, STEP = 5;

// rows { t s, cb, cs, pb, ps } -> Map(minute of the NY day -> net)
export function netByMinute(rows, day0) {
  const m = new Map();
  for (const r of rows) { const k = Math.floor((r.t - day0) / 60); if (k < OPEN || k >= CLOSE) continue; m.set(k, (m.get(k) || 0) + (r.cb - r.cs) - (r.pb - r.ps)); }
  return m;
}
// trades { t ms, px, sz, buy } -> { net: Map(minute -> buys - sells), px: Map(minute -> last price) }
export function hlByMinute(trades, day0) {
  const net = new Map(), px = new Map();
  for (const x of trades) {
    const k = Math.floor((x.t / 1000 - day0) / 60); if (k < OPEN - WIN || k >= CLOSE + 31) continue;
    const v = x.px * x.sz; net.set(k, (net.get(k) || 0) + (x.buy ? v : -v)); px.set(k, x.px);
  }
  return { net, px };
}
function agree(a, b, step) {
  const sa = new Map(), sb = new Map();
  for (const [k, v] of a) sa.set(Math.floor(k / step), (sa.get(Math.floor(k / step)) || 0) + v);
  for (const [k, v] of b) sb.set(Math.floor(k / step), (sb.get(Math.floor(k / step)) || 0) + v);
  let n = 0, same = 0;
  for (const [k, v] of sa) { const w = sb.get(k); if (!v || !w) continue; n++; if (Math.sign(v) === Math.sign(w)) same++; }
  return { n, same };
}
const priceAt = (px, k) => { for (let j = k; j >= k - 10; j--) if (px.has(j)) return px.get(j); return null; };
function predict(net, px, h) {
  let n = 0, hit = 0, bp = 0;
  for (let t = OPEN + WIN; t + h <= CLOSE; t += STEP) {
    let s = 0, have = 0; for (let k = t - WIN; k < t; k++) if (net.has(k)) { s += net.get(k); have++; }
    if (have < WIN / 3 || !s) continue;
    const p0 = priceAt(px, t - 1), p1 = priceAt(px, t + h - 1);
    if (!(p0 > 0) || !(p1 > 0) || p1 === p0) continue;
    n++; if (Math.sign(p1 - p0) === Math.sign(s)) hit++; bp += Math.sign(s) * (p1 - p0) / p0 * 1e4;
  }
  return { n, hit, bp: +bp.toFixed(2) };
}
// one ETF, one day: { hl: trades, sp: rows, al: rows (with spot), qw: rows (QuantWheel's flow by trade, MyTerminal 0.99.512) }, day0: the NY day's start (s)
const SRC = ['hl', 'sp', 'al', 'qw'];
export function dayStats(src, day0) {
  const H = src.hl ? hlByMinute(src.hl, day0) : { net: new Map(), px: new Map() };
  const S = { hl: H.net, sp: netByMinute(src.sp || [], day0), al: netByMinute(src.al || [], day0), qw: netByMinute(src.qw || [], day0) };
  const px = new Map(H.px);
  if (!px.size) for (const r of src.al || []) if (r.spot > 0) px.set(Math.floor((r.t - day0) / 60), r.spot);
  const inSess = (m) => [...m.keys()].filter(k => k >= OPEN && k < CLOSE).length;
  const out = { n: {}, agree: {}, pred: {} };
  for (const k of SRC) out.n[k] = inSess(S[k]);
  for (const [a, b] of [['hl', 'sp'], ['hl', 'al'], ['sp', 'al'], ['sp', 'qw'], ['qw', 'al'], ['hl', 'qw']]) {
    if (!out.n[a] || !out.n[b]) continue;
    const sess = (m) => new Map([...m].filter(([k]) => k >= OPEN && k < CLOSE));
    out.agree[a + '_' + b] = { m1: agree(sess(S[a]), sess(S[b]), 1), m5: agree(sess(S[a]), sess(S[b]), 5) };
  }
  for (const k of SRC) if (out.n[k] >= 60 && px.size) out.pred[k] = { h15: predict(S[k], px, 15), h30: predict(S[k], px, 30) };
  return out;
}
// the days' stats summed: { und: { agree: { pair: { m1: %, m5: %, n } }, pred: { src: { h15: { hit %, n, bp }, h30 } }, days } }
export function sumStats(rows) {
  const acc = {};
  for (const r of rows) {
    const a = acc[r.und] || (acc[r.und] = { days: 0, agree: {}, pred: {} }); a.days++;
    for (const [p, v] of Object.entries(r.s.agree || {})) { const x = a.agree[p] || (a.agree[p] = { m1: [0, 0], m5: [0, 0] }); for (const w of ['m1', 'm5']) { x[w][0] += v[w].same; x[w][1] += v[w].n; } }
    for (const [k, v] of Object.entries(r.s.pred || {})) { const x = a.pred[k] || (a.pred[k] = { h15: [0, 0, 0], h30: [0, 0, 0] }); for (const h of ['h15', 'h30']) { x[h][0] += v[h].hit; x[h][1] += v[h].n; x[h][2] += v[h].bp; } }
  }
  const pc = (a, b) => b ? Math.round(1000 * a / b) / 10 : null;
  for (const a of Object.values(acc)) {
    for (const p of Object.keys(a.agree)) { const x = a.agree[p]; a.agree[p] = { m1: pc(...x.m1), m5: pc(...x.m5), n: x.m1[1] }; }
    for (const k of Object.keys(a.pred)) { const x = a.pred[k]; a.pred[k] = Object.fromEntries(['h15', 'h30'].map(h => [h, { hit: pc(x[h][0], x[h][1]), n: x[h][1], bp: x[h][1] ? +(x[h][2] / x[h][1]).toFixed(2) : null }])); }
  }
  return acc;
}
