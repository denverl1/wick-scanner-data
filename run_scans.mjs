#!/usr/bin/env node
// Runs Denver's Wick Scanner scans on the droplet (no laptop needed).
// The scan code in ./scans is the same code the scheduled task used to run in the browser.
// Usage: node run_scans.mjs daily|weekly [--no-push]
// Output: <DATA_DIR>/<collection>/<date>.json plus <DATA_DIR>/latest.json, then git commit + push.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(HERE, 'data');
const YAHOO = process.env.YAHOO_BASE || 'https://query1.finance.yahoo.com';
const mode = process.argv[2] || 'daily';
const noPush = process.argv.includes('--no-push');

const JOBS = {
  daily: [
    { file: 'wick.js', doc: '__scanDoc', collection: 'scans' },
    { file: 'etf.js', doc: '__etfDoc', collection: 'etf_scans' },
    { file: 'sid.js', doc: '__sidDoc', collection: 'sid_scans' },
    { file: 'momentum.js', doc: '__seanDoc', collection: 'sean_scans' },
    { file: 'ob.js', doc: '__obDoc', collection: 'ob_scans' },
  ],
  weekly: [{ file: 'weekly.js', doc: '__weekDoc', collection: 'weekly_scans' }],
};
if (!JOBS[mode]) { console.error('mode must be daily or weekly'); process.exit(2); }

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- data source ----------
// Yahoo blocks cloud servers, so on the droplet the scans read daily bars from Alpaca's market data API
// and get them back in the same shape Yahoo's chart API uses. Keys come from .env next to this file.
try {
  for (const line of fs.readFileSync(path.join(HERE, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}
const KEY = process.env.APCA_API_KEY_ID, SECRET = process.env.APCA_API_SECRET_KEY;
const SOURCE = process.env.DATA_SOURCE || (KEY && SECRET ? 'alpaca' : 'yahoo');

function universe() {
  const set = new Set();
  for (const f of fs.readdirSync(path.join(HERE, 'scans'))) {
    const code = fs.readFileSync(path.join(HERE, 'scans', f), 'utf8');
    for (const m of code.matchAll(/const [TE]=[`'](.*?)[`']\.split/gs)) m[1].split(/\s+/).filter(Boolean).forEach(t => set.add(t));
  }
  return [...set];
}

const bars = { split: new Map(), all: new Map() };
async function alpacaGet(url) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'APCA-API-KEY-ID': KEY, 'APCA-API-SECRET-KEY': SECRET }, signal: AbortSignal.timeout(30000) });
      if (res.status === 429 || res.status >= 500) { await sleep(3000 * (attempt + 1)); continue; }
      return { status: res.status, body: await res.json().catch(() => ({})) };
    } catch { await sleep(3000 * (attempt + 1)); }
  }
  return { status: 599, body: {} };
}
let feed = process.env.ALPACA_FEED || 'sip';
async function loadBatch(symbols, adjustment) {
  const start = new Date(Date.now() - 735 * 864e5).toISOString().slice(0, 10);
  const end = new Date(Date.now() - 16 * 60e3).toISOString();
  let token = '';
  do {
    const q = new URLSearchParams({ symbols: symbols.map(s => s.replace(/-/g, '.')).join(','), timeframe: '1Day', start, end, limit: '10000', adjustment, feed });
    if (token) q.set('page_token', token);
    const r = await alpacaGet((process.env.ALPACA_BASE || 'https://data.alpaca.markets') + '/v2/stocks/bars?' + q);
    if (r.status === 403 && feed === 'sip') { feed = 'iex'; console.error('SIP feed not allowed, using IEX'); return loadBatch(symbols, adjustment); }
    if (r.status === 400 && symbols.length > 1) { // a bad symbol fails the whole request: split and retry
      const h = Math.ceil(symbols.length / 2);
      await loadBatch(symbols.slice(0, h), adjustment); await loadBatch(symbols.slice(h), adjustment); return;
    }
    if (r.status >= 400) { if (r.status === 401) throw new Error('Alpaca rejected the API keys (401)'); return; }
    for (const [sym, list] of Object.entries(r.body.bars || {})) {
      const t = sym.replace(/\./g, '-');
      bars[adjustment].set(t, (bars[adjustment].get(t) || []).concat(list));
    }
    token = r.body.next_page_token || '';
  } while (token);
}
async function preload() {
  const syms = universe();
  for (const adjustment of ['split', 'all']) {
    for (let i = 0; i < syms.length; i += 100) await loadBatch(syms.slice(i, i + 100), adjustment);
  }
  console.log(`Alpaca (${feed}): loaded ${bars.split.size}/${syms.length} symbols`);
}
function yahooShape(list) {
  if (!list || !list.length) return { chart: { result: null, error: { code: 'Not Found' } } };
  const ts = [], o = [], h = [], l = [], c = [], v = [];
  for (const b of list) {
    const day = new Date(new Date(b.t).getTime() + 12 * 3600e3).toISOString().slice(0, 10); // bar's New York date
    ts.push(Date.parse(day + 'T14:30:00Z') / 1000); o.push(b.o); h.push(b.h); l.push(b.l); c.push(b.c); v.push(b.v);
  }
  const n = ts.length - 1;
  return { chart: { result: [{ meta: { gmtoffset: 0, regularMarketTime: ts[n], regularMarketPrice: c[n], regularMarketDayHigh: h[n], regularMarketDayLow: l[n], regularMarketVolume: v[n] }, timestamp: ts, indicators: { quote: [{ open: o, high: h, low: l, close: c, volume: v }] } }], error: null } };
}

const cache = new Map();
async function yfetch(url) {
  if (SOURCE === 'alpaca') {
    const t = decodeURIComponent(url.split('/chart/')[1].split('?')[0]);
    const body = JSON.stringify(yahooShape(bars[url.includes('events=') ? 'all' : 'split'].get(t)));
    return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body };
  }
  const full = url.startsWith('/') ? YAHOO + url : url;
  if (!cache.has(full)) {
    cache.set(full, (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await fetch(full, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
          if (res.status === 429 || res.status >= 500) { await sleep(2000 * (attempt + 1)); continue; }
          return { status: res.status, body: await res.text() };
        } catch { await sleep(1000); }
      }
      return { status: 599, body: '{}' };
    })());
  }
  const r = await cache.get(full);
  return { ok: r.status < 400, status: r.status, json: async () => JSON.parse(r.body), text: async () => r.body };
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

async function runJob(job) {
  const code = fs.readFileSync(path.join(HERE, 'scans', job.file), 'utf8');
  const window = {};
  const t0 = Date.now();
  await new AsyncFunction('window', 'fetch', code)(window, yfetch);
  while (!window[job.doc]) {
    if (Date.now() - t0 > 20 * 60 * 1000) throw new Error(`${job.file} timed out`);
    await sleep(1000);
  }
  const doc = window[job.doc];
  if (doc.error) throw new Error(`${job.file}: ${doc.error}`);
  return doc;
}

function nyDate() { return new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); }

if (SOURCE === 'alpaca') await preload();
const summary = { mode, source: SOURCE, ranAt: new Date().toISOString(), nyDate: nyDate(), results: {} };
for (const job of JOBS[mode]) {
  const t0 = Date.now();
  try {
    const doc = await runJob(job);
    const dir = path.join(DATA_DIR, job.collection);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${doc.date}.json`);
    fs.writeFileSync(file, JSON.stringify(doc));
    summary.results[job.collection] = { ok: true, date: doc.date, scanned: doc.scanned, file: path.relative(DATA_DIR, file), seconds: Math.round((Date.now() - t0) / 1000) };
  } catch (e) {
    summary.results[job.collection] = { ok: false, error: String(e.message || e) };
  }
  console.log(job.collection, JSON.stringify(summary.results[job.collection]));
}

// PB EMA 200 proximity scans (daily and weekly cloud) ride along with the daily run.
bars.split.clear(); bars.all.clear(); cache.clear(); // free memory before the PB scans load their own data
if (mode === 'daily') {
  for (const tf of ['daily', 'weekly']) {
    try {
      execFileSync(process.execPath, [path.join(HERE, 'pb_scan.mjs'), '3', tf], { cwd: HERE, stdio: 'ignore', timeout: 15 * 60 * 1000, env: { ...process.env, DATA_DIR } });
      const dir = path.join(DATA_DIR, 'pb_scans');
      const f = fs.readdirSync(dir).filter(x => x.endsWith(tf === 'weekly' ? '-weekly.json' : '.json') && (tf === 'weekly' || !x.endsWith('-weekly.json'))).sort().pop();
      const doc = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      summary.results[tf === 'weekly' ? 'pb_weekly' : 'pb_daily'] = { ok: true, date: doc.date, scanned: doc.scanned, rows: doc.rows.length, file: 'pb_scans/' + f };
    } catch (e) { summary.results[tf === 'weekly' ? 'pb_weekly' : 'pb_daily'] = { ok: false, error: String(e.message || e).slice(0, 200) }; }
    console.log('pb_' + tf, JSON.stringify(summary.results[tf === 'weekly' ? 'pb_weekly' : 'pb_daily']));
  }
}

// Buffett scan (daily PB wick + below the 200-week EMA + fundamentals) rides along with the daily run.
if (mode === 'daily' && fs.existsSync(path.join(DATA_DIR, 'fundamentals.json'))) {
  try {
    execFileSync(process.execPath, [path.join(HERE, 'buffett_scan.mjs')], { cwd: HERE, stdio: 'ignore', timeout: 15 * 60 * 1000, env: { ...process.env, DATA_DIR } });
    const f = fs.readdirSync(path.join(DATA_DIR, 'buffett')).filter(x => x.endsWith('.json')).sort().pop();
    const doc = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'buffett', f), 'utf8'));
    summary.results.buffett = { ok: true, date: doc.date, scanned: doc.scanned, rows: doc.rows.length, file: 'buffett/' + f };
  } catch (e) { summary.results.buffett = { ok: false, error: String(e.message || e).slice(0, 200) }; }
  console.log('buffett', JSON.stringify(summary.results.buffett));
}

fs.mkdirSync(DATA_DIR, { recursive: true });
const latestPath = path.join(DATA_DIR, 'latest.json');
let latest = {};
try { latest = JSON.parse(fs.readFileSync(latestPath, 'utf8')); } catch {}
latest[mode] = summary;
fs.writeFileSync(latestPath, JSON.stringify(latest, null, 2));

// manifest.json: newest files per collection, which the Wick Scanner page loads.
const manifest = { updatedAt: new Date().toISOString() };
for (const c of ['scans', 'etf_scans', 'sid_scans', 'sean_scans', 'ob_scans', 'weekly_scans', 'buffett']) {
  try { manifest[c] = fs.readdirSync(path.join(DATA_DIR, c)).filter(x => x.endsWith('.json')).sort().reverse().slice(0, 10).map(x => `${c}/${x}`); } catch { manifest[c] = []; }
}
try {
  const all = fs.readdirSync(path.join(DATA_DIR, 'pb_scans')).filter(x => x.endsWith('.json')).sort().reverse();
  manifest.pb_scans = [...all.filter(x => !x.endsWith('-weekly.json')).slice(0, 10), ...all.filter(x => x.endsWith('-weekly.json')).slice(0, 10)].map(x => `pb_scans/${x}`);
} catch { manifest.pb_scans = []; }
if (fs.existsSync(path.join(DATA_DIR, 'fundamentals.json'))) manifest.fundamentals = ['fundamentals.json']; // refreshed weekly by fundamentals.mjs
fs.writeFileSync(path.join(DATA_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));

if (!noPush) {
  const git = (...a) => execFileSync('git', ['-C', HERE, ...a], { stdio: 'inherit' });
  try {
    git('add', '-A');
    try { git('commit', '--quiet', '-m', `${mode} scan ${summary.nyDate}`); } catch { /* nothing new */ }
    git('pull', '--rebase', '--quiet');
    git('push', '--quiet');
  } catch (e) { console.error('git push failed:', e.message); process.exitCode = 1; }
}
