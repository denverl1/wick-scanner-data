#!/usr/bin/env node
// Fundamentals for the Wick Scanner: free cash flow (TTM) and revenue growth (YoY), from SEC EDGAR filings.
// Free, official data; no API key. SEC asks for a contact in the User-Agent: set SEC_UA in .env.
// Usage:  node fundamentals.mjs                -> writes <DATA_DIR>/fundamentals.json for the whole universe
//         node fundamentals.mjs --push            -> same, then git commit + push (used by the weekly timer)
//         node fundamentals.mjs AAPL JPM O     -> test: prints those tickers, writes nothing
// Definitions:
//   fcf_ttm   = operating cash flow (TTM) - capital expenditures (TTM)
//   rev_yoy   = latest reported period-to-date revenue vs the same period a year earlier (FY vs FY, or 9M vs 9M, ...)
//   fcf_ok    = fcf_ttm > 0      rev_ok = rev_yoy > 0      pass = fcf_ok && rev_ok
// ETFs and foreign filers (20-F / IFRS) have no US-GAAP data and come back as missing (shown as "n/a", never filtered out).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(HERE, 'data');
try {
  for (const line of fs.readFileSync(path.join(HERE, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}
const UA = process.env.SEC_UA || 'WickScanner contact@example.com';
const sleep = ms => new Promise(r => setTimeout(r, ms));

const REV = ['RevenueFromContractWithCustomerExcludingAssessedTax', 'Revenues', 'RevenueFromContractWithCustomerIncludingAssessedTax',
  'SalesRevenueNet', 'SalesRevenueGoodsNet', 'RevenuesNetOfInterestExpense', 'InterestAndDividendIncomeOperating'];
const OCF = ['NetCashProvidedByUsedInOperatingActivities', 'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations'];
const CAPEX = ['PaymentsToAcquirePropertyPlantAndEquipment', 'PaymentsToAcquireProductiveAssets', 'PaymentsForCapitalImprovements'];

const DAY = 864e5;
const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
const near = (a, b, tol) => Math.abs(days(a, b)) <= tol;

// Duration facts for one tag, deduped by (start,end), latest filing wins. Only 10-K/10-Q family.
function series(facts, tag) {
  const arr = facts?.['us-gaap']?.[tag]?.units?.USD;
  if (!arr) return [];
  const by = new Map();
  for (const f of arr) {
    if (!f.start || !f.end || !/^10-[KQ]/.test(f.form || '')) continue;
    const d = days(f.start, f.end);
    if (d < 80 || d > 380) continue;
    const k = f.start + '|' + f.end, o = by.get(k);
    if (!o || (f.filed || '') > (o.filed || '')) by.set(k, { start: f.start, end: f.end, val: f.val, dur: d, filed: f.filed });
  }
  return [...by.values()];
}
// Pick the tag with the most recent period (ties: earlier in the list wins).
function pick(facts, tags) {
  let best = null;
  for (const t of tags) {
    const s = series(facts, t);
    if (!s.length) continue;
    const end = s.reduce((m, x) => (x.end > m ? x.end : m), '');
    if (!best || end > best.end) best = { tag: t, s, end };
  }
  return best;
}
// Latest period-to-date (YTD) value, and the same period one year earlier.
function ytdPair(s, end) {
  const cur = s.filter(x => x.end === end).sort((a, b) => b.dur - a.dur)[0]; // longest = year-to-date
  if (!cur) return null;
  const prev = s.find(x => near(x.end, new Date(Date.parse(end) - 365 * DAY).toISOString().slice(0, 10), 20) && Math.abs(x.dur - cur.dur) <= 20);
  return { cur, prev };
}
// Trailing-twelve-month value ending at `end`: FY if the latest period is a full year, else FY_prev + YTD - YTD_prev.
function ttm(s, end) {
  const p = ytdPair(s, end);
  if (!p) return null;
  if (p.cur.dur >= 350) return p.cur.val;
  if (!p.prev) return null;
  const fyPrev = s.find(x => x.dur >= 350 && near(x.end, new Date(Date.parse(p.cur.start) - DAY).toISOString().slice(0, 10), 20));
  if (!fyPrev) return null;
  return fyPrev.val + p.cur.val - p.prev.val;
}

const STALE_DAYS = 550; // ignore data whose latest period ended more than ~18 months ago
const fresh = end => Date.now() - Date.parse(end) < STALE_DAYS * DAY;
// Revenue: several tags can be current at once (REITs report rental revenue plus small items like interest income),
// so among tags reported within 100 days of the newest, take the one with the largest latest value.
function pickRevenue(facts) {
  const c = [];
  for (const t of REV) {
    const s = series(facts, t); if (!s.length) continue;
    const end = s.reduce((m, x) => (x.end > m ? x.end : m), '');
    const top = s.filter(x => x.end === end).sort((a, b) => b.dur - a.dur)[0];
    c.push({ tag: t, s, end, val: Math.abs(top.val) / top.dur });
  }
  if (!c.length) return null;
  const newest = c.reduce((m, x) => (x.end > m ? x.end : m), '');
  return c.filter(x => days(x.end, newest) <= 100).sort((a, b) => b.val - a.val)[0];
}
export function compute(facts) {
  const out = { rev_yoy: null, rev_period: null, fcf_ttm: null, ocf_ttm: null, capex_ttm: null, as_of: null, note: [] };
  const r = pickRevenue(facts);
  if (r && fresh(r.end)) {
    const p = ytdPair(r.s, r.end);
    if (p && p.prev && p.prev.val > 0) {
      out.rev_yoy = +((p.cur.val / p.prev.val - 1) * 100).toFixed(1);
      out.rev_period = (p.cur.dur >= 350 ? 'FY' : Math.round(p.cur.dur / 30.4) + 'M') + ' to ' + p.cur.end;
      out.revenue = p.cur.val;
    }
  }
  const o = pick(facts, OCF);
  if (o && fresh(o.end)) {
    out.ocf_ttm = ttm(o.s, o.end);
    out.as_of = o.end;
    const c = pick(facts, CAPEX);
    const cv = c && c.s.some(x => x.end === o.end) ? ttm(c.s, o.end) : null;
    if (cv == null) out.note.push('no capex tag; FCF = operating cash flow');
    out.capex_ttm = cv ?? 0;
    if (out.ocf_ttm != null) out.fcf_ttm = out.ocf_ttm - Math.abs(out.capex_ttm);
  }
  // No capex line (banks, insurers): operating cash flow there mixes in lending/trading flows, so FCF isn't meaningful.
  // shares outstanding (cover page) for FCF yield = FCF / (shares x price), computed by the scans with the live price
  const sh = facts?.dei?.EntityCommonStockSharesOutstanding?.units?.shares;
  if (sh && sh.length) { const l = sh.reduce((m, x) => (x.end > m.end ? x : m)); if (fresh(l.end)) out.shares = l.val; }
  out.fcf_ok = out.fcf_ttm == null || out.note.length ? null : out.fcf_ttm > 0;
  out.rev_ok = out.rev_yoy == null ? null : out.rev_yoy > 0;
  out.pass = out.fcf_ok === true && out.rev_ok === true;
  if (!out.note.length) delete out.note;
  return out;
}

async function get(url) {
  for (let a = 0; a < 4; a++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
      if (res.status === 404) return null;
      if (res.status === 429 || res.status >= 500) { await sleep(2000 * (a + 1)); continue; }
      if (res.status === 403) throw new Error('SEC refused the request (403): set SEC_UA in .env to "WickScanner your@email"');
      return await res.json();
    } catch (e) { if (String(e.message).includes('403')) throw e; await sleep(1500 * (a + 1)); }
  }
  return null;
}

function universe() {
  const set = new Set();
  for (const f of fs.readdirSync(path.join(HERE, 'scans'))) {
    const code = fs.readFileSync(path.join(HERE, 'scans', f), 'utf8');
    for (const m of code.matchAll(/const [TE]=[`'](.*?)[`']\.split/gs)) m[1].split(/\s+/).filter(Boolean).forEach(t => set.add(t));
  }
  return [...set];
}

async function main() {
  const test = process.argv.slice(2).filter(a => !a.startsWith('-'));
  const map = await get('https://www.sec.gov/files/company_tickers.json');
  if (!map) throw new Error('could not load the SEC ticker list');
  const cik = new Map(Object.values(map).map(x => [x.ticker.toUpperCase().replace(/\./g, '-'), String(x.cik_str).padStart(10, '0')]));
  const syms = test.length ? test.map(t => t.toUpperCase()) : universe();
  const rows = {}, missing = [];
  for (const t of syms) {
    const c = cik.get(t);
    if (!c) { missing.push(t); continue; }
    const facts = await get(`https://data.sec.gov/api/xbrl/companyfacts/CIK${c}.json`);
    await sleep(150); // SEC allows 10 requests/second; stay well under
    if (!facts) { missing.push(t); continue; }
    const r = compute(facts.facts);
    if (r.fcf_ttm == null && r.rev_yoy == null) { missing.push(t); continue; }
    // Banks, lenders, brokers and insurance carriers (SIC 6000-6399): operating cash flow includes lending and
    // trading flows, so free cash flow isn't meaningful. Insurance brokers (64xx) and real estate (65xx, REITs) stay in.
    const sub = await get(`https://data.sec.gov/submissions/CIK${c}.json`);
    await sleep(150);
    const sic = sub && sub.sic ? Number(sub.sic) : null;
    if (sic) r.sic = sic;
    if (sic >= 6000 && sic < 6400) { r.fcf_ok = null; r.pass = false; (r.note = r.note || []).push(`financial company (SIC ${sic}): FCF not meaningful`); }
    rows[t] = r;
    if (test.length) console.log(t, JSON.stringify(r));
  }
  if (test.length) { console.log('missing:', missing.join(' ') || 'none'); return; }
  const doc = { generatedAt: new Date().toISOString(), source: 'SEC EDGAR companyfacts', count: Object.keys(rows).length,
    pass: Object.values(rows).filter(r => r.pass).length, missing, rows };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'fundamentals.json'), JSON.stringify(doc));
  console.log('fundamentals', JSON.stringify({ ok: true, count: doc.count, pass: doc.pass, missing: missing.length }));
  // List it in the page's manifest so the sync task publishes it.
  const mp = path.join(DATA_DIR, 'manifest.json');
  try { const m = JSON.parse(fs.readFileSync(mp, 'utf8')); m.fundamentals = ['fundamentals.json']; fs.writeFileSync(mp, JSON.stringify(m, null, 2)); } catch {}
  if (process.argv.includes('--push')) {
    const git = (...a) => execFileSync('git', ['-C', HERE, ...a], { stdio: 'inherit' });
    try {
      git('add', '-A', 'data');
      try { git('commit', '--quiet', '-m', 'fundamentals ' + doc.generatedAt.slice(0, 10)); } catch {}
      git('pull', '--rebase', '--autostash', '--quiet'); git('push', '--quiet');
    } catch (e) { console.error('git push failed:', e.message); process.exitCode = 1; }
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch(e => { console.error('fundamentals failed:', e.message); process.exit(1); });
}
