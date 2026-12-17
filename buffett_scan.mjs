#!/usr/bin/env node
// Buffett Scanner: quality companies that are cheap versus their long-term trend and just bounced off support.
//   1. Wick off the daily 200 PB cloud within the last 5 sessions (low reached into the cloud, close above it), still holding above the cloud bottom.
//   2. Close below the 200-week EMA (the bottom of the weekly PB cloud): cheap versus the multi-year average.
//   3. Fundamentals pass (data/fundamentals.json): free cash flow over the last 12 months > 0 and revenue up year over year.
// Score 0-100: discount below the 200-week EMA (30, capped at 30% below), revenue growth (25, capped at 25%),
// FCF margin (25, capped at 25%), wick recency (20 today, -4 per session).
// A weekly-reclaim tier lists stocks whose weekly candle wicked into the 200-week PB cloud and closed above it
// after being below the 200-week EMA within the prior 13 weeks. A third tier lists stocks that pass everything but sit 0-5% ABOVE the 200-week EMA ("on deck").
// Usage: node buffett_scan.mjs            -> writes <DATA_DIR>/buffett/<date>.json
//        node buffett_scan.mjs --dry      -> prints results only
//        node buffett_scan.mjs --push     -> writes, then git commit + push
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(HERE, 'data');
const DRY = process.argv.includes('--dry');
const LOOKBACK = 5, NEAR_ABOVE = 5, RECLAIM_MAX = 10; // reclaims more than 10% above the 200-week EMA are too extended
const r2 = x => +x.toFixed(2);
export const ema = (a, p) => { const k = 2 / (p + 1), o = [a[0]]; for (let i = 1; i < a.length; i++) o.push(a[i] * k + o[i - 1] * (1 - k)); return o; };
const dayOf = x => new Date(new Date(x.t).getTime() + 12 * 3600e3).toISOString().slice(0, 10);
const weekKey = d => { const t = new Date(d + 'T12:00:00Z'), w = (t.getUTCDay() + 6) % 7; return new Date(t.getTime() - w * 864e5).toISOString().slice(0, 10); };
export function toWeeks(list) {
  const out = []; let c = null;
  for (const x of list) {
    const k = weekKey(dayOf(x));
    if (!c || c.k !== k) { c = { k, o: x.o, h: x.h, l: x.l, c: x.c }; out.push(c); }
    else { c.h = Math.max(c.h, x.h); c.l = Math.min(c.l, x.l); c.c = x.c; }
  }
  return out;
}

// daily: [{t,o,h,l,c,v}] oldest first. f: fundamentals row. Returns a result row or null.
export function evaluate(t, daily, f) {
  if (!daily || daily.length < 260) return null;
  const n = daily.length - 1, last = daily[n];
  const avgVol = daily.slice(-20).reduce((a, x) => a + x.v, 0) / 20;
  if (last.c < 10 || avgVol < 5e5) return null;
  if (!f || f.pass !== true) return null;
  const H = daily.map(x => x.h), L = daily.map(x => x.l), C = daily.map(x => x.c), O = daily.map(x => x.o);
  const TOP = ema(H, 200), BOT = ema(C, 200);
  const W = toWeeks(daily);
  if (W.length < 210) return null;
  const WB = ema(W.map(x => x.c), 200), WT = ema(W.map(x => x.h), 200), m = W.length - 1;
  const w200 = WB[m], distW = (C[n] - w200) / w200 * 100;
  // A) daily wick off the 200-day PB cloud in the last 5 sessions, still above the cloud bottom, price under (or within 5% above) the 200-week EMA
  let wick = -1;
  for (let i = n; i >= n - LOOKBACK + 1; i--) if (L[i] <= TOP[i] && C[i] > TOP[i]) { wick = i; break; }
  const dailyOk = wick >= 0 && C[n] >= BOT[n] && distW <= NEAR_ABOVE;
  // B) weekly reclaim: this week or last week the candle dipped into the 200-week PB cloud and closed above it,
  //    after closing below the 200-week EMA at some point in the prior 13 weeks (was under, just took it back)
  let wk = -1;
  for (let j = m; j >= m - 1; j--) if (W[j].l <= WT[j] && W[j].c > WT[j]) { wk = j; break; }
  let deepest = 0;
  if (wk >= 0) for (let j = Math.max(0, wk - 13); j < wk; j++) deepest = Math.min(deepest, (W[j].c - WB[j]) / WB[j] * 100);
  const weeklyOk = wk >= 0 && deepest < 0 && distW <= RECLAIM_MAX;
  if (!dailyOk && !weeklyOk) return null;
  const tier = dailyOk ? (distW < 0 ? 'under' : 'on_deck') : 'reclaim';
  if (!dailyOk) { // score the weekly reclaim on how deep it had been and how fresh the weekly wick is
    wick = daily.findIndex(x => weekKey(dayOf(x)) === W[wk].k);
    for (let i = wick; i <= n && i >= 0; i++) if (weekKey(dayOf(daily[i])) === W[wk].k && L[i] < L[wick]) wick = i;
  }
  const ago = n - wick;
  const months = f.rev_period && f.rev_period.startsWith('FY') ? 12 : parseInt(f.rev_period) || 12;
  const revTTM = f.revenue ? f.revenue * 12 / months : null;
  const fcfMargin = revTTM ? f.fcf_ttm / revTTM * 100 : null;
  const fcfYield = f.shares ? f.fcf_ttm / (f.shares * C[n]) * 100 : null;
  const disc = tier === 'reclaim' ? -deepest : Math.max(0, -distW);
  const sDisc = Math.min(disc, 30) / 30 * 30;
  const sRev = Math.max(0, Math.min(f.rev_yoy, 25)) / 25 * 25;
  const sFcf = fcfMargin == null ? 0 : Math.max(0, Math.min(fcfMargin, 25)) / 25 * 25;
  const sWick = tier === 'reclaim' ? (wk === m ? 20 : 12) : 20 - 4 * ago;
  const k = Math.max(0, n - 59);
  return {
    ticker: t, tier, score: Math.round(sDisc + sRev + sFcf + sWick),
    parts: { discount: Math.round(sDisc), revenue: Math.round(sRev), fcf: Math.round(sFcf), wick: sWick },
    close: r2(C[n]), date: dayOf(last), wick_date: dayOf(daily[wick]), wick_days_ago: ago, wick_low: r2(L[wick]),
    cloud_bot: r2(BOT[n]), cloud_top: r2(TOP[n]), w200: r2(w200), weekly_wick: wk >= 0 ? W[wk].k : null, was_below_pct: wk >= 0 ? r2(deepest) : null, w200_top: r2(WT[m]), dist_w200_pct: r2(distW),
    trend: ema(C, 50)[n] > BOT[n] ? 'up (50>200)' : 'down (50<200)',
    rev_yoy: f.rev_yoy, rev_period: f.rev_period, fcf_ttm: f.fcf_ttm, fcf_margin_pct: fcfMargin == null ? null : r2(fcfMargin), fcf_yield_pct: fcfYield == null ? null : r2(fcfYield),
    bars: { D: daily.slice(k).map(dayOf), O: O.slice(k).map(r2), H: H.slice(k).map(r2), L: L.slice(k).map(r2), C: C.slice(k).map(r2), T: TOP.slice(k).map(r2), B: BOT.slice(k).map(r2) },
  };
}

async function main() {
  try {
    for (const line of fs.readFileSync(path.join(HERE, '.env'), 'utf8').split('\n')) {
      const mm = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
      if (mm && !process.env[mm[1]]) process.env[mm[1]] = mm[2].replace(/^["']|["']$/g, '');
    }
  } catch {}
  const KEY = process.env.APCA_API_KEY_ID, SECRET = process.env.APCA_API_SECRET_KEY;
  if (!KEY || !SECRET) throw new Error('Missing Alpaca keys in .env');
  let fund;
  try { fund = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'fundamentals.json'), 'utf8')); } catch { throw new Error('data/fundamentals.json missing: run node fundamentals.mjs first'); }
  const code = fs.readFileSync(path.join(HERE, 'scans', 'wick.js'), 'utf8');
  // Only stocks that pass the fundamentals filter need price data.
  const T = code.match(/const T=`(.*?)`/s)[1].split(/\s+/).filter(t => t && fund.rows[t] && fund.rows[t].pass);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const bars = new Map(); let feed = process.env.ALPACA_FEED || 'sip';
  async function load(symbols) {
    const start = new Date(Date.now() - 2100 * 864e5).toISOString().slice(0, 10), end = new Date(Date.now() - 16 * 60e3).toISOString();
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
  for (let i = 0; i < T.length; i += 50) await load(T.slice(i, i + 50));
  const rows = []; let asOf = '';
  for (const t of T) {
    const d = bars.get(t); if (!d) continue;
    const day = dayOf(d[d.length - 1]); if (day > asOf) asOf = day;
    const r = evaluate(t, d, fund.rows[t]);
    if (r) rows.push(r);
    bars.delete(t);
  }
  const ORDER = { under: 0, reclaim: 1, on_deck: 2 };
  rows.sort((a, b) => ORDER[a.tier] - ORDER[b.tier] || b.score - a.score);
  const doc = { id: asOf, date: asOf, scanned: T.length, universe_note: 'stocks that pass the fundamentals filter', fundamentals_as_of: fund.generatedAt,
    generatedAt: new Date().toISOString(), strategy: 'buffett v1 (daily PB wick + below 200-week EMA + FCF/revenue)', rows };
  console.log(`Buffett scan ${asOf}: ${T.length} quality stocks checked, ${rows.filter(r => r.tier === 'under').length} under the 200-week EMA, ${rows.filter(r => r.tier === 'reclaim').length} weekly reclaims, ${rows.filter(r => r.tier === 'on_deck').length} on deck`);
  for (const r of rows) console.log(`${r.tier.padEnd(8)} ${r.ticker.padEnd(6)} score ${String(r.score).padStart(3)}  close ${r.close}  200wk ${r.w200} (${r.dist_w200_pct}%)  wick ${r.wick_date}  rev ${r.rev_yoy}%  fcf margin ${r.fcf_margin_pct}%`);
  if (DRY) return;
  const dir = path.join(DATA_DIR, 'buffett'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${asOf}.json`), JSON.stringify(doc));
  console.log('buffett', JSON.stringify({ ok: true, date: asOf, scanned: T.length, rows: rows.length }));
  // keep the page's manifest current (the daily run rebuilds it too)
  const mp = path.join(DATA_DIR, 'manifest.json');
  try { const mf = JSON.parse(fs.readFileSync(mp, 'utf8')); mf.buffett = fs.readdirSync(dir).filter(x => x.endsWith('.json')).sort().reverse().slice(0, 10).map(x => 'buffett/' + x); fs.writeFileSync(mp, JSON.stringify(mf, null, 2)); } catch {}
  if (process.argv.includes('--push')) {
    const git = (...a) => execFileSync('git', ['-C', HERE, ...a], { stdio: 'inherit' });
    try { git('add', '-A', 'data'); try { git('commit', '--quiet', '-m', 'buffett scan ' + asOf); } catch {} git('pull', '--rebase', '--autostash', '--quiet'); git('push', '--quiet'); }
    catch (e) { console.error('git push failed:', e.message); process.exitCode = 1; }
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch(e => { console.error('buffett failed:', e.message); process.exit(1); });
}
