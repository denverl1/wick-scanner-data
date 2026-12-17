#!/usr/bin/env node
// Swing fix-up study: the daily 200 PB break-and-retest, tested with different entry filters and exits side by side.
// Every signal is found once, its features are recorded at the signal bar (no look-ahead), and then every exit
// rule is simulated on it. The report crosses filters x exits and splits each into first half / second half so a fix
// that only worked in one period stands out.
// Usage: node backtest_swing_variants.mjs [--push]   (about 15-20 min; uses the SEC cache from backtest_buffett.mjs)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { ema, breakRetest, DAILY } from './buffett_scan.mjs';
import { bars, secFor, fundAt, get, toWeeksV, dayOf } from './backtest_buffett.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(HERE, 'data');
const COST = 0.10, MAXHOLD = 60;
const r2 = x => (x == null || !isFinite(x) ? null : +x.toFixed(2));
const sma = (a, p) => a.map((_, i) => (i < p - 1 ? null : a.slice(i - p + 1, i + 1).reduce((x, y) => x + y, 0) / p));
function atr(H, L, C, p = 14) { const tr = H.map((h, i) => (i ? Math.max(h - L[i], Math.abs(h - C[i - 1]), Math.abs(L[i] - C[i - 1])) : h - L[i])); return ema(tr, 2 * p - 1); }

// ---------- exits: each returns {exit, k, how} given fill bar j ----------
function runExit(kind, o, j, fill, stop) {
  const { H, L, C, O, E20, A, n } = o, R = fill - stop;
  let trail = stop, best = fill;
  for (let k = j; k <= Math.min(n, j + MAXHOLD); k++) {
    if (k > j && O[k] <= trail) return { exit: O[k], k, how: trail > stop ? 'trail' : 'stop' };
    if (L[k] <= trail) return { exit: trail, k, how: trail > stop ? 'trail' : 'stop' };
    if (kind === '2R' || kind === '3R') {
      const tgt = fill + (kind === '2R' ? 2 : 3) * R;
      if (k > j && O[k] >= tgt) return { exit: O[k], k, how: 'target' };
      if (H[k] >= tgt) return { exit: tgt, k, how: 'target' };
    }
    if (kind === 'ema20' && k > j && C[k] < E20[k] && C[k] > fill) return { exit: C[k], k, how: 'ema20' }; // only once in profit
    if (kind === 'chandelier') { best = Math.max(best, H[k]); trail = Math.max(trail, best - 3 * A[k]); }
    if (kind === 'breakeven' && H[k] >= fill + R) { trail = Math.max(trail, fill); }
    if (kind === 'breakeven') { const tgt = fill + 3 * R; if (H[k] >= tgt) return { exit: Math.max(tgt, k > j ? O[k] : tgt), k, how: 'target' }; }
    if (kind === 'hold20' && k - j >= 20) return { exit: C[k], k, how: 'time' };
  }
  const k = Math.min(n, j + MAXHOLD); return { exit: C[k], k, how: k === n && j + MAXHOLD > n ? 'open' : 'time' };
}
const EXITS = ['2R', '3R', 'ema20', 'chandelier', 'breakeven', 'hold20'];
const EXIT_NAMES = { '2R': 'Current: 2R target or stop', '3R': '3R target or stop', ema20: 'Ride it: exit on a close under the 20 EMA (once in profit)',
  chandelier: 'Trailing stop 3 ATR under the highest high', breakeven: 'Stop to breakeven at +1R, target 3R', hold20: 'Hold 20 sessions, stop only' };

// ---------- filters on recorded features ----------
const FILTERS = {
  none: ['All signals (current rules)', () => true],
  spy: ['Market filter: SPY above its 200-day average', x => x.spy_up === true],
  trend: ['Daily uptrend: 50 EMA above the 200 cloud', x => x.trend_up],
  weekly: ['Above the WEEKLY 200 cloud (long-term uptrend)', x => x.weekly_up],
  candle: ['Strong retest candle: green, closes in top third', x => x.candle_strong],
  quiet: ['Quiet pullback: retest volume under the 20-day average', x => x.vol_ratio < 1],
  run8: ['Bigger breakout: ran 8%+ before the retest', x => x.run >= 8],
  tight: ['Tight stop: risk under 4%', x => x.risk_pct < 4],
  fcf: ['Positive free cash flow', x => x.fcf === true],
  spy_weekly: ['SPY filter + above weekly cloud', x => x.spy_up === true && x.weekly_up],
  spy_weekly_candle: ['SPY filter + weekly cloud + strong candle', x => x.spy_up === true && x.weekly_up && x.candle_strong],
  spy_trend_quiet: ['SPY filter + daily uptrend + quiet pullback', x => x.spy_up === true && x.trend_up && x.vol_ratio < 1],
};

function study(t, d, D, ex, spyUp) {
  const out = [];
  const n = d.length - 1; if (n < 400) return out;
  const H = d.map(x => x.h), L = d.map(x => x.l), C = d.map(x => x.c), O = d.map(x => x.o), V = d.map(x => x.v);
  const TOP = ema(H, 200), BOT = ema(C, 200), E50 = ema(C, 50), E20 = ema(C, 20), A = atr(H, L, C), VS = sma(V, 20);
  const W = toWeeksV(d), WT = ema(W.map(x => x.h), 200);
  const weekIdx = new Map(W.map((w, i) => [w.k, i]));
  const o = { H, L, C, O, E20, A, n };
  const seen = new Set();
  for (let i = 320; i <= n; i++) {
    const res = breakRetest(H, L, C, TOP, BOT, DAILY, i);
    if (!res || res.r !== i || seen.has(res.b)) continue;
    seen.add(res.b);
    if (C[i] < 10 || !VS[i] || VS[i] < 5e5) continue;
    const entry = H[i], stop = Math.min(L[i], BOT[i]);
    if (!(entry > stop)) continue;
    // features known at the signal bar's close
    const wi = weekIdx.get(W.find(w => w.k <= D[i] && D[i] <= w.last)?.k);
    const prevW = wi != null && wi > 0 ? wi - 1 : null; // last COMPLETED week
    const rng = H[i] - L[i];
    const f = fundAt(ex, D[i]);
    const x = { t, signal: D[i], half: null, run: r2(res.run), risk_pct: r2((entry - stop) / entry * 100),
      spy_up: spyUp.get(D[i]) ?? null, trend_up: E50[i] > BOT[i], weekly_up: prevW != null && W.length > 210 ? W[prevW].c > WT[prevW] : false,
      candle_strong: C[i] > O[i] && rng > 0 && (C[i] - L[i]) / rng >= 2 / 3, vol_ratio: r2(V[i] / VS[i]), fcf: f ? f.fcf_ok : null, res: {} };
    let j = -1; for (let k = i + 1; k <= Math.min(n, i + 5); k++) if (H[k] >= entry) { j = k; break; }
    if (j < 0) continue; // never triggered
    const fill = Math.max(O[j], entry), R = fill - stop;
    x.entry_date = D[j];
    for (const e of EXITS) {
      const r = runExit(e, o, j, fill, stop);
      x.res[e] = { R: r2(((r.exit - fill) - fill * COST / 100) / R), ret: r2((r.exit / fill - 1) * 100 - COST), held: r.k - j, how: r.how };
    }
    out.push(x);
  }
  return out;
}

function agg(list, e) {
  const rs = list.map(x => x.res[e]).filter(Boolean);
  if (!rs.length) return { n: 0 };
  const R = rs.map(r => r.R), ret = rs.map(r => r.ret), avg = a => a.reduce((x, y) => x + y, 0) / a.length;
  const gw = ret.filter(v => v > 0).reduce((a, b) => a + b, 0), gl = -ret.filter(v => v <= 0).reduce((a, b) => a + b, 0);
  return { n: rs.length, win_pct: r2(ret.filter(v => v > 0).length / ret.length * 100), avg_R: r2(avg(R)), avg_ret: r2(avg(ret)), pf: gl ? r2(gw / gl) : null, held: r2(avg(rs.map(r => r.held))) };
}

async function main() {
  const code = fs.readFileSync(path.join(HERE, 'scans', 'wick.js'), 'utf8');
  const T = [...new Set(code.match(/const T=`(.*?)`/s)[1].split(/\s+/).filter(Boolean))];
  const map = await get('https://www.sec.gov/files/company_tickers.json');
  const cikOf = new Map(Object.values(map).map(x => [x.ticker.toUpperCase().replace(/\./g, '-'), String(x.cik_str).padStart(10, '0')]));
  const S = T.filter(t => cikOf.has(t));
  const spyBars = (await bars(['SPY'])).get('SPY') || [];
  const sc = spyBars.map(x => x.c), s200 = sma(sc, 200);
  const spyUp = new Map(spyBars.map((x, i) => [dayOf(x), s200[i] == null ? null : sc[i] > s200[i]]));
  const all = []; let done = 0; const t0 = Date.now();
  for (let i = 0; i < S.length; i += 25) {
    const chunk = S.slice(i, i + 25), b = await bars(chunk);
    for (const t of chunk) {
      const d = b.get(t); done++;
      if (!d || d.length < 400) continue;
      const ex = await secFor(cikOf.get(t));
      all.push(...study(t, d, d.map(dayOf), ex, spyUp));
    }
    console.log(`${done}/${S.length} stocks, ${all.length} trades, ${Math.round((Date.now() - t0) / 60000)} min`);
  }
  const dates = all.map(x => x.signal).sort(), mid = dates[Math.floor(dates.length / 2)];
  const grid = {};
  for (const [fk, [fname, fn]] of Object.entries(FILTERS)) {
    const L = all.filter(fn);
    grid[fk] = { name: fname, exits: {} };
    for (const e of EXITS) grid[fk].exits[e] = { all: agg(L, e), first: agg(L.filter(x => x.signal < mid), e), second: agg(L.filter(x => x.signal >= mid), e) };
  }
  // years for the best few combos are computed in the analysis step from the trade list
  const doc = { generatedAt: new Date().toISOString(), split_date: mid, trades: all.length, exits: EXIT_NAMES, grid,
    rows: all.map(x => [x.t, x.signal, x.run, x.risk_pct, x.spy_up, x.trend_up, x.weekly_up, x.candle_strong, x.vol_ratio, x.fcf, ...EXITS.map(e => x.res[e].R)]),
    row_fields: ['t', 'signal', 'run', 'risk_pct', 'spy_up', 'trend_up', 'weekly_up', 'candle_strong', 'vol_ratio', 'fcf', ...EXITS.map(e => 'R_' + e)] };
  const dir = path.join(DATA_DIR, 'backtests'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'swing_variants.json'), JSON.stringify(doc));
  console.log('swing variants', JSON.stringify({ ok: true, trades: all.length }));
  for (const [fk, g] of Object.entries(grid)) console.log(fk.padEnd(18), EXITS.map(e => `${e}:${g.exits[e].all.avg_R}R/${g.exits[e].all.pf}`).join('  '), 'n=' + g.exits['2R'].all.n);
  if (process.argv.includes('--push')) {
    const git = (...a) => execFileSync('git', ['-C', HERE, ...a], { stdio: 'inherit' });
    try { git('add', '-A', 'data/backtests'); try { git('commit', '--quiet', '-m', 'swing variants backtest'); } catch {} git('pull', '--rebase', '--autostash', '--quiet'); git('push', '--quiet'); }
    catch (e) { console.error('git push failed:', e.message); process.exitCode = 1; }
  }
}
main().catch(e => { console.error('swing variants failed:', e.message); process.exit(1); });
