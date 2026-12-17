#!/usr/bin/env node
// Backtest of the Buffett Scanner: 200 PB cloud break and retest, weekly (long-term) and daily (swing).
// Walks every stock in the scanner's universe bar by bar, flags each setup the day/week it would have shown up,
// then trades it by the card's rules. Fundamentals are point-in-time: only SEC numbers filed BEFORE the signal date are used.
//
// Rules simulated
//   entry : buy stop above the retest candle's high, valid for 5 sessions (daily) / 2 weeks (weekly); gap opens fill at the open
//   stop  : under the retest low or the cloud bottom, whichever is lower (gap opens below the stop fill at the open)
//   swing exit    : 2R target, stop, or 60 sessions
//   long-term exit: stop, a weekly close under the cloud bottom, or 156 weeks
//   costs : 0.10% round trip
// Also records plain forward returns after entry (and SPY's over the same dates) so the setup can be judged without exit rules.
// Usage: node backtest_buffett.mjs [--push]   (about 20-40 min; SEC data is cached in ./cache/sec)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { ema, breakRetest, DAILY, WEEKLY } from './buffett_scan.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(HERE, 'data');
const CACHE = path.join(HERE, 'cache', 'sec'); fs.mkdirSync(CACHE, { recursive: true });
try {
  for (const line of fs.readFileSync(path.join(HERE, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}
const KEY = process.env.APCA_API_KEY_ID, SECRET = process.env.APCA_API_SECRET_KEY;
const UA = process.env.SEC_UA || 'WickScanner contact@example.com';
const START = '2016-01-01', COST = 0.10;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const r2 = x => (x == null || !isFinite(x) ? null : +x.toFixed(2));
const DAY = 864e5, days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
const dayOf = x => new Date(new Date(x.t).getTime() + 12 * 3600e3).toISOString().slice(0, 10);
const weekKey = d => { const t = new Date(d + 'T12:00:00Z'), w = (t.getUTCDay() + 6) % 7; return new Date(t.getTime() - w * DAY).toISOString().slice(0, 10); };

// ---------- prices ----------
let feed = process.env.ALPACA_FEED || 'sip';
async function bars(symbols) {
  const out = new Map(); let token = '';
  const end = new Date(Date.now() - 16 * 60e3).toISOString();
  do {
    const q = new URLSearchParams({ symbols: symbols.map(s => s.replace(/-/g, '.')).join(','), timeframe: '1Day', start: START, end, limit: '10000', adjustment: 'all', feed });
    if (token) q.set('page_token', token);
    let res;
    for (let a = 0; a < 6; a++) {
      try { res = await fetch((process.env.ALPACA_BASE || 'https://data.alpaca.markets') + '/v2/stocks/bars?' + q, { headers: { 'APCA-API-KEY-ID': KEY, 'APCA-API-SECRET-KEY': SECRET }, signal: AbortSignal.timeout(60000) }); }
      catch { await sleep(3000 * (a + 1)); continue; }
      if (res.status === 429 || res.status >= 500) { await sleep(3000 * (a + 1)); continue; }
      break;
    }
    if (!res) return out;
    if (res.status === 403 && feed === 'sip') { feed = 'iex'; return bars(symbols); }
    if (res.status === 400 && symbols.length > 1) { const h = Math.ceil(symbols.length / 2); for (const p of [symbols.slice(0, h), symbols.slice(h)]) for (const [k, v] of await bars(p)) out.set(k, v); return out; }
    if (res.status >= 400) return out;
    const body = await res.json();
    for (const [s, list] of Object.entries(body.bars || {})) { const t = s.replace(/\./g, '-'); out.set(t, (out.get(t) || []).concat(list)); }
    token = body.next_page_token || '';
  } while (token);
  return out;
}

// ---------- SEC, point in time ----------
async function get(url) {
  for (let a = 0; a < 4; a++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(60000) });
      if (res.status === 404) return null;
      if (res.status === 429 || res.status >= 500) { await sleep(2000 * (a + 1)); continue; }
      if (res.status === 403) throw new Error('SEC refused the request (403): set SEC_UA in .env');
      return await res.json();
    } catch (e) { if (String(e.message).includes('403')) throw e; await sleep(1500 * (a + 1)); }
  }
  return null;
}
const REV = ['RevenueFromContractWithCustomerExcludingAssessedTax', 'Revenues', 'RevenueFromContractWithCustomerIncludingAssessedTax',
  'SalesRevenueNet', 'SalesRevenueGoodsNet', 'RevenuesNetOfInterestExpense', 'InterestAndDividendIncomeOperating'];
const OCF = ['NetCashProvidedByUsedInOperatingActivities', 'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations'];
const CAPEX = ['PaymentsToAcquirePropertyPlantAndEquipment', 'PaymentsToAcquireProductiveAssets', 'PaymentsForCapitalImprovements'];
// keep only what the point-in-time math needs: duration facts from 10-K/10-Q with their filing dates
function extract(facts, sic) {
  const ex = { sic, tags: {}, shares: [] };
  for (const t of [...REV, ...OCF, ...CAPEX]) {
    const arr = facts?.['us-gaap']?.[t]?.units?.USD; if (!arr) continue;
    const keep = [];
    for (const f of arr) {
      if (!f.start || !f.end || !f.filed || !/^10-[KQ]/.test(f.form || '')) continue;
      const d = days(f.start, f.end); if (d < 80 || d > 380) continue;
      keep.push([f.start, f.end, f.val, f.filed]);
    }
    if (keep.length) ex.tags[t] = keep;
  }
  const sh = facts?.dei?.EntityCommonStockSharesOutstanding?.units?.shares || [];
  ex.shares = sh.filter(x => x.end && x.filed).map(x => [x.end, x.val, x.filed]);
  return ex;
}
async function secFor(cik) {
  const f = path.join(CACHE, cik + '.json');
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const facts = await get(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`); await sleep(150);
  const sub = await get(`https://data.sec.gov/submissions/CIK${cik}.json`); await sleep(150);
  const ex = facts ? extract(facts.facts, sub && sub.sic ? Number(sub.sic) : null) : null;
  fs.writeFileSync(f, JSON.stringify(ex));
  return ex;
}
// same math as fundamentals.mjs, but only with facts filed on or before `asOf`
function seriesAt(ex, tag, asOf) {
  const by = new Map();
  for (const [start, end, val, filed] of ex.tags[tag] || []) {
    if (filed > asOf) continue;
    const k = start + '|' + end, o = by.get(k);
    if (!o || filed > o.filed) by.set(k, { start, end, val, dur: days(start, end), filed });
  }
  return [...by.values()];
}
const near = (a, b, tol) => Math.abs(days(a, b)) <= tol;
const minus365 = d => new Date(Date.parse(d) - 365 * DAY).toISOString().slice(0, 10);
function ytdPair(s, end) {
  const cur = s.filter(x => x.end === end).sort((a, b) => b.dur - a.dur)[0]; if (!cur) return null;
  const prev = s.find(x => near(x.end, minus365(end), 20) && Math.abs(x.dur - cur.dur) <= 20);
  return { cur, prev };
}
function ttm(s, end) {
  const p = ytdPair(s, end); if (!p) return null;
  if (p.cur.dur >= 350) return p.cur.val;
  if (!p.prev) return null;
  const fy = s.find(x => x.dur >= 350 && near(x.end, new Date(Date.parse(p.cur.start) - DAY).toISOString().slice(0, 10), 20));
  return fy ? fy.val + p.cur.val - p.prev.val : null;
}
function latest(list) { return list.reduce((m, x) => (x.end > m ? x.end : m), ''); }
function fundAt(ex, asOf) {
  if (!ex) return null;
  const fresh = end => end && days(end, asOf) < 550;
  const out = { fcf_ok: null, rev_yoy: null, fcf_ttm: null, revenue: null, months: 12, shares: null };
  // revenue: among tags current within 100 days of the newest, the largest
  let best = null; const cands = [];
  for (const t of REV) { const s = seriesAt(ex, t, asOf); if (!s.length) continue; const e = latest(s), top = s.filter(x => x.end === e).sort((a, b) => b.dur - a.dur)[0]; cands.push({ s, e, v: Math.abs(top.val) / top.dur }); }
  if (cands.length) { const nw = cands.reduce((m, x) => (x.e > m ? x.e : m), ''); best = cands.filter(x => days(x.e, nw) <= 100).sort((a, b) => b.v - a.v)[0]; }
  if (best && fresh(best.e)) {
    const p = ytdPair(best.s, best.e);
    if (p && p.prev && p.prev.val > 0) { out.rev_yoy = (p.cur.val / p.prev.val - 1) * 100; out.revenue = p.cur.val; out.months = p.cur.dur >= 350 ? 12 : Math.round(p.cur.dur / 30.4); }
  }
  let o = null;
  for (const t of OCF) { const s = seriesAt(ex, t, asOf); if (s.length && (!o || latest(s) > o.e)) o = { s, e: latest(s) }; }
  if (o && fresh(o.e)) {
    const ocf = ttm(o.s, o.e);
    let capex = null;
    for (const t of CAPEX) { const s = seriesAt(ex, t, asOf); if (s.some(x => x.end === o.e)) { capex = ttm(s, o.e); if (capex != null) break; } }
    if (ocf != null) {
      out.fcf_ttm = ocf - Math.abs(capex || 0);
      const fin = ex.sic >= 6000 && ex.sic < 6400;
      out.fcf_ok = fin || capex == null ? null : out.fcf_ttm > 0;
    }
  }
  const sh = (ex.shares || []).filter(x => x[2] <= asOf && days(x[0], asOf) < 550).sort((a, b) => (a[0] < b[0] ? 1 : -1))[0];
  if (sh) out.shares = sh[1];
  return out;
}
function scoreAt(f, close, run, runCap, fresh) {
  if (!f) return null;
  const revTTM = f.revenue ? f.revenue * 12 / f.months : null;
  const margin = revTTM && f.fcf_ttm != null ? f.fcf_ttm / revTTM * 100 : null;
  const yld = f.shares && f.fcf_ttm != null ? f.fcf_ttm / (f.shares * close) * 100 : null;
  const sY = yld == null ? 0 : Math.max(0, Math.min(yld, 8)) / 8 * 25;
  const sR = f.rev_yoy == null ? 0 : Math.max(0, Math.min(f.rev_yoy, 25)) / 25 * 20;
  const sM = margin == null ? 0 : Math.max(0, Math.min(margin, 25)) / 25 * 15;
  return { score: Math.round(sY + sR + sM + Math.min(run, runCap) / runCap * 20 + fresh), yld: r2(yld), margin: r2(margin) };
}

// ---------- bars helpers ----------
function toWeeksV(list) {
  const out = []; let c = null;
  for (const x of list) {
    const d = dayOf(x), k = weekKey(d);
    if (!c || c.k !== k) { c = { k, last: d, o: x.o, h: x.h, l: x.l, c: x.c, v: x.v }; out.push(c); }
    else { c.h = Math.max(c.h, x.h); c.l = Math.min(c.l, x.l); c.c = x.c; c.v += x.v; c.last = d; }
  }
  return out;
}

// ---------- simulation ----------
function simDaily(t, d, D, ex, spy) {
  const trades = [];
  const n = d.length - 1; if (n < 400) return trades;
  const H = d.map(x => x.h), L = d.map(x => x.l), C = d.map(x => x.c), O = d.map(x => x.o), V = d.map(x => x.v);
  const TOP = ema(H, 200), BOT = ema(C, 200);
  const seen = new Set();
  for (let i = 320; i <= n; i++) {
    const res = breakRetest(H, L, C, TOP, BOT, DAILY, i);
    if (!res || res.r !== i || seen.has(res.b)) continue;
    seen.add(res.b);
    let vol = 0; for (let k = i - 19; k <= i; k++) vol += V[k];
    if (C[i] < 10 || vol / 20 < 5e5) continue;
    const entry = H[i], stop = Math.min(L[i], BOT[i]);
    if (!(entry > stop)) continue;
    const f = fundAt(ex, D[i]);
    const tr = { t, track: 'swing', signal: D[i], fcf: f ? f.fcf_ok : null, rev: f ? r2(f.rev_yoy) : null, run: r2(res.run) };
    const sc = scoreAt(f, C[i], res.run, 20, 20); if (sc) Object.assign(tr, sc);
    let j = -1; for (let k = i + 1; k <= Math.min(n, i + 5); k++) if (H[k] >= entry) { j = k; break; }
    if (j < 0) { tr.filled = false; trades.push(tr); continue; }
    const fill = Math.max(O[j], entry), R = fill - stop, target = fill + 2 * R;
    let exit = null, xk = null, how = 'time';
    for (let k = j; k <= Math.min(n, j + 60); k++) {
      if (k > j && O[k] <= stop) { exit = O[k]; xk = k; how = 'stop'; break; }
      if (L[k] <= stop) { exit = stop; xk = k; how = 'stop'; break; }
      if (k > j && O[k] >= target) { exit = O[k]; xk = k; how = 'target'; break; }
      if (H[k] >= target) { exit = target; xk = k; how = 'target'; break; }
    }
    if (exit == null) { xk = Math.min(n, j + 60); exit = C[xk]; if (xk === n && j + 60 > n) how = 'open'; }
    const ret = (exit / fill - 1) * 100 - COST;
    Object.assign(tr, { filled: true, entry_date: D[j], fill: r2(fill), stop: r2(stop), exit_date: D[xk], exit: r2(exit), how, held: xk - j, R: r2(((exit - fill) - fill * COST / 100) / R), ret: r2(ret) });
    for (const h of [20, 60, 120]) if (j + h <= n) { tr['f' + h] = r2((C[j + h] / fill - 1) * 100); const s0 = spy.get(D[j]), s1 = spy.get(D[j + h]); if (s0 && s1) tr['s' + h] = r2((s1.c / s0.o - 1) * 100); }
    trades.push(tr);
  }
  return trades;
}
function simWeekly(t, W, ex, spyW) {
  const trades = [];
  const m = W.length - 1; if (m < 240) return trades;
  const H = W.map(x => x.h), L = W.map(x => x.l), C = W.map(x => x.c), O = W.map(x => x.o), V = W.map(x => x.v);
  const TOP = ema(H, 200), BOT = ema(C, 200);
  const seen = new Set();
  for (let i = 220; i <= m; i++) {
    const res = breakRetest(H, L, C, TOP, BOT, WEEKLY, i);
    if (!res || res.r !== i || seen.has(res.b)) continue;
    seen.add(res.b);
    if (C[i] < 10 || (V[i] + V[i - 1] + V[i - 2] + V[i - 3]) / 20 < 5e5) continue;
    const entry = H[i], stop = Math.min(L[i], BOT[i]);
    if (!(entry > stop)) continue;
    const f = fundAt(ex, W[i].last);
    const tr = { t, track: 'long', signal: W[i].k, fcf: f ? f.fcf_ok : null, rev: f ? r2(f.rev_yoy) : null, run: r2(res.run) };
    const sc = scoreAt(f, C[i], res.run, 40, 20); if (sc) Object.assign(tr, sc);
    let j = -1; for (let k = i + 1; k <= Math.min(m, i + 2); k++) if (H[k] >= entry) { j = k; break; }
    if (j < 0) { tr.filled = false; trades.push(tr); continue; }
    const fill = Math.max(O[j], entry), R = fill - stop;
    let exit = null, xk = null, how = 'time';
    for (let k = j; k <= Math.min(m, j + 156); k++) {
      if (k > j && O[k] <= stop) { exit = O[k]; xk = k; how = 'stop'; break; }
      if (L[k] <= stop) { exit = stop; xk = k; how = 'stop'; break; }
      if (C[k] < BOT[k]) { exit = C[k]; xk = k; how = 'cloud'; break; }
    }
    if (exit == null) { xk = Math.min(m, j + 156); exit = C[xk]; if (xk === m && j + 156 > m) how = 'open'; }
    const ret = (exit / fill - 1) * 100 - COST;
    Object.assign(tr, { filled: true, entry_date: W[j].k, fill: r2(fill), stop: r2(stop), exit_date: W[xk].k, exit: r2(exit), how, held: xk - j, R: r2(((exit - fill) - fill * COST / 100) / R), ret: r2(ret) });
    for (const h of [13, 26, 52]) if (j + h <= m) { tr['f' + h] = r2((C[j + h] / fill - 1) * 100); const s0 = spyW.get(W[j].k), s1 = spyW.get(W[j + h].k); if (s0 && s1) tr['s' + h] = r2((s1.c / s0.o - 1) * 100); }
    trades.push(tr);
  }
  return trades;
}

// ---------- summary ----------
function stats(list, horizons) {
  const f = list.filter(x => x.filled);
  if (!f.length) return { signals: list.length, trades: 0 };
  const R = f.map(x => x.R).filter(x => x != null), ret = f.map(x => x.ret);
  const wins = f.filter(x => x.ret > 0), gw = wins.reduce((a, x) => a + x.ret, 0), gl = -f.filter(x => x.ret <= 0).reduce((a, x) => a + x.ret, 0);
  const avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null, med = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  const o = { signals: list.length, trades: f.length, win_pct: r2(wins.length / f.length * 100), avg_R: r2(avg(R)), med_R: r2(med(R)), avg_ret: r2(avg(ret)), med_ret: r2(med(ret)),
    profit_factor: gl ? r2(gw / gl) : null, avg_held: r2(avg(f.map(x => x.held))), exits: {} };
  for (const x of f) o.exits[x.how] = (o.exits[x.how] || 0) + 1;
  for (const h of horizons) {
    const g = f.filter(x => x['f' + h] != null && x['s' + h] != null);
    if (!g.length) continue;
    o['fwd' + h] = { n: g.length, avg: r2(avg(g.map(x => x['f' + h]))), spy: r2(avg(g.map(x => x['s' + h]))), excess: r2(avg(g.map(x => x['f' + h] - x['s' + h]))), beat_spy_pct: r2(g.filter(x => x['f' + h] > x['s' + h]).length / g.length * 100) };
  }
  return o;
}
function summarize(all) {
  const out = {};
  for (const [track, hz] of [['swing', [20, 60, 120]], ['long', [13, 26, 52]]]) {
    const T = all.filter(x => x.track === track);
    const fcfY = T.filter(x => x.fcf === true);
    const dates = fcfY.filter(x => x.filled).map(x => x.signal).sort(), mid = dates[Math.floor(dates.length / 2)] || '';
    const byScore = [...fcfY].filter(x => x.score != null).sort((a, b) => a.score - b.score), third = Math.floor(byScore.length / 3);
    out[track] = {
      all: stats(T, hz), fcf_positive: stats(fcfY, hz), fcf_negative: stats(T.filter(x => x.fcf === false), hz), fcf_unknown: stats(T.filter(x => x.fcf == null), hz),
      fcf_positive_first_half: stats(fcfY.filter(x => x.signal < mid), hz), fcf_positive_second_half: stats(fcfY.filter(x => x.signal >= mid), hz), split_date: mid,
      score_low: stats(byScore.slice(0, third), hz), score_mid: stats(byScore.slice(third, 2 * third), hz), score_high: stats(byScore.slice(2 * third), hz),
      score_cutoffs: byScore.length ? [byScore[third]?.score, byScore[2 * third]?.score] : null,
      uptrend_daily: track === 'swing' ? null : undefined,
    };
    const years = {};
    for (const x of fcfY.filter(x => x.filled)) (years[x.signal.slice(0, 4)] = years[x.signal.slice(0, 4)] || []).push(x);
    out[track].fcf_positive_by_year = Object.fromEntries(Object.entries(years).sort().map(([y, l]) => [y, stats(l, hz)]));
  }
  return out;
}

async function main() {
  if (!KEY || !SECRET) throw new Error('Missing Alpaca keys in .env');
  const code = fs.readFileSync(path.join(HERE, 'scans', 'wick.js'), 'utf8');
  const T = [...new Set(code.match(/const T=`(.*?)`/s)[1].split(/\s+/).filter(Boolean))];
  const map = await get('https://www.sec.gov/files/company_tickers.json');
  if (!map) throw new Error('could not load the SEC ticker list');
  const cikOf = new Map(Object.values(map).map(x => [x.ticker.toUpperCase().replace(/\./g, '-'), String(x.cik_str).padStart(10, '0')]));
  const S = T.filter(t => cikOf.has(t)); // operating companies only (ETFs have no SEC filings)
  console.log(`universe ${T.length}, with SEC filings ${S.length}`);
  const spyBars = (await bars(['SPY'])).get('SPY') || [];
  const spy = new Map(spyBars.map(x => [dayOf(x), x]));
  const spyW = new Map(toWeeksV(spyBars).map(x => [x.k, x]));
  const all = []; let done = 0; const t0 = Date.now();
  for (let i = 0; i < S.length; i += 25) {
    const chunk = S.slice(i, i + 25), b = await bars(chunk);
    for (const t of chunk) {
      const d = b.get(t); done++;
      if (!d || d.length < 400) continue;
      const ex = await secFor(cikOf.get(t));
      const D = d.map(dayOf);
      all.push(...simDaily(t, d, D, ex, spy));
      all.push(...simWeekly(t, toWeeksV(d), ex, spyW));
    }
    console.log(`${done}/${S.length} stocks, ${all.length} signals, ${Math.round((Date.now() - t0) / 60000)} min`);
  }
  const doc = { generatedAt: new Date().toISOString(), strategy: 'buffett v2 break and retest', data_from: START, feed, universe: S.length,
    rules: { daily: DAILY, weekly: WEEKLY, cost_pct_round_trip: COST, swing_exit: '2R target, stop, or 60 sessions', long_exit: 'stop, weekly close under the cloud bottom, or 156 weeks' },
    caveats: ['Universe is today\'s list of stocks (survivorship bias: companies that failed or were delisted are missing, which flatters results).',
      'Weekly cloud needs about 4 years of history to settle, so weekly signals start in mid-2020 and the sample is small.',
      'Fills assume the stop or entry price is available; slippage beyond the 0.10% cost is not modeled.'],
    summary: summarize(all), trades: all.filter(x => x.filled).map(x => [x.t, x.track, x.signal, x.entry_date, x.fill, x.exit_date, x.exit, x.how, x.R, x.ret, x.fcf, x.score ?? null]) };
  const dir = path.join(DATA_DIR, 'backtests'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'buffett_bt.json'), JSON.stringify(doc));
  console.log('backtest', JSON.stringify({ ok: true, signals: all.length, trades: doc.trades.length }));
  console.log(JSON.stringify(doc.summary, null, 1).slice(0, 4000));
  if (process.argv.includes('--push')) {
    const git = (...a) => execFileSync('git', ['-C', HERE, ...a], { stdio: 'inherit' });
    try { git('add', '-A', 'data/backtests'); try { git('commit', '--quiet', '-m', 'buffett backtest'); } catch {} git('pull', '--rebase', '--autostash', '--quiet'); git('push', '--quiet'); }
    catch (e) { console.error('git push failed:', e.message); process.exitCode = 1; }
  }
}
export { bars, secFor, fundAt, get, toWeeksV, dayOf, weekKey, stats };
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch(e => { console.error('backtest failed:', e.message); process.exit(1); });
}
