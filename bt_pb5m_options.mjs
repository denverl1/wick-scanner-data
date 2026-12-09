#!/usr/bin/env node
// Options simulation for the 5-minute PB EMA 200 first-retest rejection strategy (filters 1+2) on SPY and QQQ.
// Option prices are MODELED with Black-Scholes from the real underlying path; no historical option quotes are used.
// Usage: node bt_pb5m_options.mjs [startBalance=10000] [riskPct=10]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
try {
  for (const line of fs.readFileSync(path.join(HERE, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch {}
const KEY = process.env.APCA_API_KEY_ID, SECRET = process.env.APCA_API_SECRET_KEY;
if (!KEY || !SECRET) { console.error('Missing Alpaca keys in .env'); process.exit(1); }
const BASE = process.env.ALPACA_BASE || 'https://data.alpaca.markets';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const START = '2020-01-01', SPLIT = '2024-01-01';

const RULES = { minWickPct: 40, closeZonePct: 60, minBarsAfterBreak: 3, skipFirstMinutes: 15, lastEntryMinute: 930, slipPerShare: 0.01 };
const FILT = { minExtPct: 0.3, slopeBars: 20, midStart: 660, midEnd: 840 };

const nyFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
function nyParts(iso) {
  const p = Object.fromEntries(nyFmt.formatToParts(new Date(iso)).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, min: (p.hour === '24' ? 0 : +p.hour) * 60 + +p.minute };
}
async function getBars(sym, timeframe, start) {
  const out = []; let token = '';
  const end = new Date(Date.now() - 16 * 60e3).toISOString();
  do {
    const q = new URLSearchParams({ symbols: sym, timeframe, start, end, limit: '10000', adjustment: 'split', feed: 'sip' });
    if (token) q.set('page_token', token);
    let res;
    for (let a = 0; a < 6; a++) {
      try { res = await fetch(`${BASE}/v2/stocks/bars?${q}`, { headers: { 'APCA-API-KEY-ID': KEY, 'APCA-API-SECRET-KEY': SECRET }, signal: AbortSignal.timeout(60000) }); }
      catch { await sleep(3000); continue; }
      if (res.status === 429 || res.status >= 500) { await sleep(3000 * (a + 1)); continue; }
      break;
    }
    if (!res || res.status >= 400) throw new Error(`Alpaca error ${res && res.status} for ${sym}`);
    const body = await res.json();
    for (const b of (body.bars && body.bars[sym]) || []) {
      const { day, min } = nyParts(b.t);
      if (timeframe === '1Day') out.push({ day: new Date(new Date(b.t).getTime() + 12 * 3600e3).toISOString().slice(0, 10), c: b.c });
      else if (min >= 570 && min < 960) out.push({ day, min, o: b.o, h: b.h, l: b.l, c: b.c });
    }
    token = body.next_page_token || '';
    process.stderr.write(`\r${sym} ${timeframe}: ${out.length} bars`);
  } while (token);
  process.stderr.write('\n');
  return out;
}

// SPY daily regime, known before each session: prior day's close vs prior day's EMA200 of closes
function regimeMap(daily) {
  const m = new Map(); let e = daily[0].c; const k = 2 / 201;
  for (let i = 0; i < daily.length; i++) {
    if (i > 0) m.set(daily[i].day, daily[i - 1].c > e ? 'up' : 'down');
    e = daily[i].c * k + e * (1 - k);
  }
  return d => m.get(d) || 'up';
}

// Every first-retest rejection signal, with the features the filters need
function signals(sym, bars, regime) {
  const kE = 2 / 201, out = [];
  let top = bars[0].h, bot = bars[0].c, side = 'none', breakIdx = -1, armed = false, maxExt = 0;
  const botHist = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    top = b.h * kE + top * (1 - kE); bot = b.c * kE + bot * (1 - kE); botHist.push(bot);
    if (i < 400) { side = b.c > top ? 'above' : b.c < bot ? 'below' : side; continue; }
    const nowSide = b.c > top ? 'above' : b.c < bot ? 'below' : 'inside';
    if (nowSide !== 'inside' && nowSide !== side) { side = nowSide; breakIdx = i; armed = true; maxExt = 0; }
    if (!armed) continue;
    if (side === 'above') maxExt = Math.max(maxExt, (b.c - top) / top * 100);
    if (side === 'below') maxExt = Math.max(maxExt, (bot - b.c) / bot * 100);
    if (i === breakIdx) continue;
    const touched = side === 'above' ? b.l <= top : b.h >= bot;
    if (!touched) continue;
    armed = false; // first touch only
    if (i - breakIdx < RULES.minBarsAfterBreak) continue;
    const rng = b.h - b.l; if (rng <= 0) continue;
    let dir = 0;
    if (side === 'above') { const w = (Math.min(b.o, b.c) - b.l) / rng * 100, cp = (b.c - b.l) / rng * 100; if (b.c > top && w >= RULES.minWickPct && cp >= RULES.closeZonePct) dir = 1; }
    else { const w = (b.h - Math.max(b.o, b.c)) / rng * 100, cp = (b.h - b.c) / rng * 100; if (b.c < bot && w >= RULES.minWickPct && cp >= RULES.closeZonePct) dir = -1; }
    if (!dir || b.min < 570 + RULES.skipFirstMinutes || b.min >= RULES.lastEntryMinute) continue;
    const n = bars[i + 1]; if (!n || n.day !== b.day) continue;
    const past = botHist[i - FILT.slopeBars];
    out.push({ sym, i, dir, day: b.day, min: b.min, ext: maxExt, slope: (bot - past) / past * 100, regime: regime(b.day) });
  }
  return out;
}

// Trade one signal: enter next open, stop 1c past the wick, stop first if both touched, out by 3:55
function trade(bars, s, target) {
  const b = bars[s.i], n = bars[s.i + 1], d = s.dir;
  const stop = d > 0 ? b.l - 0.01 : b.h + 0.01, entry = n.o + d * RULES.slipPerShare, risk = d * (entry - stop);
  if (risk <= 0.02) return null;
  const tgt = entry + d * risk * target;
  for (let j = s.i + 1; j < bars.length; j++) {
    const x = bars[j];
    if (d > 0 ? x.l <= stop : x.h >= stop) return { end: j, r: d * (stop - d * RULES.slipPerShare - entry) / risk };
    if (d > 0 ? x.h >= tgt : x.l <= tgt) return { end: j, r: d * (tgt - d * RULES.slipPerShare - entry) / risk };
    if (j + 1 >= bars.length || bars[j + 1].day !== x.day) return { end: j, r: d * (x.c - d * RULES.slipPerShare - entry) / risk };
  }
  return null;
}

function stats(rs) {
  if (!rs.length) return null;
  const sum = rs.reduce((a, r) => a + r, 0), gw = rs.filter(r => r > 0).reduce((a, r) => a + r, 0), gl = -rs.filter(r => r <= 0).reduce((a, r) => a + r, 0);
  let eq = 0, pk = 0, dd = 0; for (const r of rs) { eq += r; pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq); }
  return { n: rs.length, win: rs.filter(r => r > 0).length / rs.length * 100, avg: sum / rs.length, tot: sum, pf: gl ? gw / gl : Infinity, dd };
}
const cell = s => s ? `${String(s.n).padStart(4)} ${s.win.toFixed(0).padStart(3)}% ${(s.avg >= 0 ? '+' : '') + s.avg.toFixed(2)}R ${(s.tot >= 0 ? '+' : '') + s.tot.toFixed(1).padStart(5)}R PF ${s.pf === Infinity ? ' inf' : s.pf.toFixed(2)}` : '   0 trades                  ';


// ---------- options model ----------
const START_BAL = Number(process.argv[2] || 10000), RISK_PCT = Number(process.argv[3] || 10);
const OPT = { ivOverRealized: 1.15, ivFloor: 0.10, spreadPerSide: 0.02, commission: 0.65, rate: 0.04 };
const ncdf = x => { const t = 1 / (1 + 0.2316419 * Math.abs(x)), d = 0.3989423 * Math.exp(-x * x / 2), p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return x > 0 ? 1 - p : p; };
function bs(S, K, T, v, call) {
  if (T <= 1e-6) return Math.max(0, call ? S - K : K - S);
  const d1 = (Math.log(S / K) + (OPT.rate + v * v / 2) * T) / (v * Math.sqrt(T)), d2 = d1 - v * Math.sqrt(T);
  return call ? S * ncdf(d1) - K * Math.exp(-OPT.rate * T) * ncdf(d2) : K * Math.exp(-OPT.rate * T) * ncdf(-d2) - S * ncdf(-d1);
}
// years to expiry, counting calendar time to 4:00pm on the expiry day
const yearsTo = (day, min, expDay) => Math.max(0, (Date.parse(expDay + 'T00:00:00Z') - Date.parse(day + 'T00:00:00Z')) / 864e5 + (960 - min) / 1440) / 365;
function addDays(day, n) { return new Date(Date.parse(day + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10); }
function nextFriday(day, minDays) { let d = addDays(day, minDays); while (new Date(d + 'T12:00:00Z').getUTCDay() !== 5) d = addDays(d, 1); return d; }
// implied vol proxy: 20-day realized vol of daily closes x 1.15, at least 10%
function ivMap(bars) {
  const closes = []; for (let i = 0; i < bars.length; i++) if (i + 1 === bars.length || bars[i + 1].day !== bars[i].day) closes.push({ day: bars[i].day, c: bars[i].c });
  const m = new Map();
  for (let i = 21; i < closes.length; i++) {
    const r = []; for (let j = i - 20; j < i; j++) r.push(Math.log(closes[j].c / closes[j - 1].c));
    const mu = r.reduce((a, x) => a + x, 0) / r.length, sd = Math.sqrt(r.reduce((a, x) => a + (x - mu) ** 2, 0) / (r.length - 1));
    m.set(closes[i].day, Math.max(OPT.ivFloor, sd * Math.sqrt(252) * OPT.ivOverRealized));
  }
  return d => m.get(d) || 0.2;
}

const data = {}, sigs = [], iv = {};
const daily = await getBars('SPY', '1Day', '2018-06-01');
const regime = regimeMap(daily);
for (const s of ['SPY', 'QQQ']) { data[s] = await getBars(s, '5Min', START); iv[s] = ivMap(data[s]); sigs.push(...signals(s, data[s], regime)); }
const chosen = sigs.filter(s => s.dir > 0 && s.regime === 'up' && s.ext >= FILT.minExtPct)
  .sort((a, b) => (a.day + String(a.min).padStart(4)).localeCompare(b.day + String(b.min).padStart(4)));

function simulate(target, expiry, sizing) {
  const busy = { SPY: -1, QQQ: -1 }, log = [];
  let bal = START_BAL, peak = bal, maxDD = 0, streak = 0, worstStreak = 0, blown = false;
  for (const s of chosen) {
    if (s.i <= busy[s.sym]) continue;
    const bars = data[s.sym], b = bars[s.i], n = bars[s.i + 1];
    const t = trade(bars, s, target); if (!t) continue;
    busy[s.sym] = t.end;
    const x = bars[t.end];
    const S0 = n.o, stopPx = b.l - 0.01, K = Math.round(S0), v = iv[s.sym](s.day);
    const exp = expiry === '0DTE' ? s.day : nextFriday(s.day, 5);
    if (expiry === '0DTE' && s.day < '2022-11-14' && s.sym === 'QQQ') continue; // QQQ had no daily expiries before late 2022
    if (expiry === '0DTE' && s.day < '2022-05-11' && s.sym === 'SPY') continue; // SPY daily expiries started May 2022
    const prem0 = bs(S0, K, yearsTo(s.day, n.min, exp), v, true) + OPT.spreadPerSide;
    const atStop = Math.max(0, bs(stopPx, K, yearsTo(s.day, n.min, exp), v, true) - OPT.spreadPerSide); // instant move to the stop
    const lossPer = (prem0 - atStop) * 100 + 2 * OPT.commission;
    // 'stop': size so a drop to the stop loses RISK_PCT of the account, never spending more than the cash balance
    // 'premium': spend RISK_PCT of the account on the calls (the most you can lose is that premium)
    const cap = Math.floor(bal / (prem0 * 100 + OPT.commission));
    const qty = sizing === 'stop' ? Math.min(cap, Math.floor(bal * RISK_PCT / 100 / lossPer)) : Math.floor(bal * RISK_PCT / 100 / (prem0 * 100 + OPT.commission));
    if (qty < 1) { blown = true; break; }
    const risk = n.o + RULES.slipPerShare - stopPx;
    const under = n.o + RULES.slipPerShare + t.r * risk; // the underlying level the share trade exited at (incl. slippage)
    const prem1 = Math.max(0, bs(under, K, yearsTo(x.day, x.min + 5, exp), v, true) - OPT.spreadPerSide);
    const pnl = (prem1 - prem0) * 100 * qty - 2 * OPT.commission * qty;
    const cost = prem0 * 100 * qty;
    bal += pnl; peak = Math.max(peak, bal); maxDD = Math.max(maxDD, (peak - bal) / peak * 100);
    streak = pnl < 0 ? streak + 1 : 0; worstStreak = Math.max(worstStreak, streak);
    log.push({ day: s.day, sym: s.sym, qty, prem0: +prem0.toFixed(2), prem1: +prem1.toFixed(2), pctOfAcct: +(cost / (bal - pnl) * 100).toFixed(1), pnl: +pnl.toFixed(0), bal: +bal.toFixed(0), r: +t.r.toFixed(2) });
  }
  return { log, bal, maxDD, worstStreak, blown };
}

console.log(`\nOptions simulation: PB EMA 200 first retest, filters 1+2 (longs only with SPY above its daily 200, retest after a 0.3%+ move), SPY + QQQ 5-minute`);
console.log(`Start $${START_BAL.toLocaleString()}, risk ${RISK_PCT}% of the CURRENT balance per trade (compounding). Buy at-the-money calls at the next open; exit when the share trade exits (stop, target or 3:55pm).`);
console.log(`Model: Black-Scholes, implied vol = 20-day realized vol x ${OPT.ivOverRealized} (min ${OPT.ivFloor * 100}%), $${OPT.spreadPerSide} lost to the spread on each side, $${OPT.commission}/contract each way. Two ways to size "risk ${RISK_PCT}%": (a) contracts so an instant drop to the stop loses ${RISK_PCT}% of the account, but never spending more than the cash you have; (b) spend ${RISK_PCT}% of the account on the calls.\n`);
const results = [];
for (const sizing of ['stop', 'premium']) for (const expiry of ['weekly', '0DTE']) for (const target of [1, 1.5]) {
  const r = simulate(target, expiry, sizing); results.push({ sizing, expiry, target, ...r });
  const L = r.log, wins = L.filter(x => x.pnl > 0).length;
  const years = (Date.parse(L.at(-1)?.day || START) - Date.parse(L[0]?.day || START)) / (365.25 * 864e5) || 1;
  const cagr = L.length ? ((r.bal / START_BAL) ** (1 / years) - 1) * 100 : 0;
  const avgPct = L.length ? L.reduce((a, x) => a + x.pnl / (x.bal - x.pnl) * 100, 0) / L.length : 0;
  const worst = L.length ? Math.min(...L.map(x => x.pnl / (x.bal - x.pnl) * 100)) : 0, best = L.length ? Math.max(...L.map(x => x.pnl / (x.bal - x.pnl) * 100)) : 0;
  const label = expiry === 'weekly' ? 'Weekly calls (next Friday, 5+ days out)' : '0DTE calls (expire same day; from 2022 only)';
  console.log(`[${sizing === 'stop' ? `Lose ${RISK_PCT}% if stopped (capped at cash)` : `Spend ${RISK_PCT}% on premium`}] ${label}, target ${target}R:`);
  console.log(`  ${L.length} trades, ${wins} winners (${L.length ? (wins / L.length * 100).toFixed(0) : 0}%). $${START_BAL.toLocaleString()} -> $${Math.round(r.bal).toLocaleString()}${r.blown ? ' (ACCOUNT TOO SMALL TO CONTINUE)' : ''}. CAGR ${cagr.toFixed(0)}%. Max drawdown ${r.maxDD.toFixed(0)}%. Worst losing streak ${r.worstStreak}.`);
  console.log(`  Avg trade ${avgPct >= 0 ? '+' : ''}${avgPct.toFixed(1)}% of account; best +${best.toFixed(1)}%, worst ${worst.toFixed(1)}%. Avg premium paid ${L.length ? (L.reduce((a, x) => a + x.pctOfAcct, 0) / L.length).toFixed(0) : 0}% of account.`);
  const byYear = {}; for (const x of L) { const y = x.day.slice(0, 4); (byYear[y] ||= []).push(x); }
  console.log('  By year: ' + Object.entries(byYear).map(([y, xs]) => { const st = xs[0].bal - xs[0].pnl, en = xs.at(-1).bal; return `${y} ${en >= st ? '+' : ''}${((en / st - 1) * 100).toFixed(0)}% (${xs.length})`; }).join(', ') + '\n');
}
const outDir = path.join(HERE, 'data', 'backtests'); fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'pb5m_options_sim.json'), JSON.stringify({ start: START_BAL, riskPct: RISK_PCT, model: OPT, results }, null, 2));
console.log(`Saved every simulated trade to ${path.join(outDir, 'pb5m_options_sim.json')}`);
