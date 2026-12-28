// QuantWheel (Quant plan): the live options flow of the ETFs - 1-minute bars [unix s, call buy-sell premium, put
// buy-sell premium] ($), ~15 s behind the tape. GET https://quantwheel.com/api/v1/flows?symbol=QQQ&resolution=1m with
// "Authorization: Bearer qw_live_..." (secret QW_KEY). The day's bars are kept in memory (no rows read to serve
// them); the finished minutes are written once (table qflow) for the history.
// OPRA Nonprofessional terms: the data is for the subscriber only - served to the signed-in emails in QW_EMAILS
// (default: the first of ALLOW_EMAILS), never through the shared TOKEN.
export const QW_URL = 'https://quantwheel.com/api/v1/flows';

// a bar -> the app's bucket { t, cb, cs, pb, ps }: net call premium bought (+) or sold (-), the same for puts
export function qwBucket(b) {
  const t = Number(b[0]), c = Number(b[1]) || 0, p = Number(b[2]) || 0;
  return { t: Math.floor(t / 60) * 60, cb: Math.max(c, 0), cs: Math.max(-c, 0), pb: Math.max(p, 0), ps: Math.max(-p, 0) };
}

export function qwAllowed(env, email) {
  const list = String(env.QW_EMAILS || String(env.ALLOW_EMAILS || '').split(',')[0] || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  return !!email && list.includes(String(email).toLowerCase());
}

export function createQw(env, fetchFn = (u, o) => fetch(u, o)) {
  const S = { bars: new Map(), asOf: {}, at: {}, err: '', polls: 0, fails: 0, slowTill: 0, busy: false, last: 0, written: {} };
  async function poll(und) {
    const r = await fetchFn(`${QW_URL}?symbol=${encodeURIComponent(und)}&resolution=1m`, { headers: { Authorization: 'Bearer ' + String(env.QW_KEY || '').trim(), Accept: 'application/json' } });
    if (r.status === 429) { const ra = Number(r.headers && r.headers.get && r.headers.get('retry-after')) || 60; S.slowTill = Date.now() + ra * 1000; throw new Error('QuantWheel 429, again in ' + ra + ' s'); }
    if (!r.ok) throw new Error(`QuantWheel ${und}: HTTP ${r.status} ${(await r.text()).slice(0, 120)}`);
    const j = await r.json(), bars = (Array.isArray(j.bars) ? j.bars : []).filter((b) => Array.isArray(b) && Number(b[0]) > 0);
    S.bars.set(und, bars.map(qwBucket));
    S.asOf[und] = Date.parse(j.asOf) || Date.now(); S.at[und] = Date.now();
    return bars.length;
  }
  // every ETF side by side; one failing does not stop the others
  async function round(unds, now = Date.now()) {
    if (S.busy || now < S.slowTill || !String(env.QW_KEY || '').trim()) return;
    S.busy = true; S.last = now;
    try {
      const res = await Promise.allSettled(unds.map(poll));
      const bad = res.find((x) => x.status === 'rejected');
      S.polls++; if (bad) { S.fails++; S.err = String(bad.reason && bad.reason.message || bad.reason); } else S.err = '';
    } finally { S.busy = false; }
  }
  // fresh: the bars were read in the last 3 min and the source says they are recent
  const fresh = (und, now = Date.now()) => !!S.bars.get(und) && now - (S.at[und] || 0) < 180e3;
  const since = (und, t0) => (S.bars.get(und) || []).filter((b) => b.t >= t0);
  // the finished minutes not written yet: [und, bucket] (the minute still forming is left for the next look)
  function toWrite(now = Date.now()) {
    const out = [], cur = Math.floor(now / 60000) * 60;
    for (const [und, list] of S.bars) {
      const w = S.written[und] || 0;
      for (const b of list) if (b.t > w && b.t < cur - 60) out.push([und, b]);
      const done = list.filter((b) => b.t < cur - 60);
      if (done.length) S.written[und] = Math.max(w, done[done.length - 1].t);
    }
    return out;
  }
  const state = () => ({ on: !!String(env.QW_KEY || '').trim(), err: S.err || null, polls: S.polls, fails: S.fails,
    lastSec: S.last ? Math.round((Date.now() - S.last) / 1000) : null,
    und: Object.fromEntries([...S.bars].map(([u, l]) => [u, { bars: l.length, lagSec: Math.round((Date.now() - (S.asOf[u] || 0)) / 1000), last: l[l.length - 1] || null }])) });
  return { S, poll, round, fresh, since, toWrite, state };
}
