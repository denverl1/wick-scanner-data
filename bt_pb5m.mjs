#!/usr/bin/env node
// Backtest: first retest of the 200 PB EMA cloud with a rejection wick, 5-minute bars, SPY and QQQ.
// Cloud = EMA200 of highs (top) and EMA200 of closes (bottom), regular-hours bars only (like a TradingView RTH chart).
// Usage: node bt_pb5m.mjs [startDate=2020-01-01]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const START = process.argv[2] || '2020-01-01';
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

// ---------- rules (all in one place) ----------
const RULES = {
  minWickPct: 40,        // rejection wick >= 40% of the candle's range
  closeZonePct: 60,      // long: close in the top 60% of the range (short: bottom 60%)
  minBarsAfterBreak: 3,  // retest must come at least 3 bars after the break, so it's a pullback, not the same push
  skipFirstMinutes: 15,  // ignore signals in the first 15 minutes of the session
  lastEntryMinute: 15 * 60 + 30, // no new entries after 3:30pm ET
  slipPerShare: 0.01,    // 1 cent slippage on entry and on exit
  targets: [1, 1.5, 2, 3],
};

// ---------- data ----------
const nyFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
function nyParts(iso) {
  const p = Object.fromEntries(nyFmt.formatToParts(new Date(iso)).map(x => [x.type, x.value]));
  const hour = p.hour === '24' ? 0 : +p.hour;
  return { day: `${p.year}-${p.month}-${p.day}`, min: hour * 60 + +p.minute };
}
async function getBars(sym) {
  const out = [];
  let token = '';
  const end = new Date(Date.now() - 16 * 60e3).toISOString();
  do {
    const q = new URLSearchParams({ symbols: sym, timeframe: '5Min', start: START, end, limit: '10000', adjustment: 'split', feed: 'sip' });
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
      if (min >= 570 && min < 960) out.push({ day, min, o: b.o, h: b.h, l: b.l, c: b.c }); // 9:30-16:00 bars
    }
    token = body.next_page_token || '';
    process.stderr.write(`\r${sym}: ${out.length} bars`);
  } while (token);
  process.stderr.write('\n');
  return out;
}

// ---------- backtest ----------
function run(sym, bars, target, entryMode) {
  const kE = 2 / 201;
  let top = bars[0].h, bot = bars[0].c;
  let side = 'none', breakIdx = -1, armed = false;
  const trades = [];
  let pos = null;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    // manage an open trade on this bar (stop checked first when both are touched: conservative)
    if (pos && pos.skip !== i) {
      const hitStop = pos.dir > 0 ? b.l <= pos.stop : b.h >= pos.stop;
      const hitTgt = pos.dir > 0 ? b.h >= pos.tgt : b.l <= pos.tgt;
      let exit = null, why = '';
      if (hitStop) { exit = pos.stop; why = 'stop'; }
      else if (hitTgt) { exit = pos.tgt; why = 'target'; }
      else if (b.min === 955 || (i + 1 < bars.length && bars[i + 1].day !== b.day)) { exit = b.c; why = 'close'; }
      if (exit !== null) {
        const filled = exit - pos.dir * RULES.slipPerShare;
        const r = pos.dir * (filled - pos.entry) / pos.risk;
        trades.push({ sym, day: pos.day, min: pos.min, dir: pos.dir > 0 ? 'long' : 'short', entry: pos.entry, stop: pos.stop, tgt: pos.tgt, exit: filled, why, r });
        pos = null;
      }
    }
    // update cloud with this bar's values AFTER evaluating signals on the previous state
    top = b.h * kE + top * (1 - kE);
    bot = b.c * kE + bot * (1 - kE);
    if (i < 400) { if (b.c > top) side = 'above'; else if (b.c < bot) side = 'below'; continue; } // EMA warm-up
    // state machine on the close
    const nowSide = b.c > top ? 'above' : b.c < bot ? 'below' : 'inside';
    if (nowSide !== 'inside' && nowSide !== side) { side = nowSide; breakIdx = i; armed = true; continue; }
    if (!armed || pos) continue;
    if (i - breakIdx < RULES.minBarsAfterBreak) {
      // touching the cloud too soon after the break uses up the setup
      if ((side === 'above' && b.l <= top) || (side === 'below' && b.h >= bot)) armed = false;
      continue;
    }
    const rng = b.h - b.l;
    if (rng <= 0) continue;
    let dir = 0;
    if (side === 'above' && b.l <= top) {
      armed = false; // first touch: this is the only chance
      const wick = (Math.min(b.o, b.c) - b.l) / rng * 100, closePos = (b.c - b.l) / rng * 100;
      if (b.c > top && wick >= RULES.minWickPct && closePos >= RULES.closeZonePct) dir = 1;
    } else if (side === 'below' && b.h >= bot) {
      armed = false;
      const wick = (b.h - Math.max(b.o, b.c)) / rng * 100, closePos = (b.h - b.c) / rng * 100;
      if (b.c < bot && wick >= RULES.minWickPct && closePos >= RULES.closeZonePct) dir = -1;
    }
    if (!dir) continue;
    if (b.min < 570 + RULES.skipFirstMinutes || b.min >= RULES.lastEntryMinute) continue;
    const n = bars[i + 1];
    if (!n || n.day !== b.day) continue;
    const stop = dir > 0 ? b.l - 0.01 : b.h + 0.01;
    let entry;
    if (entryMode === 'next-open') entry = n.o;
    else { // break of the wick candle's high (long) / low (short) on the next bar, else no trade
      const trig = dir > 0 ? b.h + 0.01 : b.l - 0.01;
      const hit = dir > 0 ? n.h >= trig : n.l <= trig;
      if (!hit) continue;
      entry = dir > 0 ? Math.max(trig, n.o) : Math.min(trig, n.o);
    }
    entry += dir * RULES.slipPerShare;
    const risk = dir * (entry - stop);
    if (risk <= 0.02) continue;
    pos = { dir, entry, stop, risk, tgt: entry + dir * risk * target, day: b.day, min: n.min, enterIdx: i + 1 };
    // the entry bar itself can hit stop/target: evaluate it now (stop first)
    const hitStop = dir > 0 ? n.l <= stop : n.h >= stop;
    const hitTgt = dir > 0 ? n.h >= pos.tgt : n.l <= pos.tgt;
    if (hitStop || hitTgt) {
      const exit = (hitStop ? stop : pos.tgt) - dir * RULES.slipPerShare;
      trades.push({ sym, day: b.day, min: n.min, dir: dir > 0 ? 'long' : 'short', entry, stop, tgt: pos.tgt, exit, why: hitStop ? 'stop' : 'target', r: dir * (exit - entry) / risk });
      pos = null;
    } else pos.skip = i + 1; // the entry bar was already checked above
  }
  return trades;
}

function stats(tr) {
  if (!tr.length) return { n: 0 };
  const wins = tr.filter(t => t.r > 0), sum = tr.reduce((a, t) => a + t.r, 0);
  const gw = wins.reduce((a, t) => a + t.r, 0), gl = -tr.filter(t => t.r <= 0).reduce((a, t) => a + t.r, 0);
  let eq = 0, peak = 0, dd = 0;
  for (const t of tr) { eq += t.r; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
  return { n: tr.length, win: +(wins.length / tr.length * 100).toFixed(1), avgR: +(sum / tr.length).toFixed(3), totalR: +sum.toFixed(1), pf: gl ? +(gw / gl).toFixed(2) : null, maxDDR: +dd.toFixed(1) };
}
const fmtS = s => s.n ? `${String(s.n).padStart(5)} trades  win ${String(s.win).padStart(5)}%  avg ${s.avgR >= 0 ? '+' : ''}${s.avgR.toFixed(3)}R  total ${s.totalR >= 0 ? '+' : ''}${s.totalR}R  PF ${s.pf}  maxDD ${s.maxDDR}R` : '    0 trades';

const data = {};
for (const s of ['SPY', 'QQQ']) data[s] = await getBars(s);
console.log(`\nPB EMA 200 first-retest rejection backtest, 5-minute bars, regular hours, ${START} to ${data.SPY.at(-1)?.day}`);
console.log(`Rules: ${JSON.stringify(RULES)}`);
console.log('Stop = 1 cent past the wick tip. Stop is assumed hit first if a bar touches both. Open trades close at 3:55pm. No overnight holds.\n');

const all = [];
for (const entryMode of ['next-open', 'break-of-wick']) {
  for (const tgt of RULES.targets) {
    const trades = [...run('SPY', data.SPY, tgt, entryMode), ...run('QQQ', data.QQQ, tgt, entryMode)].sort((a, b) => (a.day + a.min).localeCompare(b.day + b.min));
    all.push({ entryMode, tgt, trades });
    console.log(`${entryMode.padEnd(13)} target ${String(tgt).padEnd(3)}R | ${fmtS(stats(trades))}`);
  }
}
// detail for the 2R / next-open version
const main = all.find(x => x.entryMode === 'next-open' && x.tgt === 2).trades;
console.log('\nDetail for next-open entry, 2R target:');
for (const s of ['SPY', 'QQQ']) console.log(`  ${s.padEnd(5)} ${fmtS(stats(main.filter(t => t.sym === s)))}`);
for (const d of ['long', 'short']) console.log(`  ${d.padEnd(5)} ${fmtS(stats(main.filter(t => t.dir === d)))}`);
const years = [...new Set(main.map(t => t.day.slice(0, 4)))];
for (const y of years) console.log(`  ${y}  ${fmtS(stats(main.filter(t => t.day.startsWith(y))))}`);
const half = Math.floor(main.length / 2);
console.log(`  1st half ${fmtS(stats(main.slice(0, half)))}\n  2nd half ${fmtS(stats(main.slice(half)))}`);
for (const [lab, a, b] of [['9:45-11:00', 585, 660], ['11:00-14:00', 660, 840], ['14:00-15:30', 840, 930]])
  console.log(`  ${lab.padEnd(11)} ${fmtS(stats(main.filter(t => t.min >= a && t.min < b)))}`);
const why = {}; for (const t of main) why[t.why] = (why[t.why] || 0) + 1;
console.log(`  exits: ${JSON.stringify(why)}`);

const outDir = path.join(HERE, 'data', 'backtests');
fs.mkdirSync(outDir, { recursive: true });
const csv = 'mode,target,sym,day,minute,dir,entry,stop,target_px,exit,why,r\n' + all.flatMap(x => x.trades.map(t => [x.entryMode, x.tgt, t.sym, t.day, t.min, t.dir, t.entry.toFixed(2), t.stop.toFixed(2), t.tgt.toFixed(2), t.exit.toFixed(2), t.why, t.r.toFixed(3)].join(','))).join('\n');
fs.writeFileSync(path.join(outDir, 'pb5m_first_retest_trades.csv'), csv);
fs.writeFileSync(path.join(outDir, 'pb5m_first_retest_summary.json'), JSON.stringify({ start: START, rules: RULES, results: all.map(x => ({ entryMode: x.entryMode, target: x.tgt, ...stats(x.trades) })) }, null, 2));
console.log(`\nSaved every trade to ${path.join(outDir, 'pb5m_first_retest_trades.csv')}`);
