#!/usr/bin/env node
// Filter test for the 5-minute PB EMA 200 first-retest rejection strategy on SPY and QQQ.
// Filters are judged on 2020-2023 (in-sample) and then checked on 2024-today (out-of-sample).
// Usage: node bt_pb5m_filters.mjs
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

const data = {}, sigs = [];
const daily = await getBars('SPY', '1Day', '2018-06-01');
const regime = regimeMap(daily);
for (const s of ['SPY', 'QQQ']) { data[s] = await getBars(s, '5Min', START); sigs.push(...signals(s, data[s], regime)); }

const F = {
  regimeLong: s => s.dir > 0 && s.regime === 'up',
  regimeBoth: s => (s.dir > 0 && s.regime === 'up') || (s.dir < 0 && s.regime === 'down'),
  longOnly: s => s.dir > 0,
  ext: s => s.ext >= FILT.minExtPct,
  slope: s => s.dir > 0 ? s.slope > 0 : s.slope < 0,
  mid: s => s.min >= FILT.midStart && s.min < FILT.midEnd,
};
const VARIANTS = [
  ['Baseline (no filters)', []],
  ['1 Longs only, SPY above daily 200', ['regimeLong']],
  ['  Trend side only (long up / short down)', ['regimeBoth']],
  ['2 Real retest (moved 0.3%+ away first)', ['ext']],
  ['3 Cloud sloping the trade\'s way', ['slope']],
  ['4 Midday only (11:00-14:00)', ['mid']],
  ['1+2', ['regimeLong', 'ext']],
  ['1+3', ['regimeLong', 'slope']],
  ['1+4', ['regimeLong', 'mid']],
  ['1+2+3', ['regimeLong', 'ext', 'slope']],
  ['All four (1+2+3+4)', ['regimeLong', 'ext', 'slope', 'mid']],
];

console.log(`\nPB EMA 200 first-retest filters, 5-minute SPY + QQQ, next-open entry. In-sample ${START}..2023, out-of-sample ${SPLIT}..${data.SPY.at(-1).day}`);
console.log(`Filter settings: ${JSON.stringify(FILT)}  Base rules: ${JSON.stringify(RULES)}`);
const rows = [];
for (const target of [1, 1.5, 2]) {
  console.log(`\n=== Target ${target}R ===   columns: trades  win%  avg R  total R  profit factor`);
  console.log(`${'Variant'.padEnd(42)} | ${'2020-2023 (choose)'.padEnd(36)} | 2024-now (check)`);
  for (const [name, keys] of VARIANTS) {
    const chosen = sigs.filter(s => keys.every(k => F[k](s))).sort((a, b) => (a.day + String(a.min).padStart(4)).localeCompare(b.day + String(b.min).padStart(4)));
    const busy = { SPY: -1, QQQ: -1 }, ins = [], oos = [];
    for (const s of chosen) {
      if (s.i <= busy[s.sym]) continue; // one position per symbol at a time
      const t = trade(data[s.sym], s, target); if (!t) continue;
      busy[s.sym] = t.end; (s.day < SPLIT ? ins : oos).push(t.r);
    }
    const a = stats(ins), b = stats(oos);
    rows.push({ target, name: name.trim(), in_sample: a, out_of_sample: b });
    console.log(`${name.padEnd(42)} | ${cell(a).padEnd(36)} | ${cell(b)}`);
  }
}
const outDir = path.join(HERE, 'data', 'backtests'); fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'pb5m_filters_summary.json'), JSON.stringify({ rules: RULES, filters: FILT, split: SPLIT, rows }, null, 2));
console.log(`\nSaved ${path.join(outDir, 'pb5m_filters_summary.json')}`);
