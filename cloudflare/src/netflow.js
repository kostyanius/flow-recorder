// Options net flow by trade on the recorder (a port of gex-levels' netflow.py): every minute in the US session the
// option trades of SPY / QQQ / DIA / GLD since the last run, for the contracts that carry the flow (expiries in the next
// 7 days, strikes within +-5 % of the spot), single-leg trades only, the side by the tick rule (above the contract's
// previous price = bought, below = sold, the same price = the side of the previous one), summed per 1-min bucket.
// Alpaca's free plan gives no trades of the last 15 min (delay 905 s); with Algo Trader Plus (real-time OPRA) the delay
// can be a few seconds - the same code, only the delay changes. No Workers APIs here: tested with node --test.

export const NF_UNDS = ['SPY', 'QQQ', 'DIA', 'GLD'];
export const NF_COLS = ['utc', 'und', 'spot', 'call_buy', 'call_sell', 'put_buy', 'put_sell', 'call_vol', 'put_vol', 'trades'];
const D = 'https://data.alpaca.markets';
const MULTI_LEG = new Set('fghijklmnopqrstuv');   // OPRA trade types of multi-leg / stock-option / compression trades
const DTE_MAX = 7, BAND = 0.05, BUCKET = 60;
const CONTRACTS_MS = 15 * 60e3;                  // the contract list: again after 15 min (the spot moves)

const iso = (sec) => new Date(sec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const isPut = (sym) => sym[sym.length - 9] === 'P';

// the trades of one run, oldest first [{sym, t (s), p, s (size), c (cond)}], the contracts' last [price, side] (changed
// in place) -> buckets Map(t -> [cb, cs, pb, ps, cv, pv, n]) and how many trades had a side
export function sideAgg(trades, last) {
  const agg = new Map();
  let used = 0;
  for (const x of trades) {
    if (x.c && MULTI_LEG.has(String(x.c)[0])) continue;
    const prev = last[x.sym];
    const side = !prev ? 0 : x.p > prev[0] ? 1 : x.p < prev[0] ? -1 : prev[1];
    last[x.sym] = [x.p, side];
    if (!side) continue;
    const put = isPut(x.sym), bt = Math.floor(x.t / BUCKET) * BUCKET;
    let b = agg.get(bt); if (!b) agg.set(bt, b = [0, 0, 0, 0, 0, 0, 0]);
    b[(put ? 2 : 0) + (side > 0 ? 0 : 1)] += x.p * x.s * 100;
    b[put ? 5 : 4] += x.s;
    b[6]++;
    used++;
  }
  return { agg, used };
}

// a row as netflow.csv has it: "YYYY-MM-DD HH:MM" (UTC)
export const utcOf = (sec) => new Date(sec * 1000).toISOString().slice(0, 16).replace('T', ' ');
export function csvOfRows(rows) {
  return [NF_COLS.join(',')].concat(rows.map(r => [utcOf(r.t), r.und, Number(r.spot).toFixed(2), ...[r.cb, r.cs, r.pb, r.ps, r.cv, r.pv, r.n].map(v => Math.round(v))].join(','))).join('\n') + '\n';
}

// the Alpaca side; keys() -> {id, secret}
export function createNetflow({ fetchFn, keys }) {
  const cache = {};   // und -> {at, day, syms}
  async function get(path, params) {
    const k = keys();
    if (!k || !k.id || !k.secret) throw new Error('no Alpaca keys');
    const q = params ? '?' + new URLSearchParams(params).toString() : '';
    for (let i = 0; i < 3; i++) {
      const r = await fetchFn(D + path + q, { headers: { 'APCA-API-KEY-ID': k.id, 'APCA-API-SECRET-KEY': k.secret, accept: 'application/json' } });
      if (r.status === 429 && i < 2) { await new Promise(res => setTimeout(res, 5000)); continue; }
      const txt = await r.text();
      if (r.status >= 300) throw new Error(`${path}: HTTP ${r.status} ${txt.slice(0, 160)}`);
      return JSON.parse(txt);
    }
    return {};
  }
  async function spotOf(und) {
    const j = await get(`/v2/stocks/${und}/snapshot`, { feed: 'iex' });
    const s = Number(j?.latestTrade?.p || j?.dailyBar?.c || 0);
    if (!(s > 0)) throw new Error(und + ': no spot');
    return s;
  }
  // the option symbols of the next 7 days' expiries within +-5 % of the spot; dayIso: today in New York
  async function contracts(und, spot, dayIso) {
    const c = cache[und];
    if (c && c.day === dayIso && Date.now() - c.at < CONTRACTS_MS) return c.syms;
    const lte = new Date(Date.parse(dayIso + 'T00:00:00Z') + DTE_MAX * 86400e3).toISOString().slice(0, 10);
    const base = { feed: 'indicative', limit: '1000', expiration_date_lte: lte, strike_price_gte: (spot * (1 - BAND)).toFixed(2), strike_price_lte: (spot * (1 + BAND)).toFixed(2) };
    const out = [];
    let tok = null;
    for (let i = 0; i < 10; i++) {
      const j = await get(`/v1beta1/options/snapshots/${und}`, tok ? { ...base, page_token: tok } : base);
      out.push(...Object.keys(j.snapshots || {}));
      tok = j.next_page_token;
      if (!tok) break;
    }
    out.sort();
    cache[und] = { at: Date.now(), day: dayIso, syms: out };
    return out;
  }
  // all trades of these contracts in [start, end) (s), oldest first
  async function trades(syms, start, end) {
    const out = [];
    for (let i = 0; i < syms.length; i += 100) {
      let tok = null;
      for (let k = 0; k < 50; k++) {
        const p = { symbols: syms.slice(i, i + 100).join(','), start: iso(start), end: iso(end), limit: '10000' };
        if (tok) p.page_token = tok;
        const j = await get('/v1beta1/options/trades', p);
        for (const [sym, arr] of Object.entries(j.trades || {})) for (const x of arr) out.push({ sym, t: Date.parse(x.t) / 1000, p: Number(x.p), s: Number(x.s), c: x.c || '' });
        tok = j.next_page_token;
        if (!tok) break;
      }
    }
    out.sort((a, b) => a.t - b.t);
    return out;
  }
  // one ETF from st.end (or the open) to end: the rows of every bucket (zero ones too) and the new state
  async function step(und, st, end, openTs, dayIso) {
    let start = st && st.end || 0, last = st && st.last || {};
    if (start < openTs) { start = openTs; last = {}; }   // a new day: from the open, the contracts' prices forgotten
    if (end <= start) return { rows: [], st: { end: start, last } };
    const spot = await spotOf(und);
    const syms = await contracts(und, spot, dayIso);
    const tr = await trades(syms, start, end);
    const { agg, used } = sideAgg(tr, last);
    const rows = [];
    for (let bt = Math.floor(start / BUCKET) * BUCKET; bt < end; bt += BUCKET) {
      const v = agg.get(bt) || [0, 0, 0, 0, 0, 0, 0];
      rows.push({ und, t: bt, spot, cb: v[0], cs: v[1], pb: v[2], ps: v[3], cv: v[4], pv: v[5], n: v[6] });
    }
    return { rows, st: { end, last }, info: { spot, contracts: syms.length, trades: tr.length, used } };
  }
  return { step, get };
}
