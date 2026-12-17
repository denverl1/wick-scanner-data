#!/usr/bin/env node
// Pulls chart data for example trades from the swing study (positive FCF + quiet pullback + 3R target):
// a few winners, a few losers and a few that timed out, so the setup and its outcomes can be seen on charts.
// Usage: node swing_examples.mjs [--push]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { ema } from './buffett_scan.mjs';
import { bars, dayOf } from './backtest_buffett.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(process.env.DATA_DIR || path.join(HERE, 'data'), 'backtests');
const r2 = x => +x.toFixed(2);
const sv = JSON.parse(fs.readFileSync(path.join(DIR, 'swing_variants.json'), 'utf8'));
const rows = sv.rows.map(r => Object.fromEntries(sv.row_fields.map((f, i) => [f, r[i]])));
const pool = rows.filter(x => x.fcf === true && x.vol_ratio < 1 && x.R_3R != null && x.signal >= '2023-01-01');
function pick(list, n) { const out = [], seen = new Set(); for (const x of list) { if (seen.has(x.t)) continue; seen.add(x.t); out.push(x); if (out.length === n) break; } return out; }
const wins = pick(pool.filter(x => x.R_3R >= 2.8).sort((a, b) => b.signal.localeCompare(a.signal)), 4);
const losses = pick(pool.filter(x => x.R_3R <= -0.9).sort((a, b) => b.signal.localeCompare(a.signal)), 3);
const timeouts = pick(pool.filter(x => x.R_3R > -0.9 && x.R_3R < 2.8).sort((a, b) => b.signal.localeCompare(a.signal)), 2);
const chosen = [...wins.map(x => ({ ...x, kind: 'win' })), ...losses.map(x => ({ ...x, kind: 'loss' })), ...timeouts.map(x => ({ ...x, kind: 'other' }))];
const b = await bars([...new Set(chosen.map(x => x.t))]);
const out = [];
for (const x of chosen) {
  const d = b.get(x.t); if (!d) continue;
  const D = d.map(dayOf), H = d.map(v => v.h), L = d.map(v => v.l), C = d.map(v => v.c), O = d.map(v => v.o), V = d.map(v => v.v);
  const TOP = ema(H, 200), BOT = ema(C, 200), i = D.indexOf(x.signal); if (i < 0) continue;
  const entry = H[i], stop = Math.min(L[i], BOT[i]);
  let j = -1; for (let k = i + 1; k <= Math.min(D.length - 1, i + 5); k++) if (H[k] >= entry) { j = k; break; }
  if (j < 0) continue;
  const fill = Math.max(O[j], entry), R = fill - stop, target = fill + 3 * R;
  let xk = null, exit = null, how = 'time';
  for (let k = j; k <= Math.min(D.length - 1, j + 60); k++) {
    if (k > j && O[k] <= stop) { xk = k; exit = O[k]; how = 'stop'; break; }
    if (L[k] <= stop) { xk = k; exit = stop; how = 'stop'; break; }
    if (k > j && O[k] >= target) { xk = k; exit = O[k]; how = 'target'; break; }
    if (H[k] >= target) { xk = k; exit = target; how = 'target'; break; }
  }
  if (xk == null) { xk = Math.min(D.length - 1, j + 60); exit = C[xk]; }
  const a = Math.max(0, i - 100), z = Math.min(D.length - 1, Math.max(xk + 10, i + 30));
  out.push({ t: x.t, kind: x.kind, signal: x.signal, entry_date: D[j], fill: r2(fill), stop: r2(stop), target: r2(target), exit_date: D[xk], exit: r2(exit), how,
    R: r2((exit - fill) / R), vol_ratio: x.vol_ratio, run: x.run,
    bars: { D: D.slice(a, z + 1), O: O.slice(a, z + 1).map(r2), H: H.slice(a, z + 1).map(r2), L: L.slice(a, z + 1).map(r2), C: C.slice(a, z + 1).map(r2), V: V.slice(a, z + 1), T: TOP.slice(a, z + 1).map(r2), B: BOT.slice(a, z + 1).map(r2) } });
}
fs.writeFileSync(path.join(DIR, 'swing_examples.json'), JSON.stringify({ generatedAt: new Date().toISOString(), rules: 'positive FCF + quiet pullback (retest volume under 20-day average) + 3R target', examples: out }));
console.log('swing examples', JSON.stringify({ ok: true, n: out.length, tickers: out.map(x => `${x.t}:${x.kind}:${x.R}R`) }));
if (process.argv.includes('--push')) {
  const git = (...a) => execFileSync('git', ['-C', HERE, ...a], { stdio: 'inherit' });
  try { git('add', '-A', 'data/backtests'); try { git('commit', '--quiet', '-m', 'swing examples'); } catch {} git('pull', '--rebase', '--autostash', '--quiet'); git('push', '--quiet'); }
  catch (e) { console.error('git push failed:', e.message); process.exitCode = 1; }
}
