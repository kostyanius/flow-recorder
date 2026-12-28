// Spicytrade (spicy.trade): tastytrade's live option chains and quotes over MCP (JSON-RPC over HTTP), for a live
// options flow - the GEX job's flow comes from Alpaca's free feed, 15 minutes late.
// Sign-in: OAuth 2.1 with PKCE; the app registers itself once (dynamic client registration) with its own return
// address: http://localhost:8080/spicy on the desktop (caught by the app), mytrading://spicy/callback on the phone.
// The tokens stay on the device (cfg.spicy is not synced between devices).
const BASE = 'https://spicy.trade';
// the tool endpoint: /mcp (the site's main one) or /mcp/member (the one this was built on); 0.99.266: /mcp/member began
// to answer 403 to valid tokens, so the other one is tried, and the one that works is kept (cfg.spicy.ep)
const EPS = [BASE + '/mcp', BASE + '/mcp/member'];
const AUTH = BASE + '/api/auth/oauth2';
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const rnd = (n) => b64u(crypto.getRandomValues(new Uint8Array(n)));

// getCfg: the app's settings object as it is NOW - boot replaces it after this module is set up (a captured object
// was the empty one of the start, and saving it wiped every other setting)
// toolOrigin: the Origin of the tool calls - left out: the app's own choice below; null: none at all (the recorder on
// Cloudflare, a server)
export function createSpicy({ getCfg, saveCfg: save, fetchFn, authFetch = fetchFn, toolOrigin }) {
  const st = () => { const c = getCfg(); return (c.spicy = c.spicy || {}); };
  const saveCfg = () => save(getCfg());
  const ep = () => (EPS.includes(st().ep) ? st().ep : EPS[0]);
  const form = (o) => Object.entries(o).filter(([, v]) => v != null).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
  // the site's sign-in server refuses a POST that carries cookies from any other origin ("Invalid origin", 403): the
  // phone's native HTTP (CapacitorHttp) shares the cookie store and says it comes from the app's localhost - so the
  // requests name the site itself as their origin; on the desktop they go by the webview's fetch (no cookie store; the
  // sign-in server allows any origin), the tool calls by the Rust HTTP (the MCP endpoint has no CORS for the browser)
  async function post(url, body, headers) {
    const r = await authFetch(url, { method: 'POST', headers: { ...headers, Origin: BASE }, body });
    const txt = await r.text();
    return { status: r.status, txt };
  }
  async function register(redirect) {
    if (st().cid && st().redir === redirect) return st().cid;
    const { status, txt } = await post(AUTH + '/register', JSON.stringify({ client_name: 'MyTerminal', redirect_uris: [redirect],
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: 'openid profile email offline_access' }),
      { 'Content-Type': 'application/json' });
    let j = {}; try { j = JSON.parse(txt || '{}'); } catch (e) { /* not JSON */ }
    if (status >= 300 || !j.client_id) throw new Error(j.error_description || j.error || j.message || ('register HTTP ' + status));
    st().cid = j.client_id; st().redir = redirect; saveCfg();
    return j.client_id;
  }
  // the address to open in the browser
  async function loginUrl(redirect) {
    const cid = await register(redirect), v = rnd(48), state = rnd(16);
    const ch = b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v)));
    st().pk = { v, state }; saveCfg();
    const url = AUTH + '/authorize?' + form({ response_type: 'code', client_id: cid, redirect_uri: redirect, code_challenge: ch, code_challenge_method: 'S256',
      scope: 'openid profile email offline_access', state, resource: ep(), prompt: 'consent' });
    // the endpoint answers with JSON {redirect, url}: the signed request for the site's own sign-in / consent page,
    // which a browser would show as text - open that page instead
    try { const r = await fetchFn(url, { method: 'GET' }), j = JSON.parse(await r.text()); if (j?.url) return new URL(j.url, BASE).href; } catch (e) { /* a page: open it as is */ }
    return url;
  }
  async function tokenReq(body) {
    const { status, txt } = await post(AUTH + '/token', form({ ...body, client_id: st().cid, resource: ep() }), { 'Content-Type': 'application/x-www-form-urlencoded' });
    let j = {}; try { j = JSON.parse(txt || '{}'); } catch (e) { /* not JSON */ }
    if (status >= 300 || !j.access_token) throw new Error(j.error_description || j.message || j.error || ('token HTTP ' + status));
    st().access = j.access_token; st().exp = Date.now() + Number(j.expires_in || 3600) * 1000;
    if (j.refresh_token) st().refresh = j.refresh_token;
    saveCfg();
  }
  // the return address with ?code=...&state=...
  async function finish(url) {
    const q = new URL(String(url).replace(/^mytrading:\/\//, 'https://x/')).searchParams;
    if (q.get('error')) throw new Error(q.get('error_description') || q.get('error'));
    const pk = st().pk;
    if (!q.get('code') || !pk || q.get('state') !== pk.state) throw new Error('state');
    await tokenReq({ grant_type: 'authorization_code', code: q.get('code'), redirect_uri: st().redir, code_verifier: pk.v });
    delete st().pk; saveCfg();
  }
  const signedIn = () => !!(st().refresh || st().access);
  function signOut() { for (const k of ['access', 'refresh', 'exp', 'pk']) delete st()[k]; saveCfg(); }
  let refreshing = null;
  async function token(force) {
    if (!force && st().access && Date.now() < (st().exp || 0) - 60000) return st().access;
    if (!st().refresh) throw new Error('signed out');
    refreshing = refreshing || tokenReq({ grant_type: 'refresh_token', refresh_token: st().refresh }).finally(() => { refreshing = null; });
    await refreshing;
    return st().access;
  }
  let seq = 1;
  const sess = {};   // MCP session ids per endpoint (a server that asks for an "initialize" first)
  async function rpc(url, tok, body) {
    // Origin: the tool endpoint refuses both the desktop webview's (http://tauri.localhost) and the site's own
    // (https://spicy.trade) with "Invalid Origin" (0.99.268-270); a request with none is a plain client (as Claude's own
    // connector, which works): on the desktop it is sent empty, which the HTTP plugin drops (0.99.271)
    const desk = typeof window !== 'undefined' && !!window.__TAURI__;
    const h = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + tok, 'MCP-Protocol-Version': '2025-06-18' };
    const org = toolOrigin !== undefined ? toolOrigin : desk ? '' : BASE;
    if (org !== null) h.Origin = org;
    if (sess[url]) h['Mcp-Session-Id'] = sess[url];
    const r = await fetchFn(url, { method: 'POST', headers: h, body: JSON.stringify(body) });
    const txt = await r.text();
    try { const sid = r.headers?.get?.('mcp-session-id'); if (sid) sess[url] = sid; } catch (e) { /* not readable */ }
    return { status: r.status, txt };
  }
  const why = (txt) => { let w = ''; try { const e = JSON.parse(txt); w = e.error_description || e.error?.message || e.message || (typeof e.error === 'string' ? e.error : ''); } catch (e) { w = String(txt || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(); } return String(w).slice(0, 160); };
  async function initialize(url, tok) {
    delete sess[url];
    const r = await rpc(url, tok, { jsonrpc: '2.0', id: seq++, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'MyTerminal', version: '1' } } });
    if (r.status < 300) await rpc(url, tok, { jsonrpc: '2.0', method: 'notifications/initialized' }).catch(() => {});
    return r.status;
  }
  // one tool call; its JSON result (the server answers as an event stream: "data: {...}")
  async function call(name, args, tries = 0) {
    const url = ep(), tok = await token();
    let r = await rpc(url, tok, { jsonrpc: '2.0', id: seq++, method: 'tools/call', params: { name, arguments: args } });
    // a server that wants a session: initialize once, then the call again
    if ((r.status === 400 || r.status === 404) && /session|initiali[sz]e/i.test(r.txt) && tries < 3) { await initialize(url, tok); return call(name, args, tries + 1); }
    if (r.status === 401 && tries < 1) { await token(true); return call(name, args, tries + 1); }
    if (r.status === 401) { signOut(); throw new Error('signed out'); }
    // 403 to a valid token: the other endpoint, with a token for it (the token names the endpoint it is for)
    if (r.status === 403 && tries < 2) {
      const other = EPS.find(x => x !== url);
      st().ep = other; saveCfg();
      try { await token(true); } catch (e) { /* the call below says why */ }
      return call(name, args, tries + 1);
    }
    if (r.status >= 300) throw new Error('HTTP ' + r.status + (why(r.txt) ? ': ' + why(r.txt) : ''));
    const line = r.txt.split('\n').map(l => l.replace(/^data:\s*/, '')).find(l => l.startsWith('{'));
    const j = JSON.parse(line || r.txt);
    if (j.error) {
      // the session ran out on the server: a new one
      if (/session/i.test(j.error.message || '') && tries < 3) { await initialize(url, tok); return call(name, args, tries + 1); }
      throw new Error(j.error.message || 'MCP error');
    }
    const res = j.result || {};
    const text = (res.content || []).find(c => c.type === 'text')?.text || '';
    if (res.isError) throw new Error(text.slice(0, 200) || 'tool error');
    return res.structuredContent || JSON.parse(text || '{}');
  }
  return { loginUrl, finish, signedIn, signOut, call };
}

// The live flow of one underlying (QQQ / SPY / DIA / GLD): every minute the nearest strikes of its two nearest
// expirations (volume, open interest) and their quotes. The volume added since the last look is the minute's trades;
// the side of the trades is not given, so the quote tick decides it (the option's mid up = bought, down = sold, flat =
// the contract's last side, none yet = half and half) - the same tick rule as the job's net flow, on quotes.
// Its premium (volume x mid x 100) goes into 1-minute buckets { t, cb, cs, pb, ps } like the job's netflow.csv.
const NY = 'America/New_York';
const occ = (s) => { const m = /^(\S+)\s*(\d{6})([CP])(\d{8})$/.exec(String(s || '').trim()); return m ? `20${m[2].slice(0, 2)}-${m[2].slice(2, 4)}-${m[2].slice(4)}|${m[3]}|${Number(m[4]) / 1000}` : ''; };
// (Dec 2026) Spicytrade renamed its tools: find_option_contracts -> read_options, read_instrument_quotes -> read_market
// (the same arguments and answers); the old names are tried when the new ones are not there (an older server)
const TOOLS = { opts: ['read_options', 'find_option_contracts'], quotes: ['read_market', 'read_instrument_quotes'] };
async function callTool(sp, kind, args) {
  let err;
  for (const name of TOOLS[kind]) {
    try { return await sp.call(name, kind === 'quotes' && args.symbols && name === 'read_market' ? { ...args, include: ['quotes'] } : args); }
    catch (e) { err = e; if (!/not found|unknown tool/i.test(e.message || '')) throw e; }
  }
  throw err;
}
export function createLiveFlow(sp, nyDayOf) {
  const U = new Map();
  async function poll(und) {
    let s = U.get(und);
    const day = nyDayOf(Date.now() / 1000);
    if (!s || s.day !== day) { s = { day, exps: null, prev: new Map(), buckets: new Map(), bucketsD: new Map(), moves: new Map() }; U.set(und, s); }
    if (!s.exps) {
      const r = await callTool(sp, 'opts', { underlying: und });
      const today = new Date((day * 86400 + 43200) * 1000).toISOString().slice(0, 10);
      s.exps = (r.expirationDates || []).filter(d => d >= today).slice(0, 2);
      if (!s.exps.length) throw new Error(und + ': no expirations');
    }
    const q = await callTool(sp, 'quotes', { symbols: [und] }), u = (q.quotes || [])[0] || {};
    const spot = Number(u.mid || u.price || ((Number(u.bid) + Number(u.ask)) / 2));
    if (!(spot > 0)) throw new Error(und + ': no price');
    // the calls of one look side by side, not one after another (0.99.277: six calls in a row per ETF, a round of four
    // ETFs took most of a minute - the recorder looked once a minute instead of every 10 s)
    const cons = [];
    for (const r of await Promise.all(s.exps.map(e => callTool(sp, 'opts', { underlying: und, expiry: e, nearStrike: spot })))) for (const c of r.contracts || []) cons.push(c);
    const mids = new Map(), parts = [];
    for (let i = 0; i < cons.length; i += 40) parts.push(cons.slice(i, i + 40).map(c => ({ underlying: und, expiry: c.expirationDate, optionType: c.optionType, strike: c.strikePrice })));
    for (const r of await Promise.all(parts.map(part => callTool(sp, 'quotes', { contracts: part })))) {
      for (const x of r.quotes || []) { const k = occ(x.symbol), m = Number(x.mid) || (Number(x.bid) + Number(x.ask)) / 2; if (k && m > 0) mids.set(k, m); }
    }
    // the minute of the middle of the window since the last look (0.99.269: it was labelled with the minute of the look,
    // up to a minute late against the job's buckets; 0.99.270: looks every 10 s for the shown ETF - the window's own middle)
    // a look after a pause (the app in the background, the phone asleep, a failed look): the volume traded over all of
    // it would land in one minute - a cliff in the line (0.99.272); such a look only takes the new starting point
    const now = Date.now(), gap = !!s.lastAt && now - s.lastAt > 90e3, mid = s.lastAt && !gap ? (s.lastAt + now) / 2 : now - 30000;
    s.lastAt = now;
    const bt = Math.floor(mid / 60000) * 60;
    // 0.99.274, the second way (bd, beside the first, compared with the job in the log): an option's price moves mostly
    // with its underlying, not with its own trades - QQQ up a few cents, the calls dearer, which the first way read as
    // calls bought. Here the part the underlying explains (delta x its move) is taken off first; what is left is the
    // contract's own buying / selling. The delta from the prices themselves: the slope of the price over the strikes
    // next to it, of the same expiration and kind (dV/dK ~ minus delta for a short-dated option), no extra calls.
    const byExp = new Map();
    for (const c of cons) { const g = `${c.expirationDate}|${c.optionType}`, m = mids.get(`${g}|${Number(c.strikePrice)}`); if (m > 0) (byExp.get(g) || byExp.set(g, []).get(g)).push([Number(c.strikePrice), m]); }
    for (const a of byExp.values()) a.sort((x, y) => x[0] - y[0]);
    const deltaOf = (c) => {
      const a = byExp.get(`${c.expirationDate}|${c.optionType}`) || [], K = Number(c.strikePrice), i = a.findIndex(x => x[0] === K);
      if (i < 0 || a.length < 2) return 0;
      const lo = a[Math.max(0, i - 1)], hi = a[Math.min(a.length - 1, i + 1)];
      if (hi[0] === lo[0]) return 0;
      return Math.max(-1, Math.min(1, -(hi[1] - lo[1]) / (hi[0] - lo[0])));
    };
    const dS = s.prevSpot > 0 ? spot - s.prevSpot : 0;
    let b = null, bd = null;
    const add = (map, cur, bucketT, c, side, prem) => {
      cur = cur || map.get(bucketT) || { t: bucketT, cb: 0, cs: 0, pb: 0, ps: 0 };
      const [kb, ks] = c.optionType === 'C' ? ['cb', 'cs'] : ['pb', 'ps'];
      if (side > 0) cur[kb] += prem; else if (side < 0) cur[ks] += prem; else { cur[kb] += prem / 2; cur[ks] += prem / 2; }
      return cur;
    };
    for (const c of cons) {
      const k = `${c.expirationDate}|${c.optionType}|${Number(c.strikePrice)}`, mid = mids.get(k), p = s.prev.get(k), vol = Number(c.volume) || 0;
      let side = p?.side || 0, sideD = p?.sideD || 0;
      if (p && mid > 0 && p.mid > 0) {
        side = mid > p.mid + 1e-9 ? 1 : mid < p.mid - 1e-9 ? -1 : side;
        // what is left after the underlying's part; under half a cent: no news, the last side stays
        const rest = (mid - p.mid) - deltaOf(c) * dS;
        sideD = rest > 0.005 ? 1 : rest < -0.005 ? -1 : sideD;
      }
      if (p && !gap && vol > p.vol && mid > 0) {
        const prem = (vol - p.vol) * mid * (Number(c.sharesPerContract) || 100);
        b = add(s.buckets, b, bt, c, side, prem);
        bd = add(s.bucketsD, bd, bt, c, sideD, prem);
      }
      s.prev.set(k, { vol, mid: mid > 0 ? mid : p?.mid, side, sideD });
    }
    // the underlying's own move in the minute (0.99.319): the plainest guess of the side - "it went up, so bought" -
    // compared with the job in the log beside the two ways above, to see whether they know more than the price
    if (s.prevSpot > 0 && !gap) { const m = s.moves.get(bt) || { t: bt, d: 0 }; m.d += dS; s.moves.set(bt, m); }
    s.prevSpot = spot;
    if (b) s.buckets.set(bt, b);
    if (bd) s.bucketsD.set(bt, bd);
    s.at = Date.now(); s.n = cons.length;
    return { n: cons.length, buckets: [...s.buckets.values()], bucketsD: [...s.bucketsD.values()], moves: [...s.moves.values()] };
  }
  const net = (und) => [...(U.get(und)?.buckets.values() || [])];
  return { poll, net, NY };
}

// How well the live flow guessed the side: the minutes both the live flow and the job have (the job catches up 16 min
// later with every real trade), compared by the side ahead in that minute - bulls (calls bought + puts sold) against
// bears (calls sold + puts bought). Minutes where either side is nil in one of them are left out.
export function liveAgree(job, live) {
  const J = new Map((job || []).map(r => [r.t, r]));
  const side = (r) => Math.sign((r.cb + r.ps) - (r.cs + r.pb));
  let n = 0, same = 0;
  for (const l of live || []) {
    const j = J.get(l.t); if (!j) continue;
    const a = side(l), b = side(j); if (!a || !b) continue;
    n++; if (a === b) same++;
  }
  return { n, same };
}
