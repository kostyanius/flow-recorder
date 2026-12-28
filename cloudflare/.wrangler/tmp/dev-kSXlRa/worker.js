var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/worker.js
import { DurableObject } from "cloudflare:workers";

// src/stats.js
var HL_OF = { QQQ: "xyz:XYZ100", GLD: "xyz:GOLD", SPY: "xyz:SP500" };
var OPEN = 570;
var CLOSE = 960;
var WIN = 30;
var STEP = 5;
function netByMinute(rows, day0) {
  const m = /* @__PURE__ */ new Map();
  for (const r of rows) {
    const k = Math.floor((r.t - day0) / 60);
    if (k < OPEN || k >= CLOSE) continue;
    m.set(k, (m.get(k) || 0) + (r.cb - r.cs) - (r.pb - r.ps));
  }
  return m;
}
__name(netByMinute, "netByMinute");
function hlByMinute(trades, day0) {
  const net = /* @__PURE__ */ new Map(), px = /* @__PURE__ */ new Map();
  for (const x of trades) {
    const k = Math.floor((x.t / 1e3 - day0) / 60);
    if (k < OPEN - WIN || k >= CLOSE + 31) continue;
    const v = x.px * x.sz;
    net.set(k, (net.get(k) || 0) + (x.buy ? v : -v));
    px.set(k, x.px);
  }
  return { net, px };
}
__name(hlByMinute, "hlByMinute");
function agree(a, b, step) {
  const sa = /* @__PURE__ */ new Map(), sb = /* @__PURE__ */ new Map();
  for (const [k, v] of a) sa.set(Math.floor(k / step), (sa.get(Math.floor(k / step)) || 0) + v);
  for (const [k, v] of b) sb.set(Math.floor(k / step), (sb.get(Math.floor(k / step)) || 0) + v);
  let n = 0, same = 0;
  for (const [k, v] of sa) {
    const w = sb.get(k);
    if (!v || !w) continue;
    n++;
    if (Math.sign(v) === Math.sign(w)) same++;
  }
  return { n, same };
}
__name(agree, "agree");
var priceAt = /* @__PURE__ */ __name((px, k) => {
  for (let j = k; j >= k - 10; j--) if (px.has(j)) return px.get(j);
  return null;
}, "priceAt");
function predict(net, px, h) {
  let n = 0, hit = 0, bp = 0;
  for (let t = OPEN + WIN; t + h <= CLOSE; t += STEP) {
    let s = 0, have = 0;
    for (let k = t - WIN; k < t; k++) if (net.has(k)) {
      s += net.get(k);
      have++;
    }
    if (have < WIN / 3 || !s) continue;
    const p0 = priceAt(px, t - 1), p1 = priceAt(px, t + h - 1);
    if (!(p0 > 0) || !(p1 > 0) || p1 === p0) continue;
    n++;
    if (Math.sign(p1 - p0) === Math.sign(s)) hit++;
    bp += Math.sign(s) * (p1 - p0) / p0 * 1e4;
  }
  return { n, hit, bp: +bp.toFixed(2) };
}
__name(predict, "predict");
function dayStats(src, day0) {
  const H = src.hl ? hlByMinute(src.hl, day0) : { net: /* @__PURE__ */ new Map(), px: /* @__PURE__ */ new Map() };
  const S = { hl: H.net, sp: netByMinute(src.sp || [], day0), al: netByMinute(src.al || [], day0) };
  const px = new Map(H.px);
  if (!px.size) {
    for (const r of src.al || []) if (r.spot > 0) px.set(Math.floor((r.t - day0) / 60), r.spot);
  }
  const inSess = /* @__PURE__ */ __name((m) => [...m.keys()].filter((k) => k >= OPEN && k < CLOSE).length, "inSess");
  const out = { n: {}, agree: {}, pred: {} };
  for (const k of ["hl", "sp", "al"]) out.n[k] = inSess(S[k]);
  for (const [a, b] of [["hl", "sp"], ["hl", "al"], ["sp", "al"]]) {
    if (!out.n[a] || !out.n[b]) continue;
    const sess = /* @__PURE__ */ __name((m) => new Map([...m].filter(([k]) => k >= OPEN && k < CLOSE)), "sess");
    out.agree[a + "_" + b] = { m1: agree(sess(S[a]), sess(S[b]), 1), m5: agree(sess(S[a]), sess(S[b]), 5) };
  }
  for (const k of ["hl", "sp", "al"]) if (out.n[k] >= 60 && px.size) out.pred[k] = { h15: predict(S[k], px, 15), h30: predict(S[k], px, 30) };
  return out;
}
__name(dayStats, "dayStats");
function sumStats(rows) {
  const acc = {};
  for (const r of rows) {
    const a = acc[r.und] || (acc[r.und] = { days: 0, agree: {}, pred: {} });
    a.days++;
    for (const [p, v] of Object.entries(r.s.agree || {})) {
      const x = a.agree[p] || (a.agree[p] = { m1: [0, 0], m5: [0, 0] });
      for (const w of ["m1", "m5"]) {
        x[w][0] += v[w].same;
        x[w][1] += v[w].n;
      }
    }
    for (const [k, v] of Object.entries(r.s.pred || {})) {
      const x = a.pred[k] || (a.pred[k] = { h15: [0, 0, 0], h30: [0, 0, 0] });
      for (const h of ["h15", "h30"]) {
        x[h][0] += v[h].hit;
        x[h][1] += v[h].n;
        x[h][2] += v[h].bp;
      }
    }
  }
  const pc = /* @__PURE__ */ __name((a, b) => b ? Math.round(1e3 * a / b) / 10 : null, "pc");
  for (const a of Object.values(acc)) {
    for (const p of Object.keys(a.agree)) {
      const x = a.agree[p];
      a.agree[p] = { m1: pc(...x.m1), m5: pc(...x.m5), n: x.m1[1] };
    }
    for (const k of Object.keys(a.pred)) {
      const x = a.pred[k];
      a.pred[k] = Object.fromEntries(["h15", "h30"].map((h) => [h, { hit: pc(x[h][0], x[h][1]), n: x[h][1], bp: x[h][1] ? +(x[h][2] / x[h][1]).toFixed(2) : null }]));
    }
  }
  return acc;
}
__name(sumStats, "sumStats");

// src/lib.js
var DEFAULT_COINS = "xyz:GOLD,xyz:SILVER,xyz:XYZ100,xyz:SP500,BTC,ETH";
var splitCoins = /* @__PURE__ */ __name((s) => String(s || DEFAULT_COINS).split(",").map((x) => x.trim()).filter(Boolean), "splitCoins");
var tradeOf = /* @__PURE__ */ __name((x) => ({ t: Number(x.time), px: Number(x.px), sz: Number(x.sz), buy: x.side === "B", tid: x.tid != null ? String(x.tid) : x.hash || "" }), "tradeOf");
function chunkOf(list) {
  let t0 = Infinity, t1 = -Infinity;
  const lines = list.map((x) => {
    if (x.t < t0) t0 = x.t;
    if (x.t > t1) t1 = x.t;
    return `${x.t},${x.px},${x.sz},${x.buy ? 1 : 0},${x.tid || ""}`;
  });
  return { t0, t1, n: list.length, data: lines.join("\n") };
}
__name(chunkOf, "chunkOf");
function parseChunk(data) {
  const out = [];
  for (const l of String(data).split("\n")) {
    const p = l.split(",");
    if (p.length < 4) continue;
    const t = Number(p[0]), px = Number(p[1]), sz = Number(p[2]);
    if (Number.isFinite(t) && Number.isFinite(px) && Number.isFinite(sz)) out.push({ t, px, sz, buy: p[3] === "1", tid: p[4] || "" });
  }
  return out;
}
__name(parseChunk, "parseChunk");
var csvOf = /* @__PURE__ */ __name((list) => list.map((x) => `${x.t},${x.px},${x.sz},${x.buy ? 1 : 0}`).join("\n"), "csvOf");
var NYF = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
function nyOffsetMs(ms) {
  const p = Object.fromEntries(NYF.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return asUtc - Math.floor(ms / 1e3) * 1e3;
}
__name(nyOffsetMs, "nyOffsetMs");
var nyDayOf = /* @__PURE__ */ __name((sec) => Math.floor((sec + nyOffsetMs(sec * 1e3) / 1e3) / 86400), "nyDayOf");
function usSession(ms) {
  const l = ms + nyOffsetMs(ms), d = new Date(l).getUTCDay(), m = Math.floor((l % 864e5 + 864e5) % 864e5 / 6e4);
  return d >= 1 && d <= 5 && m >= 9 * 60 + 25 && m < 16 * 60 + 20;
}
__name(usSession, "usSession");
var nyDayStart = /* @__PURE__ */ __name((ms) => nyDayOf(ms / 1e3) * 864e5 - nyOffsetMs(ms), "nyDayStart");

// src/spicy.js
var BASE = "https://spicy.trade";
var EPS = [BASE + "/mcp", BASE + "/mcp/member"];
var AUTH = BASE + "/api/auth/oauth2";
var b64u = /* @__PURE__ */ __name((buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""), "b64u");
var rnd = /* @__PURE__ */ __name((n) => b64u(crypto.getRandomValues(new Uint8Array(n))), "rnd");
function createSpicy({ getCfg, saveCfg: save, fetchFn, authFetch = fetchFn, toolOrigin }) {
  const st = /* @__PURE__ */ __name(() => {
    const c = getCfg();
    return c.spicy = c.spicy || {};
  }, "st");
  const saveCfg = /* @__PURE__ */ __name(() => save(getCfg()), "saveCfg");
  const ep = /* @__PURE__ */ __name(() => EPS.includes(st().ep) ? st().ep : EPS[0], "ep");
  const form = /* @__PURE__ */ __name((o) => Object.entries(o).filter(([, v]) => v != null).map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v)).join("&"), "form");
  async function post(url, body, headers) {
    const r = await authFetch(url, { method: "POST", headers: { ...headers, Origin: BASE }, body });
    const txt = await r.text();
    return { status: r.status, txt };
  }
  __name(post, "post");
  async function register(redirect) {
    if (st().cid && st().redir === redirect) return st().cid;
    const { status, txt } = await post(
      AUTH + "/register",
      JSON.stringify({
        client_name: "MyTerminal",
        redirect_uris: [redirect],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: "openid profile email offline_access"
      }),
      { "Content-Type": "application/json" }
    );
    let j = {};
    try {
      j = JSON.parse(txt || "{}");
    } catch (e) {
    }
    if (status >= 300 || !j.client_id) throw new Error(j.error_description || j.error || j.message || "register HTTP " + status);
    st().cid = j.client_id;
    st().redir = redirect;
    saveCfg();
    return j.client_id;
  }
  __name(register, "register");
  async function loginUrl(redirect) {
    const cid = await register(redirect), v = rnd(48), state = rnd(16);
    const ch = b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)));
    st().pk = { v, state };
    saveCfg();
    const url = AUTH + "/authorize?" + form({
      response_type: "code",
      client_id: cid,
      redirect_uri: redirect,
      code_challenge: ch,
      code_challenge_method: "S256",
      scope: "openid profile email offline_access",
      state,
      resource: ep(),
      prompt: "consent"
    });
    try {
      const r = await fetchFn(url, { method: "GET" }), j = JSON.parse(await r.text());
      if (j?.url) return new URL(j.url, BASE).href;
    } catch (e) {
    }
    return url;
  }
  __name(loginUrl, "loginUrl");
  async function tokenReq(body) {
    const { status, txt } = await post(AUTH + "/token", form({ ...body, client_id: st().cid, resource: ep() }), { "Content-Type": "application/x-www-form-urlencoded" });
    let j = {};
    try {
      j = JSON.parse(txt || "{}");
    } catch (e) {
    }
    if (status >= 300 || !j.access_token) throw new Error(j.error_description || j.message || j.error || "token HTTP " + status);
    st().access = j.access_token;
    st().exp = Date.now() + Number(j.expires_in || 3600) * 1e3;
    if (j.refresh_token) st().refresh = j.refresh_token;
    saveCfg();
  }
  __name(tokenReq, "tokenReq");
  async function finish(url) {
    const q = new URL(String(url).replace(/^mytrading:\/\//, "https://x/")).searchParams;
    if (q.get("error")) throw new Error(q.get("error_description") || q.get("error"));
    const pk = st().pk;
    if (!q.get("code") || !pk || q.get("state") !== pk.state) throw new Error("state");
    await tokenReq({ grant_type: "authorization_code", code: q.get("code"), redirect_uri: st().redir, code_verifier: pk.v });
    delete st().pk;
    saveCfg();
  }
  __name(finish, "finish");
  const signedIn = /* @__PURE__ */ __name(() => !!(st().refresh || st().access), "signedIn");
  function signOut() {
    for (const k of ["access", "refresh", "exp", "pk"]) delete st()[k];
    saveCfg();
  }
  __name(signOut, "signOut");
  let refreshing = null;
  async function token(force) {
    if (!force && st().access && Date.now() < (st().exp || 0) - 6e4) return st().access;
    if (!st().refresh) throw new Error("signed out");
    refreshing = refreshing || tokenReq({ grant_type: "refresh_token", refresh_token: st().refresh }).finally(() => {
      refreshing = null;
    });
    await refreshing;
    return st().access;
  }
  __name(token, "token");
  let seq = 1;
  const sess = {};
  async function rpc(url, tok, body) {
    const desk = typeof window !== "undefined" && !!window.__TAURI__;
    const h = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer " + tok, "MCP-Protocol-Version": "2025-06-18" };
    const org = toolOrigin !== void 0 ? toolOrigin : desk ? "" : BASE;
    if (org !== null) h.Origin = org;
    if (sess[url]) h["Mcp-Session-Id"] = sess[url];
    const r = await fetchFn(url, { method: "POST", headers: h, body: JSON.stringify(body) });
    const txt = await r.text();
    try {
      const sid = r.headers?.get?.("mcp-session-id");
      if (sid) sess[url] = sid;
    } catch (e) {
    }
    return { status: r.status, txt };
  }
  __name(rpc, "rpc");
  const why = /* @__PURE__ */ __name((txt) => {
    let w = "";
    try {
      const e = JSON.parse(txt);
      w = e.error_description || e.error?.message || e.message || (typeof e.error === "string" ? e.error : "");
    } catch (e) {
      w = String(txt || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    }
    return String(w).slice(0, 160);
  }, "why");
  async function initialize(url, tok) {
    delete sess[url];
    const r = await rpc(url, tok, { jsonrpc: "2.0", id: seq++, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "MyTerminal", version: "1" } } });
    if (r.status < 300) await rpc(url, tok, { jsonrpc: "2.0", method: "notifications/initialized" }).catch(() => {
    });
    return r.status;
  }
  __name(initialize, "initialize");
  async function call(name, args, tries = 0) {
    const url = ep(), tok = await token();
    let r = await rpc(url, tok, { jsonrpc: "2.0", id: seq++, method: "tools/call", params: { name, arguments: args } });
    if ((r.status === 400 || r.status === 404) && /session|initiali[sz]e/i.test(r.txt) && tries < 3) {
      await initialize(url, tok);
      return call(name, args, tries + 1);
    }
    if (r.status === 401 && tries < 1) {
      await token(true);
      return call(name, args, tries + 1);
    }
    if (r.status === 401) {
      signOut();
      throw new Error("signed out");
    }
    if (r.status === 403 && tries < 2) {
      const other = EPS.find((x) => x !== url);
      st().ep = other;
      saveCfg();
      try {
        await token(true);
      } catch (e) {
      }
      return call(name, args, tries + 1);
    }
    if (r.status >= 300) throw new Error("HTTP " + r.status + (why(r.txt) ? ": " + why(r.txt) : ""));
    const line = r.txt.split("\n").map((l) => l.replace(/^data:\s*/, "")).find((l) => l.startsWith("{"));
    const j = JSON.parse(line || r.txt);
    if (j.error) {
      if (/session/i.test(j.error.message || "") && tries < 3) {
        await initialize(url, tok);
        return call(name, args, tries + 1);
      }
      throw new Error(j.error.message || "MCP error");
    }
    const res = j.result || {};
    const text = (res.content || []).find((c) => c.type === "text")?.text || "";
    if (res.isError) throw new Error(text.slice(0, 200) || "tool error");
    return res.structuredContent || JSON.parse(text || "{}");
  }
  __name(call, "call");
  return { loginUrl, finish, signedIn, signOut, call };
}
__name(createSpicy, "createSpicy");
var NY = "America/New_York";
var occ = /* @__PURE__ */ __name((s) => {
  const m = /^(\S+)\s*(\d{6})([CP])(\d{8})$/.exec(String(s || "").trim());
  return m ? `20${m[2].slice(0, 2)}-${m[2].slice(2, 4)}-${m[2].slice(4)}|${m[3]}|${Number(m[4]) / 1e3}` : "";
}, "occ");
var TOOLS = { opts: ["read_options", "find_option_contracts"], quotes: ["read_market", "read_instrument_quotes"] };
async function callTool(sp, kind, args) {
  let err;
  for (const name of TOOLS[kind]) {
    try {
      return await sp.call(name, kind === "quotes" && args.symbols && name === "read_market" ? { ...args, include: ["quotes"] } : args);
    } catch (e) {
      err = e;
      if (!/not found|unknown tool/i.test(e.message || "")) throw e;
    }
  }
  throw err;
}
__name(callTool, "callTool");
function createLiveFlow(sp, nyDayOf2) {
  const U = /* @__PURE__ */ new Map();
  async function poll(und) {
    let s = U.get(und);
    const day = nyDayOf2(Date.now() / 1e3);
    if (!s || s.day !== day) {
      s = { day, exps: null, prev: /* @__PURE__ */ new Map(), buckets: /* @__PURE__ */ new Map(), bucketsD: /* @__PURE__ */ new Map(), moves: /* @__PURE__ */ new Map() };
      U.set(und, s);
    }
    if (!s.exps) {
      const r = await callTool(sp, "opts", { underlying: und });
      const today = new Date((day * 86400 + 43200) * 1e3).toISOString().slice(0, 10);
      s.exps = (r.expirationDates || []).filter((d) => d >= today).slice(0, 2);
      if (!s.exps.length) throw new Error(und + ": no expirations");
    }
    const q = await callTool(sp, "quotes", { symbols: [und] }), u = (q.quotes || [])[0] || {};
    const spot = Number(u.mid || u.price || (Number(u.bid) + Number(u.ask)) / 2);
    if (!(spot > 0)) throw new Error(und + ": no price");
    const cons = [];
    for (const r of await Promise.all(s.exps.map((e) => callTool(sp, "opts", { underlying: und, expiry: e, nearStrike: spot })))) for (const c of r.contracts || []) cons.push(c);
    const mids = /* @__PURE__ */ new Map(), parts = [];
    for (let i = 0; i < cons.length; i += 40) parts.push(cons.slice(i, i + 40).map((c) => ({ underlying: und, expiry: c.expirationDate, optionType: c.optionType, strike: c.strikePrice })));
    for (const r of await Promise.all(parts.map((part) => callTool(sp, "quotes", { contracts: part })))) {
      for (const x of r.quotes || []) {
        const k = occ(x.symbol), m = Number(x.mid) || (Number(x.bid) + Number(x.ask)) / 2;
        if (k && m > 0) mids.set(k, m);
      }
    }
    const now = Date.now(), gap = !!s.lastAt && now - s.lastAt > 9e4, mid = s.lastAt && !gap ? (s.lastAt + now) / 2 : now - 3e4;
    s.lastAt = now;
    const bt = Math.floor(mid / 6e4) * 60;
    const byExp = /* @__PURE__ */ new Map();
    for (const c of cons) {
      const g = `${c.expirationDate}|${c.optionType}`, m = mids.get(`${g}|${Number(c.strikePrice)}`);
      if (m > 0) (byExp.get(g) || byExp.set(g, []).get(g)).push([Number(c.strikePrice), m]);
    }
    for (const a of byExp.values()) a.sort((x, y) => x[0] - y[0]);
    const deltaOf = /* @__PURE__ */ __name((c) => {
      const a = byExp.get(`${c.expirationDate}|${c.optionType}`) || [], K = Number(c.strikePrice), i = a.findIndex((x) => x[0] === K);
      if (i < 0 || a.length < 2) return 0;
      const lo = a[Math.max(0, i - 1)], hi = a[Math.min(a.length - 1, i + 1)];
      if (hi[0] === lo[0]) return 0;
      return Math.max(-1, Math.min(1, -(hi[1] - lo[1]) / (hi[0] - lo[0])));
    }, "deltaOf");
    const dS = s.prevSpot > 0 ? spot - s.prevSpot : 0;
    let b = null, bd = null;
    const add = /* @__PURE__ */ __name((map, cur, bucketT, c, side, prem) => {
      cur = cur || map.get(bucketT) || { t: bucketT, cb: 0, cs: 0, pb: 0, ps: 0 };
      const [kb, ks] = c.optionType === "C" ? ["cb", "cs"] : ["pb", "ps"];
      if (side > 0) cur[kb] += prem;
      else if (side < 0) cur[ks] += prem;
      else {
        cur[kb] += prem / 2;
        cur[ks] += prem / 2;
      }
      return cur;
    }, "add");
    for (const c of cons) {
      const k = `${c.expirationDate}|${c.optionType}|${Number(c.strikePrice)}`, mid2 = mids.get(k), p = s.prev.get(k), vol = Number(c.volume) || 0;
      let side = p?.side || 0, sideD = p?.sideD || 0;
      if (p && mid2 > 0 && p.mid > 0) {
        side = mid2 > p.mid + 1e-9 ? 1 : mid2 < p.mid - 1e-9 ? -1 : side;
        const rest = mid2 - p.mid - deltaOf(c) * dS;
        sideD = rest > 5e-3 ? 1 : rest < -5e-3 ? -1 : sideD;
      }
      if (p && !gap && vol > p.vol && mid2 > 0) {
        const prem = (vol - p.vol) * mid2 * (Number(c.sharesPerContract) || 100);
        b = add(s.buckets, b, bt, c, side, prem);
        bd = add(s.bucketsD, bd, bt, c, sideD, prem);
      }
      s.prev.set(k, { vol, mid: mid2 > 0 ? mid2 : p?.mid, side, sideD });
    }
    if (s.prevSpot > 0 && !gap) {
      const m = s.moves.get(bt) || { t: bt, d: 0 };
      m.d += dS;
      s.moves.set(bt, m);
    }
    s.prevSpot = spot;
    if (b) s.buckets.set(bt, b);
    if (bd) s.bucketsD.set(bt, bd);
    s.at = Date.now();
    s.n = cons.length;
    return { n: cons.length, buckets: [...s.buckets.values()], bucketsD: [...s.bucketsD.values()], moves: [...s.moves.values()] };
  }
  __name(poll, "poll");
  const net = /* @__PURE__ */ __name((und) => [...U.get(und)?.buckets.values() || []], "net");
  return { poll, net, NY };
}
__name(createLiveFlow, "createLiveFlow");

// src/netflow.js
var NF_UNDS = ["SPY", "QQQ", "DIA", "GLD"];
var NF_COLS = ["utc", "und", "spot", "call_buy", "call_sell", "put_buy", "put_sell", "call_vol", "put_vol", "trades"];
var D = "https://data.alpaca.markets";
var MULTI_LEG = new Set("fghijklmnopqrstuv");
var DTE_MAX = 7;
var BAND = 0.05;
var BUCKET = 60;
var CONTRACTS_MS = 15 * 6e4;
var iso = /* @__PURE__ */ __name((sec) => new Date(sec * 1e3).toISOString().replace(/\.\d{3}Z$/, "Z"), "iso");
var isPut = /* @__PURE__ */ __name((sym) => sym[sym.length - 9] === "P", "isPut");
function sideAgg(trades, last) {
  const agg = /* @__PURE__ */ new Map();
  let used = 0;
  for (const x of trades) {
    if (x.c && MULTI_LEG.has(String(x.c)[0])) continue;
    const prev = last[x.sym];
    const side = !prev ? 0 : x.p > prev[0] ? 1 : x.p < prev[0] ? -1 : prev[1];
    last[x.sym] = [x.p, side];
    if (!side) continue;
    const put = isPut(x.sym), bt = Math.floor(x.t / BUCKET) * BUCKET;
    let b = agg.get(bt);
    if (!b) agg.set(bt, b = [0, 0, 0, 0, 0, 0, 0]);
    b[(put ? 2 : 0) + (side > 0 ? 0 : 1)] += x.p * x.s * 100;
    b[put ? 5 : 4] += x.s;
    b[6]++;
    used++;
  }
  return { agg, used };
}
__name(sideAgg, "sideAgg");
var utcOf = /* @__PURE__ */ __name((sec) => new Date(sec * 1e3).toISOString().slice(0, 16).replace("T", " "), "utcOf");
function csvOfRows(rows) {
  return [NF_COLS.join(",")].concat(rows.map((r) => [utcOf(r.t), r.und, Number(r.spot).toFixed(2), ...[r.cb, r.cs, r.pb, r.ps, r.cv, r.pv, r.n].map((v) => Math.round(v))].join(","))).join("\n") + "\n";
}
__name(csvOfRows, "csvOfRows");
function createNetflow({ fetchFn, keys: keys2 }) {
  const cache2 = {};
  async function get(path, params) {
    const k = keys2();
    if (!k || !k.id || !k.secret) throw new Error("no Alpaca keys");
    const q = params ? "?" + new URLSearchParams(params).toString() : "";
    for (let i = 0; i < 3; i++) {
      const r = await fetchFn(D + path + q, { headers: { "APCA-API-KEY-ID": k.id, "APCA-API-SECRET-KEY": k.secret, accept: "application/json" } });
      if (r.status === 429 && i < 2) {
        await new Promise((res) => setTimeout(res, 5e3));
        continue;
      }
      const txt = await r.text();
      if (r.status >= 300) throw new Error(`${path}: HTTP ${r.status} ${txt.slice(0, 160)}`);
      return JSON.parse(txt);
    }
    return {};
  }
  __name(get, "get");
  async function spotOf(und) {
    const j = await get(`/v2/stocks/${und}/snapshot`, { feed: "iex" });
    const s = Number(j?.latestTrade?.p || j?.dailyBar?.c || 0);
    if (!(s > 0)) throw new Error(und + ": no spot");
    return s;
  }
  __name(spotOf, "spotOf");
  async function contracts(und, spot, dayIso) {
    const c = cache2[und];
    if (c && c.day === dayIso && Date.now() - c.at < CONTRACTS_MS) return c.syms;
    const lte = new Date(Date.parse(dayIso + "T00:00:00Z") + DTE_MAX * 864e5).toISOString().slice(0, 10);
    const base = { feed: "indicative", limit: "1000", expiration_date_lte: lte, strike_price_gte: (spot * (1 - BAND)).toFixed(2), strike_price_lte: (spot * (1 + BAND)).toFixed(2) };
    const out = [];
    let tok = null;
    for (let i = 0; i < 10; i++) {
      const j = await get(`/v1beta1/options/snapshots/${und}`, tok ? { ...base, page_token: tok } : base);
      out.push(...Object.keys(j.snapshots || {}));
      tok = j.next_page_token;
      if (!tok) break;
    }
    out.sort();
    cache2[und] = { at: Date.now(), day: dayIso, syms: out };
    return out;
  }
  __name(contracts, "contracts");
  async function trades(syms, start, end) {
    const out = [];
    for (let i = 0; i < syms.length; i += 100) {
      let tok = null;
      for (let k = 0; k < 50; k++) {
        const p = { symbols: syms.slice(i, i + 100).join(","), start: iso(start), end: iso(end), limit: "10000" };
        if (tok) p.page_token = tok;
        const j = await get("/v1beta1/options/trades", p);
        for (const [sym, arr] of Object.entries(j.trades || {})) for (const x of arr) out.push({ sym, t: Date.parse(x.t) / 1e3, p: Number(x.p), s: Number(x.s), c: x.c || "" });
        tok = j.next_page_token;
        if (!tok) break;
      }
    }
    out.sort((a, b) => a.t - b.t);
    return out;
  }
  __name(trades, "trades");
  async function step(und, st, end, openTs, dayIso) {
    let start = st && st.end || 0, last = st && st.last || {};
    if (start < openTs) {
      start = openTs;
      last = {};
    }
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
  __name(step, "step");
  return { step, get };
}
__name(createNetflow, "createNetflow");

// src/fbauth.js
var JWKS = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
var DEF_PROJECT = "myterminal-82be5";
var cache = { at: 0, keys: null };
var b64u2 = /* @__PURE__ */ __name((s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)), "b64u");
var jsonOf = /* @__PURE__ */ __name((s) => JSON.parse(new TextDecoder().decode(b64u2(s))), "jsonOf");
var looksJwt = /* @__PURE__ */ __name((t) => /^[\w-]+\.[\w-]+\.[\w-]+$/.test(t || ""), "looksJwt");
async function keys(fetchFn, now) {
  if (cache.keys && now - cache.at < 36e5) return cache.keys;
  const r = await fetchFn(JWKS);
  if (!r.ok) throw new Error("google keys: HTTP " + r.status);
  cache = { at: now, keys: (await r.json()).keys || [] };
  return cache.keys;
}
__name(keys, "keys");
async function verifyFirebase(tok, env = {}, fetchFn = fetch, now = Date.now()) {
  const [h, p, s] = String(tok).split(".");
  const head = jsonOf(h), pay = jsonOf(p);
  if (head.alg !== "RS256" || !head.kid) throw new Error("not a Firebase token");
  const project = env.FB_PROJECT || DEF_PROJECT, sec = now / 1e3;
  if (pay.aud !== project || pay.iss !== "https://securetoken.google.com/" + project) throw new Error("another project");
  if (!(pay.exp > sec)) throw new Error("expired");
  if (!(pay.iat <= sec + 300) || !pay.sub) throw new Error("bad times / no user");
  let key = (await keys(fetchFn, now)).find((k) => k.kid === head.kid);
  if (!key) {
    cache.at = 0;
    key = (await keys(fetchFn, now)).find((k) => k.kid === head.kid);
  }
  if (!key) throw new Error("unknown key");
  const ck = await crypto.subtle.importKey("jwk", key, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", ck, b64u2(s), new TextEncoder().encode(h + "." + p));
  if (!ok) throw new Error("bad signature");
  const allow = String(env.ALLOW_EMAILS || "").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
  const email = String(pay.email || "").toLowerCase();
  if (allow.length && !(email && pay.email_verified !== false && allow.includes(email))) throw new Error("this account is not allowed");
  return { uid: pay.sub, email };
}
__name(verifyFirebase, "verifyFirebase");

// src/usage.js
var FREE_READ = 5e6;
var FREE_WRITE = 1e5;
function labelOf(q) {
  const s = String(q).replace(/\s+/g, " ").trim();
  const verb = (s.match(/^(\w+)/) || ["", "?"])[1].toUpperCase();
  const tbl = (s.match(/\b(?:FROM|INTO|UPDATE|TABLE(?: IF NOT EXISTS)?|INDEX(?: IF NOT EXISTS)? \w+ ON)\s+(\w+)/i) || ["", ""])[1];
  const agg = /\bCOUNT\(|\bMIN\(|\bMAX\(|\bSUM\(/i.test(s) ? " agg" : "";
  return (verb + " " + tbl + agg).trim();
}
__name(labelOf, "labelOf");
function createUsage(now = Date.now()) {
  const u = { pend: [], min: /* @__PURE__ */ new Map(), day: new Date(now).toISOString().slice(0, 10), read: 0, written: 0, savedAt: 0 };
  u.wrap = (sql) => ({
    exec: /* @__PURE__ */ __name((q, ...a) => {
      const c = sql.exec(q, ...a);
      u.pend.push([labelOf(q), c]);
      if (u.pend.length > 5e3) u.flush();
      return c;
    }, "exec"),
    get databaseSize() {
      return sql.databaseSize;
    }
  });
  u.flush = (t = Date.now()) => {
    const day = new Date(t).toISOString().slice(0, 10);
    if (day !== u.day) {
      u.day = day;
      u.read = 0;
      u.written = 0;
    }
    for (const [k, c] of u.pend) {
      const r = Number(c && c.rowsRead) || 0, w = Number(c && c.rowsWritten) || 0;
      if (!r && !w) continue;
      const m = u.min.get(k) || { r: 0, w: 0, n: 0 };
      m.r += r;
      m.w += w;
      m.n++;
      u.min.set(k, m);
      u.read += r;
      u.written += w;
    }
    u.pend = [];
  };
  u.take = (t = Date.now()) => {
    u.flush(t);
    const per = [...u.min.entries()].map(([q, m]) => ({ q, rowsRead: m.r, rowsWritten: m.w, calls: m.n })).sort((a, b) => b.rowsRead - a.rowsRead);
    u.min = /* @__PURE__ */ new Map();
    return {
      per,
      rowsRead: per.reduce((s, x) => s + x.rowsRead, 0),
      rowsWritten: per.reduce((s, x) => s + x.rowsWritten, 0),
      day: u.day,
      dayRowsRead: u.read,
      dayRowsWritten: u.written,
      dayReadPct: Math.round(u.read / FREE_READ * 1e3) / 10,
      dayWritePct: Math.round(u.written / FREE_WRITE * 1e3) / 10
    };
  };
  u.load = (v) => {
    try {
      const o = JSON.parse(v);
      if (o && o.day === u.day) {
        u.read = Number(o.read) || 0;
        u.written = Number(o.written) || 0;
      }
    } catch (e) {
    }
  };
  u.dump = () => JSON.stringify({ day: u.day, read: u.read, written: u.written });
  return u;
}
__name(createUsage, "createUsage");

// src/qw.js
var QW_URL = "https://quantwheel.com/api/v1/flows";
function qwBucket(b) {
  const t = Number(b[0]), c = Number(b[1]) || 0, p = Number(b[2]) || 0;
  return { t: Math.floor(t / 60) * 60, cb: Math.max(c, 0), cs: Math.max(-c, 0), pb: Math.max(p, 0), ps: Math.max(-p, 0) };
}
__name(qwBucket, "qwBucket");
function qwAllowed(env, email) {
  const list = String(env.QW_EMAILS || String(env.ALLOW_EMAILS || "").split(",")[0] || "").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
  return !!email && list.includes(String(email).toLowerCase());
}
__name(qwAllowed, "qwAllowed");
function createQw(env, fetchFn = (u, o) => fetch(u, o)) {
  const S = { bars: /* @__PURE__ */ new Map(), asOf: {}, at: {}, err: "", polls: 0, fails: 0, slowTill: 0, busy: false, last: 0, written: {} };
  async function poll(und) {
    const r = await fetchFn(`${QW_URL}?symbol=${encodeURIComponent(und)}&resolution=1m`, { headers: { Authorization: "Bearer " + String(env.QW_KEY || "").trim(), Accept: "application/json" } });
    if (r.status === 429) {
      const ra = Number(r.headers && r.headers.get && r.headers.get("retry-after")) || 60;
      S.slowTill = Date.now() + ra * 1e3;
      throw new Error("QuantWheel 429, again in " + ra + " s");
    }
    if (!r.ok) throw new Error(`QuantWheel ${und}: HTTP ${r.status} ${(await r.text()).slice(0, 120)}`);
    const j = await r.json(), bars = (Array.isArray(j.bars) ? j.bars : []).filter((b) => Array.isArray(b) && Number(b[0]) > 0);
    S.bars.set(und, bars.map(qwBucket));
    S.asOf[und] = Date.parse(j.asOf) || Date.now();
    S.at[und] = Date.now();
    return bars.length;
  }
  __name(poll, "poll");
  async function round(unds, now = Date.now()) {
    if (S.busy || now < S.slowTill || !String(env.QW_KEY || "").trim()) return;
    S.busy = true;
    S.last = now;
    try {
      const res = await Promise.allSettled(unds.map(poll));
      const bad = res.find((x) => x.status === "rejected");
      S.polls++;
      if (bad) {
        S.fails++;
        S.err = String(bad.reason && bad.reason.message || bad.reason);
      } else S.err = "";
    } finally {
      S.busy = false;
    }
  }
  __name(round, "round");
  const fresh = /* @__PURE__ */ __name((und, now = Date.now()) => !!S.bars.get(und) && now - (S.at[und] || 0) < 18e4, "fresh");
  const since = /* @__PURE__ */ __name((und, t0) => (S.bars.get(und) || []).filter((b) => b.t >= t0), "since");
  function toWrite(now = Date.now()) {
    const out = [], cur = Math.floor(now / 6e4) * 60;
    for (const [und, list] of S.bars) {
      const w = S.written[und] || 0;
      for (const b of list) if (b.t > w && b.t < cur - 60) out.push([und, b]);
      const done = list.filter((b) => b.t < cur - 60);
      if (done.length) S.written[und] = Math.max(w, done[done.length - 1].t);
    }
    return out;
  }
  __name(toWrite, "toWrite");
  const state = /* @__PURE__ */ __name(() => ({
    on: !!String(env.QW_KEY || "").trim(),
    err: S.err || null,
    polls: S.polls,
    fails: S.fails,
    lastSec: S.last ? Math.round((Date.now() - S.last) / 1e3) : null,
    und: Object.fromEntries([...S.bars].map(([u, l]) => [u, { bars: l.length, lagSec: Math.round((Date.now() - (S.asOf[u] || 0)) / 1e3), last: l[l.length - 1] || null }]))
  }), "state");
  return { S, poll, round, fresh, since, toWrite, state };
}
__name(createQw, "createQw");

// src/worker.js
var HL_WS = "https://api.hyperliquid.xyz/ws";
var TICK_MS = 3e4;
var QUIET_MS = 9e4;
var MAX_SPAN = 48 * 36e5;
var MEM_MS = 2 * 36e5;
var BUDGET_SOFT = 0.7;
var BUDGET_HARD = 0.9;
var NF_KEEP = 400 * 864e5;
var NF_DELAY = 905;
var SP_FAST = 1e4;
var SP_SLOW = 3e4;
var SP_WATCH = 12e4;
var LF_KEEP = 120 * 864e5;
var cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "GET, POST, OPTIONS", "cache-control": "no-store" };
var json = /* @__PURE__ */ __name((o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...cors } }), "json");
function sameToken(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}
__name(sameToken, "sameToken");
var Recorder = class extends DurableObject {
  static {
    __name(this, "Recorder");
  }
  constructor(ctx, env) {
    super(ctx, env);
    this.coins = splitCoins(env.COINS);
    this.keepMs = (Number(env.KEEP_HOURS) || 48) * 36e5;
    this.longCoins = new Set(String(env.LONG_COINS ?? "xyz:GOLD,xyz:SILVER,xyz:XYZ100,xyz:SP500").split(",").map((x) => x.trim()).filter(Boolean));
    this.dbMax = (Number(env.DB_MAX_GB) || 4) * 1e9;
    this.usage = createUsage();
    this.sql = this.usage.wrap(ctx.storage.sql);
    this.ws = null;
    this.buf = /* @__PURE__ */ new Map();
    this.mem = /* @__PURE__ */ new Map();
    this.memFrom = /* @__PURE__ */ new Map();
    this.seen = /* @__PURE__ */ new Map();
    this.st = { connects: 0, lastMsg: 0, lastOpen: 0, lastError: "", alarms: 0, started: Date.now(), perCoin: {} };
    this.lastPrune = 0;
    this.lastNr = 0;
    this.nrPrev = {};
    this.lastFlush = 0;
    this.spCfg = { spicy: {} };
    this.sp = createSpicy({ getCfg: /* @__PURE__ */ __name(() => this.spCfg, "getCfg"), saveCfg: /* @__PURE__ */ __name(async () => {
      this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", "spicy", JSON.stringify(this.spCfg.spicy || {}));
    }, "saveCfg"), fetchFn: /* @__PURE__ */ __name((u, o) => fetch(u, o), "fetchFn"), toolOrigin: null });
    this.lf = createLiveFlow(this.sp, nyDayOf);
    this.qw = createQw(env);
    this.unds = String(env.UNDS || "QQQ,SPY,DIA,GLD").split(",").map((x) => x.trim().toUpperCase()).filter(Boolean);
    this.nfKeys = {};
    this.nf = createNetflow({ fetchFn: /* @__PURE__ */ __name((u, o) => fetch(u, o), "fetchFn"), keys: /* @__PURE__ */ __name(() => env.ALPACA_KEY_ID && env.ALPACA_SECRET ? { id: String(env.ALPACA_KEY_ID).trim(), secret: String(env.ALPACA_SECRET).trim() } : this.nfKeys, "keys") });
    this.nfs = { busy: false, st: {}, err: "", lastOk: 0, runs: 0, info: {} };
    this.sps = { busy: false, last: {}, watch: {}, mult: 1, slowTill: 0, err: "", lastOk: 0, polls: 0, fails: 0, nrPolls: 0, nrFails: 0 };
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec("CREATE TABLE IF NOT EXISTS chunks (coin TEXT NOT NULL, t0 INTEGER NOT NULL, t1 INTEGER NOT NULL, n INTEGER NOT NULL, data TEXT NOT NULL)");
      this.sql.exec("CREATE INDEX IF NOT EXISTS chunks_coin_t ON chunks (coin, t1)");
      const since = Date.now() - 10 * 6e4;
      const memSince = Date.now() - MEM_MS;
      for (const coin of this.coins) {
        const m = [];
        for (const r of this.sql.exec("SELECT data FROM chunks WHERE coin = ? AND t1 >= ? ORDER BY t0", coin, memSince)) {
          let s = this.seen.get(coin);
          if (!s) this.seen.set(coin, s = /* @__PURE__ */ new Set());
          for (const x of parseChunk(r.data)) {
            if (x.t >= since && x.tid) s.add(x.tid);
            if (x.t >= memSince) m.push(x);
          }
        }
        m.sort((a, b) => a.t - b.t);
        this.mem.set(coin, m);
        this.memFrom.set(coin, memSince);
      }
      this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
      {
        const k = [...this.sql.exec("SELECT v FROM kv WHERE k = 'usage'")][0];
        if (k) this.usage.load(k.v);
      }
      this.sql.exec("CREATE TABLE IF NOT EXISTS qflow (und TEXT NOT NULL, t INTEGER NOT NULL, cb REAL, cs REAL, pb REAL, ps REAL, PRIMARY KEY (und, t))");
      this.sql.exec("CREATE TABLE IF NOT EXISTS lflow (und TEXT NOT NULL, t INTEGER NOT NULL, cb REAL, cs REAL, pb REAL, ps REAL, PRIMARY KEY (und, t))");
      this.sql.exec("CREATE TABLE IF NOT EXISTS lflowd (und TEXT NOT NULL, t INTEGER NOT NULL, cb REAL, cs REAL, pb REAL, ps REAL, PRIMARY KEY (und, t))");
      this.sql.exec("CREATE TABLE IF NOT EXISTS lmove (und TEXT NOT NULL, t INTEGER NOT NULL, d REAL, PRIMARY KEY (und, t))");
      this.sql.exec("CREATE TABLE IF NOT EXISTS nflow (und TEXT NOT NULL, t INTEGER NOT NULL, spot REAL, cb REAL, cs REAL, pb REAL, ps REAL, cv REAL, pv REAL, n INTEGER, PRIMARY KEY (und, t))");
      this.sql.exec("CREATE TABLE IF NOT EXISTS fstats (day TEXT NOT NULL, und TEXT NOT NULL, s TEXT NOT NULL, PRIMARY KEY (day, und))");
      for (const r of this.sql.exec("SELECT k, v FROM kv WHERE k IN ('alpaca', 'nfstate')")) {
        try {
          if (r.k === "alpaca") this.nfKeys = JSON.parse(r.v);
          else this.nfs.st = JSON.parse(r.v);
        } catch {
        }
      }
      const kv = [...this.sql.exec("SELECT v FROM kv WHERE k = 'spicy'")][0];
      try {
        this.spCfg.spicy = kv ? JSON.parse(kv.v) : {};
      } catch {
        this.spCfg.spicy = {};
      }
      if (!await ctx.storage.getAlarm()) await ctx.storage.setAlarm(Date.now() + 1e3);
    });
  }
  connect() {
    if (this.ws) {
      try {
        this.ws.close(1e3, "reconnect");
      } catch {
      }
      this.ws = null;
    }
    this.st.lastOpen = Date.now();
    this.ctx.waitUntil((async () => {
      try {
        const r = await fetch(HL_WS, { headers: { Upgrade: "websocket" } });
        const ws = r.webSocket;
        if (!ws) throw new Error("no websocket, HTTP " + r.status);
        ws.accept();
        this.ws = ws;
        this.st.connects++;
        this.st.lastMsg = Date.now();
        ws.addEventListener("message", (ev) => this.onMessage(ev.data));
        ws.addEventListener("close", (ev) => {
          this.st.lastError = `${(/* @__PURE__ */ new Date()).toISOString()} closed ${ev.code} ${ev.reason || ""}`;
          if (this.ws === ws) this.ws = null;
        });
        ws.addEventListener("error", (ev) => {
          this.st.lastError = `${(/* @__PURE__ */ new Date()).toISOString()} error ${ev.message || ""}`;
          if (this.ws === ws) this.ws = null;
        });
        for (const coin of this.coins) ws.send(JSON.stringify({ method: "subscribe", subscription: { type: "trades", coin } }));
      } catch (e) {
        this.st.lastError = `${(/* @__PURE__ */ new Date()).toISOString()} ${e.message}`;
        console.log(JSON.stringify({ level: "warn", msg: "connect: " + e.message }));
      }
    })());
  }
  onMessage(data) {
    this.st.lastMsg = Date.now();
    let m;
    try {
      m = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
    } catch {
      return;
    }
    if (m.channel !== "trades" || !Array.isArray(m.data) || !m.data.length) return;
    const coin = m.data[0].coin;
    let s = this.seen.get(coin);
    if (!s) this.seen.set(coin, s = /* @__PURE__ */ new Set());
    let b = this.buf.get(coin);
    if (!b) this.buf.set(coin, b = []);
    for (const raw of m.data) {
      const x = tradeOf(raw);
      if (!(x.t > 0 && x.px > 0 && x.sz > 0)) continue;
      if (x.tid) {
        if (s.has(x.tid)) continue;
        s.add(x.tid);
      }
      b.push(x);
    }
    if (s.size > 2e4) {
      const keep = [...s].slice(-1e4);
      s.clear();
      keep.forEach((k) => s.add(k));
    }
    const pc = this.st.perCoin[coin] || (this.st.perCoin[coin] = { trades: 0, last: 0 });
    pc.trades += m.data.length;
    pc.last = Date.now();
  }
  // the trades of the last half minute: one row per coin
  flush() {
    for (const [coin, list] of this.buf) {
      if (!list.length) continue;
      const c = chunkOf(list);
      this.sql.exec("INSERT INTO chunks (coin, t0, t1, n, data) VALUES (?, ?, ?, ?, ?)", coin, c.t0, c.t1, c.n, c.data);
      this.memAdd(coin, list);
    }
    this.buf.clear();
  }
  memAdd(coin, list) {
    let m = this.mem.get(coin);
    if (!m) {
      this.mem.set(coin, m = []);
      this.memFrom.set(coin, Date.now());
    }
    for (const x of list) m.push(x);
    m.sort((a, b) => a.t - b.t);
    const cut = Date.now() - MEM_MS;
    let i = 0;
    while (i < m.length && m[i].t < cut) i++;
    if (i) m.splice(0, i);
    if ((this.memFrom.get(coin) || 0) < cut) this.memFrom.set(coin, cut);
  }
  // the day's rows read against the free plan, 0..1 (now, the cursors so far counted)
  budget() {
    this.usage.flush();
    return this.usage.read / FREE_READ;
  }
  refuse(why) {
    return json({ error: "budget", why: `the recorder saves its free daily rows read (${Math.round(this.budget() * 100)} % used): ${why}; again after 00:00 UTC` }, 429);
  }
  async alarm() {
    const now = Date.now();
    this.st.alarms++;
    const live = usSession(now) && this.sp.signedIn();
    try {
      if (!live || now - this.lastFlush >= TICK_MS - 1e3) {
        this.flush();
        this.lastFlush = now;
      }
      if (live && !this.sps.busy) this.ctx.waitUntil(this.spRound(now));
      if (usSession(now) && this.qw.S && now - this.qw.S.last >= 29e3) this.ctx.waitUntil(this.qw.round(this.unds, now).then(() => {
        for (const [und, b] of this.qw.toWrite()) this.sql.exec("INSERT OR REPLACE INTO qflow (und, t, cb, cs, pb, ps) VALUES (?, ?, ?, ?, ?, ?)", und, b.t, b.cb, b.cs, b.pb, b.ps);
      }).catch((e) => {
        this.qw.S.err = e.message;
      }));
      if (!this.ws || now - this.st.lastMsg > QUIET_MS) this.connect();
      else {
        try {
          this.ws.send('{"method":"ping"}');
        } catch {
          this.connect();
        }
      }
      if (now - this.lastNr >= 55e3) {
        this.lastNr = now;
        this.ctx.waitUntil(this.sendNr(now));
      }
      {
        const l = now + nyOffsetMs(now), d = new Date(l), m = d.getUTCHours() * 60 + d.getUTCMinutes(), day = d.toISOString().slice(0, 10);
        if (d.getUTCDay() >= 1 && d.getUTCDay() <= 5 && m >= 16 * 60 + 45 && this.statsDone !== day) {
          this.statsDone = day;
          try {
            this.statsRun(day);
          } catch (e) {
            this.st.statsErr = e.message;
          }
        }
      }
      if (this.statsBack == null) {
        const have = new Set([...this.sql.exec("SELECT DISTINCT day FROM fstats")].map((r) => r.day)), list = [];
        for (let i = 1; i <= 120; i++) {
          const l = new Date(now + nyOffsetMs(now) - i * 864e5);
          if (l.getUTCDay() >= 1 && l.getUTCDay() <= 5 && !have.has(l.toISOString().slice(0, 10))) list.push(l.toISOString().slice(0, 10));
        }
        this.statsBack = have.size ? [] : list;
      }
      for (let k = 0; k < 2 && this.statsBack.length; k++) {
        const dd = this.statsBack.shift();
        try {
          this.statsRun(dd);
        } catch (e) {
          this.st.statsErr = e.message;
        }
      }
      if (now - this.lastPrune > 36e5) {
        this.prune(now);
        this.sql.exec("DELETE FROM lflow WHERE t < ?", Math.floor((now - LF_KEEP) / 1e3));
        this.sql.exec("DELETE FROM lflowd WHERE t < ?", Math.floor((now - LF_KEEP) / 1e3));
        this.sql.exec("DELETE FROM lmove WHERE t < ?", Math.floor((now - LF_KEEP) / 1e3));
        this.sql.exec("DELETE FROM nflow WHERE t < ?", Math.floor((now - NF_KEEP) / 1e3));
        this.lastPrune = now;
      }
    } finally {
      await this.ctx.storage.setAlarm(now + (live ? SP_FAST : TICK_MS));
    }
  }
  // one round of the live flow: the ETFs due now (watched by an app: every 10 s, the rest every 30 s); a failure
  // (429 too many requests or any other) doubles the pause for 5 min, a minute at most
  async spRound(now) {
    const S = this.sps;
    if (now >= S.slowTill) S.mult = 1;
    const due = this.unds.filter((u) => now - (S.last[u] || 0) >= Math.min(6e4, (now - (S.watch[u] || 0) < SP_WATCH ? SP_FAST : SP_SLOW) * S.mult) - 1e3);
    if (!due.length) return;
    S.busy = true;
    try {
      const res = await Promise.allSettled(due.map((und) => this.lf.poll(und).then((r) => ({ und, r }))));
      const since = Math.floor((Date.now() - 3 * 6e4) / 1e3);
      let bad = null;
      for (const x of res) {
        if (x.status !== "fulfilled") {
          bad = bad || x.reason;
          continue;
        }
        const { und, r } = x.value;
        S.last[und] = Date.now();
        for (const b of r.buckets) if (b.t >= since) this.sql.exec("INSERT OR REPLACE INTO lflow (und, t, cb, cs, pb, ps) VALUES (?, ?, ?, ?, ?, ?)", und, b.t, b.cb, b.cs, b.pb, b.ps);
        for (const b of r.bucketsD || []) if (b.t >= since) this.sql.exec("INSERT OR REPLACE INTO lflowd (und, t, cb, cs, pb, ps) VALUES (?, ?, ?, ?, ?, ?)", und, b.t, b.cb, b.cs, b.pb, b.ps);
        for (const m of r.moves || []) if (m.t >= since) this.sql.exec("INSERT OR REPLACE INTO lmove (und, t, d) VALUES (?, ?, ?)", und, m.t, m.d);
      }
      if (bad) throw bad;
      S.polls++;
      S.lastOk = Date.now();
      S.err = "";
    } catch (e) {
      S.fails++;
      S.err = `${(/* @__PURE__ */ new Date()).toISOString()} ${e.message || e}`;
      S.mult = Math.min(6, (S.mult || 1) * 2);
      S.slowTill = Date.now() + 5 * 6e4;
      console.log(JSON.stringify({ level: "warn", msg: "spicytrade: " + (e.message || e) }));
    } finally {
      S.busy = false;
    }
  }
  // the short-kept coins after KEEP_HOURS; the long-kept ones while the database stays under DB_MAX_GB (then the
  // oldest day of them goes, a day at a time)
  prune(now) {
    for (const c of this.coins) if (!this.longCoins.has(c)) this.sql.exec("DELETE FROM chunks WHERE coin = ? AND t1 < ?", c, now - this.keepMs);
    for (let k = 0; k < 30; k++) {
      const size = this.dbSize();
      if (!(size > this.dbMax)) break;
      const o = [...this.sql.exec("SELECT MIN(t0) AS t FROM chunks")][0]?.t;
      if (!o) break;
      this.sql.exec("DELETE FROM chunks WHERE t1 < ?", Math.min(o + 864e5, now - this.keepMs));
    }
  }
  dbSize() {
    try {
      return Number(this.ctx.storage.sql.databaseSize) || 0;
    } catch {
      return 0;
    }
  }
  nfDelay() {
    return Math.max(1, Number(this.env.NF_DELAY) || Number(this.nfKeys.delay) || NF_DELAY);
  }
  // one minute of the net flow (the cron asks every minute; a run still going is not doubled): every ETF from where it
  // stopped to the last whole minute the plan gives (now - delay), 9:30-16:15 New York on a weekday
  async nfRound() {
    const S = this.nfs;
    if (S.busy) return { busy: true };
    const now = Date.now(), nowS = Math.floor(now / 1e3), off = nyOffsetMs(now) / 1e3;
    const day = nyDayOf(nowS), dow = new Date(day * 864e5).getUTCDay();
    if (dow === 0 || dow === 6) return { idle: "weekend" };
    const openTs = day * 86400 - off + 570 * 60, closeTs = day * 86400 - off + 975 * 60;
    const end = Math.min(Math.floor((nowS - this.nfDelay()) / 60) * 60, closeTs);
    if (end <= openTs) return { idle: "before the first whole minute" };
    const dayIso = new Date(day * 864e5).toISOString().slice(0, 10);
    S.busy = true;
    try {
      const errs = [];
      for (const und of NF_UNDS) {
        const st = S.st[und] || {};
        if (st.end >= end) continue;
        try {
          const r = await this.nf.step(und, st, end, openTs, dayIso);
          for (const x of r.rows) this.sql.exec("INSERT OR REPLACE INTO nflow (und, t, spot, cb, cs, pb, ps, cv, pv, n) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", und, x.t, x.spot, x.cb, x.cs, x.pb, x.ps, x.cv, x.pv, x.n);
          S.st[und] = r.st;
          if (r.info) S.info[und] = r.info;
        } catch (e) {
          errs.push(`${und}: ${e.message || e}`);
        }
      }
      this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", "nfstate", JSON.stringify(S.st));
      S.runs++;
      if (errs.length) {
        S.err = `${(/* @__PURE__ */ new Date()).toISOString()} ${errs.join("; ")}`.slice(0, 400);
        console.log(JSON.stringify({ level: "warn", msg: "netflow: " + S.err }));
      } else {
        S.err = "";
        S.lastOk = Date.now();
      }
      return { ok: !errs.length, end };
    } finally {
      S.busy = false;
    }
  }
  nfState() {
    const k = this.env.ALPACA_KEY_ID && this.env.ALPACA_SECRET ? "env" : this.nfKeys.id ? "app" : "none";
    return { keys: k, delay: this.nfDelay(), err: this.nfs.err || null, lastOk: this.nfs.lastOk || null, runs: this.nfs.runs, end: Object.fromEntries(Object.entries(this.nfs.st).map(([u, x]) => [u, x.end || 0])), info: this.nfs.info };
  }
  spicyState() {
    const S = this.sps;
    return { signedIn: this.sp.signedIn(), session: usSession(Date.now()), lastOk: S.lastOk || null, err: S.err || null, polls: S.polls, fails: S.fails, slower: Date.now() < S.slowTill ? S.mult : 1, watched: Object.keys(S.watch).filter((u) => Date.now() - S.watch[u] < SP_WATCH) };
  }
  // the minute's state to New Relic; never breaks the recorder
  async sendNr(now) {
    const us = this.usage.take(now);
    if (now - this.usage.savedAt > 6e5) {
      this.usage.savedAt = now;
      this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", "usage", this.usage.dump());
    }
    const key = (this.env.NR_LICENSE_KEY || "").trim();
    if (!key) {
      this.st.nr = "no NR_LICENSE_KEY";
      return;
    }
    const region = (this.env.NR_REGION || "").trim().toUpperCase() || (key.toLowerCase().startsWith("eu") ? "EU" : "US");
    const host = region === "EU" ? "insights-collector.eu01.nr-data.net" : "insights-collector.newrelic.com";
    const quiet = this.st.lastMsg ? Math.round((now - this.st.lastMsg) / 1e3) : -1;
    const ts = Math.floor(now / 1e3);
    const events = [{ eventType: "FlowRecorder", timestamp: ts, ok: quiet >= 0 && quiet < 300 ? 1 : 0, open: this.ws ? 1 : 0, connects: this.st.connects, quietSec: quiet, upSec: Math.round((now - this.st.started) / 1e3), alarms: this.st.alarms, lastError: this.st.lastError || "" }];
    const sp = this.spicyState();
    events.push({ eventType: "FlowRecorderSpicy", timestamp: ts, signedIn: sp.signedIn ? 1 : 0, session: sp.session ? 1 : 0, ok: !sp.session || !sp.signedIn ? 1 : sp.lastOk && now - sp.lastOk < 12e4 ? 1 : 0, polls: sp.polls - this.sps.nrPolls, fails: sp.fails - this.sps.nrFails, slower: sp.slower, lastError: sp.err || "" });
    this.sps.nrPolls = sp.polls;
    this.sps.nrFails = sp.fails;
    for (const coin of this.coins) {
      const pc = this.st.perCoin[coin] || { trades: 0, last: 0 };
      const d = pc.trades - (this.nrPrev[coin] || 0);
      this.nrPrev[coin] = pc.trades;
      events.push({ eventType: "FlowRecorderCoin", timestamp: ts, coin, trades: Math.max(0, d), lastTradeSec: pc.last ? Math.round((now - pc.last) / 1e3) : -1 });
    }
    events.push({
      eventType: "FlowRecorderUsage",
      timestamp: ts,
      rowsRead: us.rowsRead,
      rowsWritten: us.rowsWritten,
      day: us.day,
      dayRowsRead: us.dayRowsRead,
      dayRowsWritten: us.dayRowsWritten,
      dayReadPct: us.dayReadPct,
      dayWritePct: us.dayWritePct
    });
    for (const x of us.per.slice(0, 10)) events.push({ eventType: "FlowRecorderQuery", timestamp: ts, ...x });
    try {
      const r = await fetch(`https://${host}/v1/accounts/events`, { method: "POST", headers: { "content-type": "application/json", "Api-Key": key }, body: JSON.stringify(events) });
      this.st.nr = `${new Date(now).toISOString()} ${region} HTTP ${r.status}${r.ok ? "" : " " + (await r.text()).slice(0, 200)}`;
      if (!r.ok) console.log(JSON.stringify({ level: "warn", msg: `New Relic HTTP ${r.status}` }));
    } catch (e) {
      this.st.nr = `${new Date(now).toISOString()} ${e.message}`;
      console.log(JSON.stringify({ level: "warn", msg: "New Relic: " + e.message }));
    }
  }
  // the flow sources of one NY day ('YYYY-MM-DD') compared per ETF (stats.js); kept in fstats
  statsRun(day) {
    const day0 = Math.floor(nyDayStart(Date.parse(day + "T17:00:00Z")) / 1e3), a = day0 * 1e3, b = (day0 + 86400) * 1e3, out = {};
    for (const und of this.unds) {
      const coin = HL_OF[und], hl = [];
      if (coin) {
        for (const r of this.sql.exec("SELECT data FROM chunks WHERE coin = ? AND t1 >= ? AND t0 < ? ORDER BY t0", coin, a, b)) for (const x of parseChunk(r.data)) if (x.t >= a && x.t < b) hl.push(x);
      }
      const sp = [...this.sql.exec("SELECT t, cb, cs, pb, ps FROM lflow WHERE und = ? AND t >= ? AND t < ?", und, day0, day0 + 86400)];
      const al = [...this.sql.exec("SELECT t, spot, cb, cs, pb, ps FROM nflow WHERE und = ? AND t >= ? AND t < ?", und, day0, day0 + 86400)];
      const st = dayStats({ hl, sp, al }, day0);
      if (!st.n.hl && !st.n.sp && !st.n.al) continue;
      this.sql.exec("INSERT OR REPLACE INTO fstats (day, und, s) VALUES (?, ?, ?)", day, und, JSON.stringify(st));
      out[und] = st;
    }
    return out;
  }
  async fetch(req) {
    const u = new URL(req.url);
    if ((u.pathname === "/stats" || u.pathname === "/stats/run") && this.budget() > BUDGET_SOFT) return this.refuse("the flow source statistics");
    if (u.pathname === "/stats") {
      const days = Math.max(1, Math.min(400, Number(u.searchParams.get("days")) || 30));
      const rows = [...this.sql.exec("SELECT day, und, s FROM fstats ORDER BY day DESC")].map((r) => ({ day: r.day, und: r.und, s: JSON.parse(r.s) }));
      const dl = [...new Set(rows.map((r) => r.day))].slice(0, days), sel = rows.filter((r) => dl.includes(r.day));
      return json({ days: dl, sum: sumStats(sel), rows: u.searchParams.get("rows") ? sel : void 0 });
    }
    if (u.pathname === "/stats/run") {
      const back = Math.max(0, Math.min(150, Number(u.searchParams.get("back")) || 0)), done = {};
      const days = u.searchParams.get("day") ? [u.searchParams.get("day")] : [];
      for (let i = 1; i <= back; i++) {
        const l = new Date(Date.now() + nyOffsetMs(Date.now()) - i * 864e5);
        if (l.getUTCDay() >= 1 && l.getUTCDay() <= 5) days.push(l.toISOString().slice(0, 10));
      }
      for (const d of days) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
        done[d] = Object.keys(this.statsRun(d));
      }
      return json({ ok: true, done });
    }
    if (u.pathname === "/kick") {
      if (!await this.ctx.storage.getAlarm()) await this.ctx.storage.setAlarm(Date.now() + 1e3);
      return json({ ok: true });
    }
    if (u.pathname === "/health") {
      const quiet = this.st.lastMsg ? Date.now() - this.st.lastMsg : null;
      if (!this.hRows) {
        try {
          const k = [...this.sql.exec("SELECT v FROM kv WHERE k = 'hrows'")][0];
          if (k) this.hRows = JSON.parse(k.v);
        } catch (e) {
        }
      }
      if (!this.hRows || Date.now() - this.hRows.at > 24 * 36e5 && this.budget() < BUDGET_SOFT) {
        this.hRows = { at: Date.now(), rows: [...this.sql.exec("SELECT coin, COUNT(*) AS rows, SUM(n) AS trades, MIN(t0) AS oldest FROM chunks GROUP BY coin")] };
        this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", "hrows", JSON.stringify(this.hRows));
      }
      const rows = this.hRows.rows;
      const ok = quiet != null && quiet < 5 * 6e4;
      this.usage.flush();
      const usage = { day: this.usage.day, rowsRead: this.usage.read, readPct: Math.round(this.usage.read / 5e3) / 10, rowsWritten: this.usage.written, writePct: Math.round(this.usage.written / 100) / 10 };
      return json({ ok, usage, quantwheel: this.qw.state(), dbMB: Math.round(this.dbSize() / 1e6), dbMaxMB: Math.round(this.dbMax / 1e6), longCoins: [...this.longCoins], spicy: this.spicyState(), netflow: this.nfState(), socket: { open: !!this.ws, connects: this.st.connects, quietSec: quiet != null ? Math.round(quiet / 1e3) : null, lastError: this.st.lastError || null }, upSec: Math.round((Date.now() - this.st.started) / 1e3), alarms: this.st.alarms, newRelic: this.st.nr || "not sent yet", fstats: { days: [...this.sql.exec("SELECT COUNT(DISTINCT day) AS n FROM fstats")][0]?.n || 0, pending: this.statsBack ? this.statsBack.length : null, err: this.st.statsErr || null }, nextAlarm: await this.ctx.storage.getAlarm(), coins: this.st.perCoin, stored: rows }, ok ? 200 : 503);
    }
    if (u.pathname === "/liveflow") {
      {
        const und2 = String(u.searchParams.get("und") || "").toUpperCase(), user = req.headers.get("x-user") || "";
        if (this.qw.fresh(und2) && qwAllowed(this.env, user)) {
          const from2 = Math.floor((Number(u.searchParams.get("from")) || nyDayStart(Date.now())) / 1e3), since2 = Math.floor(Number(u.searchParams.get("since")) || 0), f22 = since2 > from2 ? since2 : from2;
          this.sps.watch[und2] = Date.now();
          return json({ signedIn: true, src: "qw", err: null, at: this.qw.S.at[und2], day0: from2, part: f22 > from2, since: f22, b: this.qw.since(und2, f22), bd: [], mv: [] });
        }
      }
      if (this.budget() > BUDGET_HARD && !Number(u.searchParams.get("since"))) return this.refuse("the whole day of the live flow (only since= now)");
      const und = String(u.searchParams.get("und") || "").toUpperCase();
      if (!this.unds.includes(und)) return json({ error: "unknown und", unds: this.unds }, 404);
      this.sps.watch[und] = Date.now();
      const from = Math.floor((Number(u.searchParams.get("from")) || nyDayStart(Date.now())) / 1e3);
      const to = Math.floor((Number(u.searchParams.get("to")) || Date.now() + 864e5) / 1e3);
      const since = Math.floor(Number(u.searchParams.get("since")) || 0), f2 = since > from ? since : from;
      const b = [...this.sql.exec("SELECT t, cb, cs, pb, ps FROM lflow WHERE und = ? AND t >= ? AND t < ? ORDER BY t", und, f2, to)];
      const bd = [...this.sql.exec("SELECT t, cb, cs, pb, ps FROM lflowd WHERE und = ? AND t >= ? AND t < ? ORDER BY t", und, f2, to)];
      const mv = [...this.sql.exec("SELECT t, d FROM lmove WHERE und = ? AND t >= ? AND t < ? ORDER BY t", und, f2, to)];
      const sp = this.spicyState();
      return json({ signedIn: sp.signedIn, err: sp.err, at: sp.lastOk, day0: from, part: f2 > from, since: f2, b, bd, mv });
    }
    if (u.pathname === "/nftick" && this.budget() > BUDGET_HARD) return json({ skipped: "budget" });
    if (u.pathname === "/nftick") {
      const r = await this.nfRound().catch((e) => ({ error: e.message }));
      return json(r);
    }
    if (u.pathname === "/netflow") {
      if (this.budget() > BUDGET_SOFT) return this.refuse("the net flow history");
      const now = Date.now(), from = Math.floor((Number(u.searchParams.get("from")) || now - 6 * 864e5) / 1e3), to = Math.floor((Number(u.searchParams.get("to")) || now + 864e5) / 1e3);
      const rows = [...this.sql.exec("SELECT und, t, spot, cb, cs, pb, ps, cv, pv, n FROM nflow WHERE t >= ? AND t < ? ORDER BY t, und", from, to)];
      return new Response(csvOfRows(rows), { headers: { "content-type": "text/csv", ...cors } });
    }
    if (u.pathname === "/netflow/state") return json(this.nfState());
    if (u.pathname === "/alpaca/keys") {
      let b = {};
      try {
        b = await req.json();
      } catch {
      }
      const id = String(b.id || "").trim(), secret = String(b.secret || "").trim();
      const keep = id ? { id, secret } : b.keepKeys && this.nfKeys.id ? { id: this.nfKeys.id, secret: this.nfKeys.secret } : {};
      this.nfKeys = { ...keep, ...Number(b.delay) > 0 ? { delay: Math.round(Number(b.delay)) } : {} };
      this.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)", "alpaca", JSON.stringify(this.nfKeys));
      this.nfs.err = "";
      return json({ ok: true, state: this.nfState() });
    }
    if (u.pathname === "/spicy/login") {
      try {
        return json({ url: await this.sp.loginUrl(u.searchParams.get("redirect") || "") });
      } catch (e) {
        return json({ error: e.message || String(e) }, 400);
      }
    }
    if (u.pathname === "/spicy/finish") {
      try {
        await this.sp.finish(u.searchParams.get("u") || "");
        this.sps.err = "";
        return json({ ok: true });
      } catch (e) {
        return json({ error: e.message || String(e) }, 400);
      }
    }
    if (u.pathname === "/spicy/out") {
      this.sp.signOut();
      return json({ ok: true });
    }
    if (u.pathname === "/trades") {
      const coin = u.searchParams.get("coin") || "";
      if (!this.coins.includes(coin)) return json({ error: "unknown coin", coins: this.coins }, 404);
      const now = Date.now(), to = Math.min(Number(u.searchParams.get("to")) || now, now);
      const from = Math.max(Number(u.searchParams.get("from")) || to - 24 * 36e5, to - MAX_SPAN);
      if (this.memFrom.has(coin) && from >= this.memFrom.get(coin)) {
        const out2 = (this.mem.get(coin) || []).concat(this.buf.get(coin) || []).filter((x) => x.t >= from && x.t < to);
        out2.sort((a, b) => a.t - b.t);
        return new Response(csvOf(out2), { headers: { "content-type": "text/csv", "x-from": "memory", ...cors } });
      }
      if (this.budget() > BUDGET_SOFT) return this.refuse("trades older than " + Math.round(MEM_MS / 36e5) + " h");
      this.flush();
      const out = [];
      for (const r of this.sql.exec("SELECT data FROM chunks WHERE coin = ? AND t1 >= ? AND t0 < ? ORDER BY t0", coin, from, to)) {
        for (const x of parseChunk(r.data)) if (x.t >= from && x.t < to) out.push(x);
      }
      out.sort((a, b) => a.t - b.t);
      return new Response(csvOf(out), { headers: { "content-type": "text/csv", ...cors } });
    }
    return json({ error: "not found" }, 404);
  }
};
var rec = /* @__PURE__ */ __name((env) => env.REC.get(env.REC.idFromName("rec")), "rec");
var worker_default = {
  async fetch(req, env) {
    const u = new URL(req.url);
    const fw = /* @__PURE__ */ __name((path, init) => rec(env).fetch(path, init).catch((e) => json({ error: "recorder unavailable", why: String(e && e.message || e) }, 503)), "fw");
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (req.method !== "GET" && !(req.method === "POST" && u.pathname === "/alpaca/keys")) return json({ error: "GET only" }, 405);
    if (u.pathname === "/health") return fw("https://rec/health");
    const h = req.headers.get("authorization") || "";
    const got = h.startsWith("Bearer ") ? h.slice(7) : u.searchParams.get("token") || "";
    const want = String(env.TOKEN || "").trim();
    if (!got) return json({ error: "token", why: "no token in the request" }, 401);
    let user = "";
    if (looksJwt(got.trim())) {
      try {
        user = (await verifyFirebase(got.trim(), env)).email || "";
      } catch (e) {
        return json({ error: "token", why: "sign-in: " + e.message }, 401);
      }
    } else {
      if (!want) return json({ error: "token", why: "TOKEN is not set on this worker (npx wrangler secret put TOKEN)" }, 401);
      if (!sameToken(got.trim(), want)) return json({ error: "token", why: `the token does not match (got ${got.trim().length} chars, the worker has ${want.length})` }, 401);
    }
    if (u.pathname === "/coins") return json(splitCoins(env.COINS));
    if (u.pathname === "/trades") return fw("https://rec/trades" + u.search);
    if (u.pathname === "/liveflow") return fw("https://rec/liveflow" + u.search, { headers: { "x-user": user } });
    if (u.pathname.startsWith("/spicy/")) return fw("https://rec" + u.pathname + u.search);
    if (u.pathname === "/netflow" || u.pathname === "/netflow/state") return fw("https://rec" + u.pathname + u.search);
    if (u.pathname === "/stats" || u.pathname === "/stats/run") return fw("https://rec" + u.pathname + u.search);
    if (u.pathname === "/alpaca/keys") return fw("https://rec/alpaca/keys", { method: "POST", body: await req.text(), headers: { "content-type": "application/json" } });
    return json({ error: "not found" }, 404);
  },
  // every minute: wake the recorder up if it was restarted (its alarm keeps it going from there)
  async scheduled(_ev, env, ctx) {
    ctx.waitUntil(rec(env).fetch("https://rec/kick").catch(() => {
    }));
    const now = Date.now();
    if (usSession(now) || usSession(now - 20 * 6e4)) ctx.waitUntil(rec(env).fetch("https://rec/nftick").catch(() => {
    }));
  }
};

// ../../.npm/_npx/c943b712072b77c4/node_modules/wrangler/templates/middleware/middleware-ensure-req-body-drained.ts
var drainBody = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } finally {
    try {
      if (request.body !== null && !request.bodyUsed) {
        const reader = request.body.getReader();
        while (!(await reader.read()).done) {
        }
      }
    } catch (e) {
      console.error("Failed to drain the unused request body.", e);
    }
  }
}, "drainBody");
var middleware_ensure_req_body_drained_default = drainBody;

// ../../.npm/_npx/c943b712072b77c4/node_modules/wrangler/templates/middleware/middleware-miniflare3-json-error.ts
function reduceError(e) {
  return {
    name: e?.name,
    message: e?.message ?? String(e),
    stack: e?.stack,
    cause: e?.cause === void 0 ? void 0 : reduceError(e.cause)
  };
}
__name(reduceError, "reduceError");
var jsonError = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } catch (e) {
    const error = reduceError(e);
    const body = JSON.stringify(error);
    const headers = {
      "Content-Type": "application/json",
      "MF-Experimental-Error-Stack": "true"
    };
    const encoded = encodeURIComponent(body);
    if (encoded.length <= 8192) {
      headers["MF-Experimental-Error-Stack-Payload"] = encoded;
    }
    return new Response(body, { status: 500, headers });
  }
}, "jsonError");
var middleware_miniflare3_json_error_default = jsonError;

// .wrangler/tmp/bundle-1EUgM3/middleware-insertion-facade.js
var __INTERNAL_WRANGLER_MIDDLEWARE__ = [
  middleware_ensure_req_body_drained_default,
  middleware_miniflare3_json_error_default
];
var middleware_insertion_facade_default = worker_default;

// ../../.npm/_npx/c943b712072b77c4/node_modules/wrangler/templates/middleware/common.ts
var __facade_middleware__ = [];
function __facade_register__(...args) {
  __facade_middleware__.push(...args.flat());
}
__name(__facade_register__, "__facade_register__");
function __facade_invokeChain__(request, env, ctx, dispatch, middlewareChain) {
  const [head, ...tail] = middlewareChain;
  const middlewareCtx = {
    dispatch,
    next(newRequest, newEnv) {
      return __facade_invokeChain__(newRequest, newEnv, ctx, dispatch, tail);
    }
  };
  return head(request, env, ctx, middlewareCtx);
}
__name(__facade_invokeChain__, "__facade_invokeChain__");
function __facade_invoke__(request, env, ctx, dispatch, finalMiddleware) {
  return __facade_invokeChain__(request, env, ctx, dispatch, [
    ...__facade_middleware__,
    finalMiddleware
  ]);
}
__name(__facade_invoke__, "__facade_invoke__");

// .wrangler/tmp/bundle-1EUgM3/middleware-loader.entry.ts
var __Facade_ScheduledController__ = class ___Facade_ScheduledController__ {
  constructor(scheduledTime, cron, noRetry) {
    this.scheduledTime = scheduledTime;
    this.cron = cron;
    this.#noRetry = noRetry;
  }
  scheduledTime;
  cron;
  static {
    __name(this, "__Facade_ScheduledController__");
  }
  #noRetry;
  noRetry() {
    if (!(this instanceof ___Facade_ScheduledController__)) {
      throw new TypeError("Illegal invocation");
    }
    this.#noRetry();
  }
};
function wrapExportedHandler(worker) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return worker;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  const fetchDispatcher = /* @__PURE__ */ __name(function(request, env, ctx) {
    if (worker.fetch === void 0) {
      throw new Error("Handler does not export a fetch() function.");
    }
    return worker.fetch(request, env, ctx);
  }, "fetchDispatcher");
  return {
    ...worker,
    fetch(request, env, ctx) {
      const dispatcher = /* @__PURE__ */ __name(function(type, init) {
        if (type === "scheduled" && worker.scheduled !== void 0) {
          const controller = new __Facade_ScheduledController__(
            Date.now(),
            init.cron ?? "",
            () => {
            }
          );
          return worker.scheduled(controller, env, ctx);
        }
      }, "dispatcher");
      return __facade_invoke__(request, env, ctx, dispatcher, fetchDispatcher);
    }
  };
}
__name(wrapExportedHandler, "wrapExportedHandler");
function wrapWorkerEntrypoint(klass) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return klass;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  return class extends klass {
    #fetchDispatcher = /* @__PURE__ */ __name((request, env, ctx) => {
      this.env = env;
      this.ctx = ctx;
      if (super.fetch === void 0) {
        throw new Error("Entrypoint class does not define a fetch() function.");
      }
      return super.fetch(request);
    }, "#fetchDispatcher");
    #dispatcher = /* @__PURE__ */ __name((type, init) => {
      if (type === "scheduled" && super.scheduled !== void 0) {
        const controller = new __Facade_ScheduledController__(
          Date.now(),
          init.cron ?? "",
          () => {
          }
        );
        return super.scheduled(controller);
      }
    }, "#dispatcher");
    fetch(request) {
      return __facade_invoke__(
        request,
        this.env,
        this.ctx,
        this.#dispatcher,
        this.#fetchDispatcher
      );
    }
  };
}
__name(wrapWorkerEntrypoint, "wrapWorkerEntrypoint");
var WRAPPED_ENTRY;
if (typeof middleware_insertion_facade_default === "object") {
  WRAPPED_ENTRY = wrapExportedHandler(middleware_insertion_facade_default);
} else if (typeof middleware_insertion_facade_default === "function") {
  WRAPPED_ENTRY = wrapWorkerEntrypoint(middleware_insertion_facade_default);
}
var middleware_loader_entry_default = WRAPPED_ENTRY;
export {
  Recorder,
  __INTERNAL_WRANGLER_MIDDLEWARE__,
  middleware_loader_entry_default as default
};
//# sourceMappingURL=worker.js.map
