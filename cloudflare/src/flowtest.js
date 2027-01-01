// Does the free Alpaca options flow tell anything about the price? (2027-01-01) The signal as a trader really gets it:
// Alpaca's free plan gives the trades 15 min late, so at a decision time t only the minutes before t - 15 are known.
// Variants of the signal over a look-back window (30 / 60 min): net = (calls bought - sold) - (puts bought - sold) (the
// app's), calls = calls bought - sold, puts = puts sold - bought, vol = call volume - put volume (no side at all). The
// horizons: 30 / 60 / 120 min and the close (16:00). Every 15 min from 10:15 NY. Per check: did the price (the ETF's
// spot in the rows) go the signal's way, and by how many basis points. A hit rate well below 50 % would mean the
// opposite way works. No Workers APIs here: tested with node --test.
const OPEN = 570, CLOSE = 960, DELAY = 15, STEP = 15;
export const FT_VARS = ['net', 'calls', 'puts', 'vol'];
export const FT_WINS = [30, 60];
export const FT_HS = [30, 60, 120, 'close'];
const val = { net: r => (r.cb - r.cs) - (r.pb - r.ps), calls: r => r.cb - r.cs, puts: r => r.ps - r.pb, vol: r => (r.cv || 0) - (r.pv || 0) };

// rows { t s, spot, cb, cs, pb, ps, cv, pv } of one ETF and one NY day, day0 the day's start (s)
// -> [{ v, win, h, n, hit, bp (mean) }]
export function flowTestDay(rows, day0) {
  const px = new Map(), sig = {}; for (const v of FT_VARS) sig[v] = new Map();
  for (const r of rows) {
    const k = Math.floor((r.t - day0) / 60); if (k < OPEN - 90 || k >= CLOSE) continue;
    if (r.spot > 0) px.set(k, r.spot);
    for (const v of FT_VARS) sig[v].set(k, (sig[v].get(k) || 0) + val[v](r));
  }
  const at = (k) => { for (let j = k; j >= k - 10; j--) if (px.has(j)) return px.get(j); return null; };
  const out = [];
  for (const v of FT_VARS) for (const win of FT_WINS) for (const h of FT_HS) {
    let n = 0, hit = 0, bp = 0;
    for (let t = OPEN + 45; t < CLOSE; t += STEP) {
      const end = h === 'close' ? CLOSE : t + h; if (end > CLOSE || end - t < 15) continue;
      let s = 0, have = 0; for (let k = t - DELAY - win; k < t - DELAY; k++) if (sig[v].has(k)) { s += sig[v].get(k); have++; }
      if (have < win / 3 || !s) continue;
      const p0 = at(t - 1), p1 = at(end - 1); if (!(p0 > 0) || !(p1 > 0) || p1 === p0) continue;
      n++; if (Math.sign(p1 - p0) === Math.sign(s)) hit++; bp += Math.sign(s) * (p1 - p0) / p0 * 1e4;
    }
    if (n) out.push({ v, win, h: String(h), n, hit, bp: +(bp / n).toFixed(2) });
  }
  return out;
}
