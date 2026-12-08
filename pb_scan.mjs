#!/usr/bin/env node
// PB EMA 200 proximity scan (daily): stocks whose close is within N% of the PlayBit 200 cloud
// (band between EMA200 of the highs and EMA200 of the closes). Uses Alpaca daily bars and the same
// ~960-stock universe as the wick scanner. Usage: node pb_scan.mjs [pct=3]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PCT = Number(process.argv[2] || 3);
const TF = (process.argv[3] || 'daily').toLowerCase() === 'weekly' ? 'weekly' : 'daily';
try {
  for (const line of fs.readFileSync(path.join(HERE, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch {}
const KEY = process.env.APCA_API_KEY_ID, SECRET = process.env.APCA_API_SECRET_KEY;
if (!KEY || !SECRET) { console.error('Missing Alpaca keys in .env'); process.exit(1); }

const code = fs.readFileSync(path.join(HERE, 'scans', 'wick.js'), 'utf8');
const T = code.match(/const T=`(.*?)`/s)[1].split(/\s+/).filter(Boolean);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ema = (a, p) => { const k = 2 / (p + 1), o = [a[0]]; for (let i = 1; i < a.length; i++) o.push(a[i] * k + o[i - 1] * (1 - k)); return o; };

const bars = new Map();
let feed = 'sip';
async function load(symbols) {
  const start = new Date(Date.now() - (TF === 'weekly' ? 2100 : 735) * 864e5).toISOString().slice(0, 10);
  const end = new Date(Date.now() - 16 * 60e3).toISOString();
  let token = '';
  do {
    const q = new URLSearchParams({ symbols: symbols.map(s => s.replace(/-/g, '.')).join(','), timeframe: '1Day', start, end, limit: '10000', adjustment: 'split', feed });
    if (token) q.set('page_token', token);
    let res;
    for (let a = 0; a < 5; a++) {
      try { res = await fetch((process.env.ALPACA_BASE || 'https://data.alpaca.markets') + '/v2/stocks/bars?' + q, { headers: { 'APCA-API-KEY-ID': KEY, 'APCA-API-SECRET-KEY': SECRET }, signal: AbortSignal.timeout(30000) }); }
      catch { await sleep(3000); continue; }
      if (res.status === 429 || res.status >= 500) { await sleep(3000 * (a + 1)); continue; }
      break;
    }
    if (!res) return;
    if (res.status === 403 && feed === 'sip') { feed = 'iex'; return load(symbols); }
    if (res.status === 400 && symbols.length > 1) { const h = Math.ceil(symbols.length / 2); await load(symbols.slice(0, h)); await load(symbols.slice(h)); return; }
    if (res.status >= 400) return;
    const body = await res.json();
    for (const [s, list] of Object.entries(body.bars || {})) { const t = s.replace(/\./g, '-'); bars.set(t, (bars.get(t) || []).concat(list)); }
    token = body.next_page_token || '';
  } while (token);
}
for (let i = 0; i < T.length; i += 100) await load(T.slice(i, i + 100));

const rows = [];
let asOf = '';
const dayOf = x => new Date(new Date(x.t).getTime() + 12 * 3600e3).toISOString().slice(0, 10);
const weekKey = d => { const t = new Date(d + 'T12:00:00Z'), w = (t.getUTCDay() + 6) % 7; return new Date(t.getTime() - w * 864e5).toISOString().slice(0, 10); };
function toWeeks(list) {
  const out = []; let c = null;
  for (const x of list) {
    const k = weekKey(dayOf(x));
    if (!c || c.k !== k) { c = { k, t: k + 'T05:00:00Z', o: x.o, h: x.h, l: x.l, c: x.c, v: x.v }; out.push(c); }
    else { c.h = Math.max(c.h, x.h); c.l = Math.min(c.l, x.l); c.c = x.c; c.v += x.v; }
  }
  return out;
}
const MIN_BARS = TF === 'weekly' ? 210 : 250;
for (const t of T) {
  const daily = bars.get(t);
  if (!daily || daily.length < 30) continue;
  const lastDaily = daily[daily.length - 1];
  const avgVol = daily.slice(-20).reduce((a, x) => a + x.v, 0) / 20;
  if (lastDaily.c < 10 || avgVol < 5e5) continue;
  const b = TF === 'weekly' ? toWeeks(daily) : daily;
  if (b.length < MIN_BARS) continue;
  const H = b.map(x => x.h), C = b.map(x => x.c), L = b.map(x => x.l), O = b.map(x => x.o), n = C.length - 1;
  const close = C[n];
  const TOPS = ema(H, 200), BOTS = ema(C, 200), top = TOPS[n], bot = BOTS[n];
  const e50 = ema(C, 50)[n];
  let where, dist;
  if (close > top) { where = 'above'; dist = (close - top) / top * 100; }
  else if (close < bot) { where = 'below'; dist = (close - bot) / bot * 100; }
  else { where = 'inside'; dist = 0; }
  if (Math.abs(dist) > PCT) continue;
  const day = dayOf(lastDaily);
  if (day > asOf) asOf = day;
  const k = Math.max(0, n - 29), r2 = x => +x.toFixed(2);
  const reject = (b[n].l <= top && close > top) ? 'bull' : (b[n].h >= bot && close < bot) ? 'bear' : null;
  const dl = b.slice(k).map(x => TF === 'weekly' ? x.k : dayOf(x));
  const chart = { D: [dl[0], dl[dl.length - 1]], O: O.slice(k).map(r2), H: H.slice(k).map(r2), L: L.slice(k).map(r2), C: C.slice(k).map(r2), T: TOPS.slice(k).map(r2), B: BOTS.slice(k).map(r2) };
  rows.push({ ticker: t, close: r2(close), cloud_top: r2(top), cloud_bot: r2(bot), where, dist_pct: r2(dist),
    trend: e50 > bot ? 'up (50>200)' : 'down (50<200)', low_today: r2(b[n].l), high_today: r2(b[n].h), date: day, reject, bars: chart });
}
const order = { inside: 0, above: 1, below: 2 };
rows.sort((a, b) => order[a.where] - order[b.where] || Math.abs(a.dist_pct) - Math.abs(b.dist_pct));
console.log(`\nPB EMA 200 (${TF}) proximity scan, within ${PCT}% of the cloud. Data through ${asOf} (${feed}). Scanned ${bars.size} symbols, ${rows.length} matches.\n`);
console.log('TICKER  CLOSE     CLOUD (close-high)    WHERE   DIST%   TREND');
for (const r of rows) console.log(`${r.ticker.padEnd(7)} ${String(r.close).padEnd(9)} ${(r.cloud_bot + '-' + r.cloud_top).padEnd(21)} ${r.where.padEnd(7)} ${String(r.dist_pct).padStart(6)}  ${r.trend}`);
const csv = 'ticker,close,cloud_bot,cloud_top,where,dist_pct,trend,low_today,high_today,date\n' + rows.map(r => [r.ticker, r.close, r.cloud_bot, r.cloud_top, r.where, r.dist_pct, r.trend, r.low_today, r.high_today, r.date].join(',')).join('\n');
fs.mkdirSync(path.join(process.env.DATA_DIR || path.join(HERE, 'data'), 'pb_scans'), { recursive: true });
const out = path.join(process.env.DATA_DIR || path.join(HERE, 'data'), 'pb_scans', `${asOf}${TF === 'weekly' ? '-weekly' : ''}.csv`);
fs.writeFileSync(out, csv);
const jsonOut = path.join(process.env.DATA_DIR || path.join(HERE, 'data'), 'pb_scans', `${asOf}${TF === 'weekly' ? '-weekly' : ''}.json`);
fs.writeFileSync(jsonOut, JSON.stringify({ id: asOf + (TF === 'weekly' ? '-weekly' : ''), tf: TF, date: asOf, pct: PCT, feed, scanned: bars.size, generatedAt: new Date().toISOString(), strategy: 'pb ema 200 proximity v1', rows }));
console.log(`Saved ${jsonOut}`);
console.log(`Rejection wicks on the latest candle: ${rows.filter(r => r.reject === 'bull').map(r => r.ticker).join(' ') || 'none'} (bullish) | ${rows.filter(r => r.reject === 'bear').map(r => r.ticker).join(' ') || 'none'} (bearish)`);
console.log(`\nSaved ${out}`);
