// Hyperliquid trades over one websocket for all the coins: reconnect on close, and on silence (a socket that died
// without closing: a network change, the server dropping us quietly), ping every 45 s as the API asks.
const WS_URL = 'wss://api.hyperliquid.xyz/ws';

export const tradeOf = (x) => ({ t: Number(x.time), px: Number(x.px), sz: Number(x.sz), buy: x.side === 'B', tid: x.tid != null ? String(x.tid) : (x.hash || '') });

export function connect({ coins, onTrades, log = () => {}, url = WS_URL, quietMs = 120e3, WS = globalThis.WebSocket }) {
  let ws = null, ping = 0, watch = 0, lastMsg = Date.now(), dead = false, retry = 0;
  const state = { connects: 0, lastMsg: 0, perCoin: Object.fromEntries(coins.map(c => [c, { trades: 0, last: 0 }])) };

  const open = () => {
    if (dead) return;
    lastMsg = Date.now();
    ws = new WS(url);
    ws.onopen = () => {
      retry = 0; state.connects++; lastMsg = Date.now();
      for (const coin of coins) ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'trades', coin } }));
      ping = setInterval(() => { try { ws.send('{"method":"ping"}'); } catch { /* closed */ } }, 45e3);
      log('info', `connected, subscribed to ${coins.join(', ')}`);
    };
    ws.onmessage = (ev) => {
      lastMsg = state.lastMsg = Date.now();
      let m;
      try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString()); } catch { return; }
      if (m.channel !== 'trades' || !Array.isArray(m.data) || !m.data.length) return;
      const coin = m.data[0].coin;
      const list = m.data.map(tradeOf).filter(x => x.t > 0 && x.px > 0 && x.sz > 0);
      const pc = state.perCoin[coin];
      if (pc) { pc.trades += list.length; pc.last = Date.now(); }
      onTrades(coin, list);
    };
    ws.onclose = () => {
      clearInterval(ping);
      if (dead) return;
      const wait = Math.min(60e3, 2000 * 2 ** retry++);
      log('warn', `socket closed, reconnecting in ${Math.round(wait / 1000)} s`);
      setTimeout(open, wait);
    };
    ws.onerror = () => { try { ws.close(); } catch { /* closed */ } };
  };
  const restart = () => {
    const old = ws;
    clearInterval(ping);
    if (old) { old.onclose = null; old.onmessage = null; old.onerror = null; try { old.close(); } catch { /* closed */ } }
    log('warn', `no message for ${Math.round((Date.now() - lastMsg) / 1000)} s, reconnecting`);
    open();
  };
  open();
  watch = setInterval(() => { if (Date.now() - lastMsg > quietMs) restart(); }, 10e3);

  return { state, close() { dead = true; clearInterval(ping); clearInterval(watch); try { ws && ws.close(); } catch { /* closed */ } } };
}
