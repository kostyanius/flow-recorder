# Alert conditions (Alerts -> Alert conditions -> New alert condition -> Write your own query)

Send them to the same destination as the gex-levels alerts (the Discord webhook).

1. Rows read near the free day's limit (5 M; Cloudflare's own mail comes only at 90 %)
   NRQL:      SELECT latest(dayReadPct) FROM FlowRecorderUsage
   Threshold: Warning when query result is above 60 at least once in 5 minutes;
              Critical when query result is above 85 at least once in 5 minutes
   Signal:    Window 5 min

2. Rows written near the free day's limit (100 k)
   NRQL:      SELECT latest(dayWritePct) FROM FlowRecorderUsage
   Threshold: Warning above 60, Critical above 85 (at least once in 5 minutes)

3. A query suddenly reads a lot (a full table scan crept in): more than 50 k rows in 5 minutes
   NRQL:      SELECT sum(rowsRead) FROM FlowRecorderQuery FACET q
   Threshold: Critical when query result is above 50000 at least once in 5 minutes
   Signal:    Window 5 min

4. The recorder stopped reporting (no NR_LICENSE_KEY, the worker down, the limit hit)
   NRQL:      SELECT count(*) FROM FlowRecorderUsage
   Threshold: Critical when query result is below 1 for at least 15 minutes; loss of signal after 15 minutes

5. Spicytrade's live options flow stops in the US session (a renamed tool, a sign-in lost, their outage - the app then
   falls back to the Hyperliquid tail)
   NRQL:      SELECT latest(ok) FROM FlowRecorderSpicy WHERE session = 1 AND signedIn = 1
   Threshold: Critical when query result is below 1 for at least 10 minutes
   Signal:    Window 5 min

6. The recorder refuses history to save the day's budget (above 70 % of the free rows read)
   NRQL:      SELECT latest(dayReadPct) FROM FlowRecorderUsage
   Threshold: Warning when above 70 at least once in 5 minutes (same as 1, only to know the refusals started)

The day is a UTC day (Cloudflare resets the limits at 00:00 UTC); the counters survive a restart of the recorder.
