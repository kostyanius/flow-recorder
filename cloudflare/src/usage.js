// Durable Object SQL use against the Workers Free plan (5 M rows read, 100 k rows written a UTC day): every exec's
// cursor is kept until the next flush, then its rowsRead / rowsWritten are summed per kind of query ("SELECT chunks",
// "DELETE lflow" ...). The day's totals survive a restart (kv 'usage', written at most every 10 min).
export const FREE_READ = 5e6, FREE_WRITE = 1e5;

export function labelOf(q) {
  const s = String(q).replace(/\s+/g, ' ').trim();
  const verb = (s.match(/^(\w+)/) || ['', '?'])[1].toUpperCase();
  const tbl = (s.match(/\b(?:FROM|INTO|UPDATE|TABLE(?: IF NOT EXISTS)?|INDEX(?: IF NOT EXISTS)? \w+ ON)\s+(\w+)/i) || ['', ''])[1];
  const agg = /\bCOUNT\(|\bMIN\(|\bMAX\(|\bSUM\(/i.test(s) ? ' agg' : '';
  return (verb + ' ' + tbl + agg).trim();
}

export function createUsage(now = Date.now()) {
  const u = { pend: [], min: new Map(), day: new Date(now).toISOString().slice(0, 10), read: 0, written: 0, savedAt: 0 };
  u.wrap = (sql) => ({
    exec: (q, ...a) => { const c = sql.exec(q, ...a); u.pend.push([labelOf(q), c]); if (u.pend.length > 5000) u.flush(); return c; },
    get databaseSize() { return sql.databaseSize; },
  });
  // the cursors so far into this minute's sums (a cursor not read to the end counts what was read)
  u.flush = (t = Date.now()) => {
    const day = new Date(t).toISOString().slice(0, 10);
    if (day !== u.day) { u.day = day; u.read = 0; u.written = 0; }
    for (const [k, c] of u.pend) {
      const r = Number(c && c.rowsRead) || 0, w = Number(c && c.rowsWritten) || 0;
      if (!r && !w) continue;
      const m = u.min.get(k) || { r: 0, w: 0, n: 0 };
      m.r += r; m.w += w; m.n++; u.min.set(k, m);
      u.read += r; u.written += w;
    }
    u.pend = [];
  };
  // the minute's sums handed out (and cleared) with the day's totals
  u.take = (t = Date.now()) => {
    u.flush(t);
    const per = [...u.min.entries()].map(([q, m]) => ({ q, rowsRead: m.r, rowsWritten: m.w, calls: m.n })).sort((a, b) => b.rowsRead - a.rowsRead);
    u.min = new Map();
    return { per, rowsRead: per.reduce((s, x) => s + x.rowsRead, 0), rowsWritten: per.reduce((s, x) => s + x.rowsWritten, 0),
      day: u.day, dayRowsRead: u.read, dayRowsWritten: u.written,
      dayReadPct: Math.round(u.read / FREE_READ * 1000) / 10, dayWritePct: Math.round(u.written / FREE_WRITE * 1000) / 10 };
  };
  u.load = (v) => { try { const o = JSON.parse(v); if (o && o.day === u.day) { u.read = Number(o.read) || 0; u.written = Number(o.written) || 0; } } catch (e) { /* fresh */ } };
  u.dump = () => JSON.stringify({ day: u.day, read: u.read, written: u.written });
  return u;
}
