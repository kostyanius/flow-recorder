# flow-recorder

Records Hyperliquid trade.xyz trades (gold, silver, US100, US500) 24/7 and serves them to MyTerminal. The venue
has no trade history API, so without this the big trade bubbles only start when the app opens.

There are two ways to run it, with the same HTTP API:

- **`cloudflare/` - the main one, free.** A Worker in front checks the token. One Durable Object (SQLite) holds the websocket and keeps one row per coin per half minute. It fits the Workers Free plan; see the numbers at the top of `cloudflare/src/worker.js`.
- **`src/` + `Dockerfile` - the fallback.** Node 22 for any host (Lightsail, Fly.io), writing hourly CSV files.

## Cloudflare

```sh
cd cloudflare
npx wrangler login
npx wrangler secret put TOKEN      # a long random string; the same one goes into MyTerminal
npx wrangler deploy                # -> https://flow-recorder.<your-subdomain>.workers.dev
curl https://flow-recorder.<your-subdomain>.workers.dev/health
```

Or let GitHub deploy it: add the repo secrets `CLOUDFLARE_API_TOKEN` (template "Edit Cloudflare Workers") and
`CLOUDFLARE_ACCOUNT_ID`. Then every push to `main` that touches `cloudflare/` deploys (`.github/workflows/worker.yml`).
TOKEN is still set once with `wrangler secret put`.

How it stays alive:
- **Outbound websocket.** An open outbound websocket keeps the Durable Object in memory, each time for up to 15 min.
- **Alarm every 30 s.** It keeps the object running, sends the ping Hyperliquid wants, writes the trades, and reconnects a socket that is quiet for 90 s.
- **Cron every minute.** It wakes the object if Cloudflare restarted it (a deploy). A gap of up to a minute is possible then; the trades Hyperliquid sends again on the new subscribe close part of it.
- **Watch `/health`.** `quietSec` should stay under ~10 and `connects` should not run away.

## HTTP

| Path | Token | Answer |
|---|---|---|
| `GET /health` | no | `{ok, uptimeSec, socket, coins, disk}`; 503 when no message for 5 min |
| `GET /coins` | yes | `["xyz:GOLD", ...]` |
| `GET /trades?coin=xyz:GOLD&from=<ms>[&to=<ms>]` | yes | `text/csv`, lines `t,px,sz,b` (b: 1 buy, 0 sell), oldest first, at most 48 h, gzip when asked |

The token goes in `Authorization: Bearer <TOKEN>`, or `?token=` for a quick look in a browser. MyTerminal signed in
with Google sends its Firebase ID token there instead: the worker checks Google's signature, the project and, with the
secret `ALLOW_EMAILS` (comma separated), who it is - nothing shared has to be built into the app.

## Env

| Var | Default | |
|---|---|---|
| `COINS` | `xyz:GOLD,xyz:SILVER,xyz:XYZ100,xyz:SP500,BTC,ETH` | trade.xyz coin names; BTC / ETH are Hyperliquid's own perps |
| `DATA_DIR` | `/data` | |
| `KEEP_HOURS` | `48` | |
| `PORT` | `8080` | |
| `TOKEN` | empty (open) | always set it on a public host |

## Docker (fallback)

```sh
npm test
DATA_DIR=./data TOKEN=dev node src/main.js
curl 'localhost:8080/trades?coin=xyz:GOLD&token=dev' | tail
```

The image is built and pushed by `.github/workflows/image.yml` on every push to `main`. Tags:
- `ghcr.io/kostyanius/flow-recorder:latest`
- `ghcr.io/kostyanius/flow-recorder:<sha>`

On the host, `deploy/compose.yml` runs the recorder with Caddy in front (HTTPS, Let's Encrypt). See the comments in it.

## The Docker version on a host (Lightsail) - `terraform/` is yours to write

Not needed while the Cloudflare one runs: the Lightsail host is for MT5 (`server/mt-relay` in my-trading-terminal).

What it needs:

- **Instance.** `aws_lightsail_instance`: the $5 bundle (`nano_3_0`, 512 MB) is enough. Blueprint Ubuntu 24.04 or Amazon Linux 2023. Region e.g. `eu-north-1`. First 3 months free if the account has the offer.
- **Static IP.** `aws_lightsail_static_ip` + `aws_lightsail_static_ip_attachment`, so the address (and the sslip.io name) survives a stop / start. Free while attached.
- **Firewall.** `aws_lightsail_instance_public_ports`: 80 and 443 to the world (80 for the Let's Encrypt challenge), 22 only from your IP. Without a `port_info` block for a port, it is closed.
- **user_data.** Install Docker + the compose plugin, put `compose.yml` and `Caddyfile` into `/opt/flow-recorder`, then `docker compose up -d` with `DOMAIN` and `TOKEN`.
  - The script runs once, on the first boot.
  - Don't put TOKEN in the state as plain text: a `random_password` resource is in the state anyway, so mark it sensitive. Or SSM Parameter Store + read it in the script (needs an instance role - Lightsail has none, so simpler: a variable you pass in).
- **The image is private** (private repo). Either make the GHCR package public (nothing secret in it), or `docker login ghcr.io` in user_data with a PAT that only has `read:packages`.
- **Budget.** `aws_budgets_budget` with a $1 alert, to see at once if anything starts costing.
- **Updates.** `docker compose pull && docker compose up -d` on the host (or Watchtower). The data in `./data` stays.

Moving to Fly.io later: the same image, a 1 GB volume on `/data`, `TOKEN` as a secret. Caddy is not needed there (Fly does TLS).
