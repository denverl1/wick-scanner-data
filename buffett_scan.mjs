#!/usr/bin/env node
// Buffett Scanner: break and retest of the 200 PB cloud in companies with positive free cash flow.
//   Long-term holds / LEAPS: break and retest of the WEEKLY 200 PB cloud.
//   Swings: break and retest of the DAILY 200 PB cloud.
// Required: free cash flow over the last 12 months > 0 (data/fundamentals.json). Revenue growth adds to the score.
// Each row carries a rule-based plan: entry on a break of the retest candle's high, stop under the retest low or the
// cloud bottom (whichever is lower), targets at 2R and the high made after the breakout.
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

// Break and retest of a 200 PB cloud (top = 200 EMA of highs, bottom = 200 EMA of closes) on one timeframe.
//  break:  the most recent close up through the cloud top within `look` bars, after the stock spent at least `minBelow`
//          of the `before` bars before it closing under the cloud bottom (it really came from below)
//  hold:   no close back under the cloud bottom since the break
//  run:    after the break it closed at least `minRun`% above the cloud top before pulling back
//  retest: within the last `win` bars a candle's low came back to the cloud top (within `tol`%) and it closed above the top
export function breakRetest(H, L, C, TOP, BOT, o, n = C.length - 1) {
  for (let b = n - 2; b >= Math.max(o.before + 1, n - o.look); b--) {
    if (!(C[b] > TOP[b] && C[b - 1] <= TOP[b - 1])) continue;
    let below = 0;
    for (let i = b - o.before; i < b; i++) if (C[i] < BOT[i]) below++;
    if (below < o.minBelow) continue;
    let held = true;
    for (let i = b + 1; i <= n; i++) if (C[i] < BOT[i]) { held = false; break; }
    if (!held) return null; // the latest real breakout failed: no setup
    for (let r = n; r >= Math.max(b + 2, n - o.win + 1); r--) {
      if (!(L[r] <= TOP[r] * (1 + o.tol / 100) && C[r] > TOP[r])) continue;
      let peak = -Infinity, hi = -Infinity;
      for (let i = b; i < r; i++) { peak = Math.max(peak, C[i]); hi = Math.max(hi, H[i]); }
      const run = (peak / TOP[b] - 1) * 100;
      if (run < o.minRun) continue;
      return { b, r, below, run, swingHigh: Math.max(hi, ...H.slice(r, n + 1)) };
    }
    return null; // a valid breakout, but no retest yet
  }
  return null;
}
export const DAILY = { look: 130, before: 60, minBelow: 20, minRun: 3, win: 5, tol: 1 };
export const WEEKLY = { look: 52, before: 26, minBelow: 8, minRun: 8, win: 2, tol: 2 };

function plan(entry, stop, swingHigh) {
  const risk = entry - stop;
  return { entry: r2(entry), stop: r2(stop), risk_pct: r2(risk / entry * 100), target_2R: r2(entry + 2 * risk),
    target_prior_high: swingHigh > entry ? r2(swingHigh) : null };
}
function quality(f, close) {
  const months = f.rev_period && f.rev_period.startsWith('FY') ? 12 : parseInt(f.rev_period) || 12;
  const revTTM = f.revenue ? f.revenue * 12 / months : null;
  const margin = revTTM ? f.fcf_ttm / revTTM * 100 : null;
  const yld = f.shares ? f.fcf_ttm / (f.shares * close) * 100 : null;
  return { margin, yld };
}

// daily: [{t,o,h,l,c,v}] oldest first. f: fundamentals row. Returns up to two rows (swing, long).
export function evaluate(t, daily, f) {
  const out = [];
  if (!daily || daily.length < 400 || !f || f.fcf_ok !== true) return out;
  const n = daily.length - 1, last = daily[n];
  const avgVol = daily.slice(-20).reduce((a, x) => a + x.v, 0) / 20;
  if (last.c < 10 || avgVol < 5e5) return out;
  const H = daily.map(x => x.h), L = daily.map(x => x.l), C = daily.map(x => x.c), O = daily.map(x => x.o);
  const TOP = ema(H, 200), BOT = ema(C, 200);
  const W = toWeeks(daily), m = W.length - 1;
  const WH = W.map(x => x.h), WL = W.map(x => x.l), WC = W.map(x => x.c), WO = W.map(x => x.o);
  const WT = ema(WH, 200), WB = ema(WC, 200);
  const q = quality(f, C[n]);
  const base = {
    ticker: t, close: r2(C[n]), date: dayOf(last), trend: ema(C, 50)[n] > BOT[n] ? 'up (50>200)' : 'down (50<200)',
    rev_yoy: f.rev_yoy, rev_period: f.rev_period, rev_ok: f.rev_ok === true, fcf_ttm: f.fcf_ttm,
    fcf_margin_pct: q.margin == null ? null : r2(q.margin), fcf_yield_pct: q.yld == null ? null : r2(q.yld),
  };
  // score 0-100: FCF yield 25 (8%+), revenue growth 20 (25%+), FCF margin 15 (25%+), strength of the breakout run 20, retest freshness 20
  const score = (run, runCap, fresh) => {
    const sY = q.yld == null ? 0 : Math.max(0, Math.min(q.yld, 8)) / 8 * 25;
    const sR = f.rev_yoy == null ? 0 : Math.max(0, Math.min(f.rev_yoy, 25)) / 25 * 20;
    const sM = q.margin == null ? 0 : Math.max(0, Math.min(q.margin, 25)) / 25 * 15;
    const sRun = Math.min(run, runCap) / runCap * 20;
    const parts = { fcf_yield: Math.round(sY), revenue: Math.round(sR), fcf_margin: Math.round(sM), breakout: Math.round(sRun), retest: fresh };
    return { score: Object.values(parts).reduce((a, b) => a + b, 0), parts };
  };
  if (W.length >= 290) {
    const w = breakRetest(WH, WL, WC, WT, WB, WEEKLY);
    if (w) {
      const fresh = w.r === m ? 20 : 12, sc = score(w.run, 40, fresh), k = Math.max(0, Math.min(m - 59, w.b - 12));
      out.push({ ...base, track: 'long', ...sc, break_week: W[w.b].k, retest_week: W[w.r].k, weeks_below_before: w.below, run_pct: r2(w.run),
        cloud_bot: r2(WB[m]), cloud_top: r2(WT[m]), ...plan(WH[w.r], Math.min(WL[w.r], WB[m]), w.swingHigh),
        bars: { tf: 'weekly', D: W.slice(k).map(x => x.k), O: WO.slice(k).map(r2), H: WH.slice(k).map(r2), L: WL.slice(k).map(r2), C: WC.slice(k).map(r2), T: WT.slice(k).map(r2), B: WB.slice(k).map(r2) } });
    }
  }
  const d = breakRetest(H, L, C, TOP, BOT, DAILY);
  if (d) {
    const fresh = 20 - 4 * (n - d.r), sc = score(d.run, 20, fresh), k = Math.max(0, Math.min(n - 89, d.b - 20));
    out.push({ ...base, track: 'swing', ...sc, break_date: dayOf(daily[d.b]), retest_date: dayOf(daily[d.r]), days_below_before: d.below, run_pct: r2(d.run),
      cloud_bot: r2(BOT[n]), cloud_top: r2(TOP[n]), ...plan(H[d.r], Math.min(L[d.r], BOT[n]), d.swingHigh),
      bars: { tf: 'daily', D: daily.slice(k).map(dayOf), O: O.slice(k).map(r2), H: H.slice(k).map(r2), L: L.slice(k).map(r2), C: C.slice(k).map(r2), T: TOP.slice(k).map(r2), B: BOT.slice(k).map(r2) } });
  }
  return out;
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
  // Only stocks with positive free cash flow need price data.
  const T = code.match(/const T=`(.*?)`/s)[1].split(/\s+/).filter(t => t && fund.rows[t] && fund.rows[t].fcf_ok === true);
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
    rows.push(...evaluate(t, d, fund.rows[t]));
    bars.delete(t);
  }
  rows.sort((a, b) => (a.track === b.track ? 0 : a.track === 'long' ? -1 : 1) || b.score - a.score);
  const doc = { id: asOf, date: asOf, scanned: T.length, universe_note: 'stocks with positive free cash flow', fundamentals_as_of: fund.generatedAt,
    generatedAt: new Date().toISOString(), strategy: 'buffett v2 (200 PB cloud break and retest, weekly = long-term, daily = swing, FCF > 0)', rows };
  console.log(`Buffett scan ${asOf}: ${T.length} stocks with positive FCF checked, ${rows.filter(r => r.track === 'long').length} long-term, ${rows.filter(r => r.track === 'swing').length} swing`);
  for (const r of rows) console.log(`${r.track.padEnd(6)} ${r.ticker.padEnd(6)} score ${String(r.score).padStart(3)}  close ${r.close}  entry ${r.entry} stop ${r.stop} (${r.risk_pct}%)  run ${r.run_pct}%  rev ${r.rev_yoy}%  fcf yield ${r.fcf_yield_pct}%`);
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
