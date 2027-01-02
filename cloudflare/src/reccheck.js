// (2027-01-02) is the recording complete? The trades recorded for a coin against Hyperliquid's own 1-minute candles,
// which carry the number of trades (n) and the volume (v) of every minute: a trade lost (a dropped socket, a gap
// between reconnects) shows as a minute with fewer trades / less volume than the venue counted. The bar statistics in
// MyTerminal are built from these trades, so this is their check: trades and volume directly; buy / sell come with
// each trade from the venue (its "side", the aggressor), nothing computed.
// trades: [{ t, sz }] of [from, to); candles: Hyperliquid's [{ t, n, v }] (strings or numbers) -> the comparison
export function compareMinutes(trades, candles, from, to) {
  const rec = new Map();
  for (const x of trades) {
    if (x.t < from || x.t >= to) continue;
    const m = Math.floor(x.t / 60000) * 60000, r = rec.get(m) || { n: 0, v: 0 };
    r.n++; r.v += Number(x.sz) || 0; rec.set(m, r);
  }
  let minutes = 0, sameN = 0, near = 0, nRec = 0, nHl = 0, vRec = 0, vHl = 0, worst = 0, worstAt = 0, missing = 0;
  for (const c of candles) {
    const t = Number(c.t); if (t < from || t + 60000 > to) continue;
    const hn = Number(c.n) || 0, hv = Number(c.v) || 0, r = rec.get(t) || { n: 0, v: 0 };
    if (!hn) continue;
    minutes++; nRec += r.n; nHl += hn; vRec += r.v; vHl += hv;
    if (r.n === hn) sameN++;
    if (Math.abs(r.n - hn) <= Math.max(1, hn * 0.01)) near++;
    if (!r.n) missing++;
    const d = Math.abs(r.v - hv) / (hv || 1);
    if (d > worst) { worst = d; worstAt = t; }
  }
  const pct = (a, b) => (b ? Math.round(a / b * 10000) / 100 : null);
  return { minutes, sameNPct: pct(sameN, minutes), nearPct: pct(near, minutes), missingMin: missing,
           tradesRec: nRec, tradesHl: nHl, tradesPct: pct(nRec, nHl), volPct: pct(vRec, vHl),
           worstVolDiffPct: Math.round(worst * 10000) / 100, worstAt };
}
