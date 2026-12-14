// flow-recorder: Hyperliquid trade.xyz trades recorded 24/7, served to MyTerminal so the big trade bubbles have
// their history at once (the venue itself has no trade history API).
//
// env:
//   COINS       comma list, default xyz:GOLD,xyz:SILVER,xyz:XYZ100,xyz:SP500,BTC,ETH (BTC / ETH: Hyperliquid's own perps)
//   DATA_DIR    where the hourly CSV files go, default /data
//   KEEP_HOURS  how long they are kept, default 48
//   PORT        default 8080
//   TOKEN       bearer token for /coins and /trades (empty: open - only behind something else)
import { createStore } from './store.js';
import { connect } from './hyperliquid.js';
import { createServer } from './server.js';

const VERSION = '0.1.0';
const env = process.env;
const coins = (env.COINS || 'xyz:GOLD,xyz:SILVER,xyz:XYZ100,xyz:SP500,BTC,ETH').split(',').map(s => s.trim()).filter(Boolean);
const dir = env.DATA_DIR || '/data', keepHours = Number(env.KEEP_HOURS) || 48, port = Number(env.PORT) || 8080, token = env.TOKEN || '';

// one JSON line per event: docker logs / CloudWatch / New Relic read it as it is
const log = (level, msg, extra = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), level, msg, ...extra }));

const store = createStore({ dir, keepHours, log });
for (const c of coins) log('info', `${c}: ${await store.warm(c)} trade ids of the last 2 h on disk`);

const feed = connect({ coins, log, onTrades: (coin, list) => store.add(coin, list) });
const server = createServer({ store, coins, token, log, feed: () => feed.state });
server.listen(port, () => log('info', `flow-recorder ${VERSION} on :${port}, coins ${coins.join(', ')}, keep ${keepHours} h, token ${token ? 'on' : 'OFF'}`));

// hourly: old files out, a line with the counts
setInterval(async () => {
  const n = await store.prune();
  log('info', 'hourly', { pruned: n, coins: feed.state.perCoin, connects: feed.state.connects });
}, 3600e3);
store.prune();

const stop = async (sig) => {
  log('info', `${sig}: flushing and stopping`);
  feed.close();
  await store.flush();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
