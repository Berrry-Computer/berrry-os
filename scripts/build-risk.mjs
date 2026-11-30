#!/usr/bin/env node
// Build the SF risk layer for app.map (safer routing, docs/safe-routing.md).
//
//   node scripts/build-risk.mjs [--days 90] [--out vibe/data/summary/sf__risk/risk.json]
//
// Only incidents count, never who lives somewhere:
//   walk  violent crime (homicide, rape / sexual assault, robbery, assault,
//         weapons) + open-air drug use (311 needle reports, drug incidents;
//         incidents weigh less, arrests follow patrols)
//   drive carjacking, street robbery, shootings at vehicles, car break-ins
// Each event: severity weight x recency decay (half-life 30 days), split into
// day (06-20 local) and night. A cell whose last 14 days run well above its
// own 90-day rate is boosted (s:1). Weighted totals become 0-9 by percentile
// over nonzero cells, so >= 8 is the real hot spots.
//
// Sources (DataSF, keyless Socrata): police incidents wg3w-h783, 311 cases
// vw6y-z8j6. Raw captures go to vibe/data/sources/<date>/sf/data.sf.gov/ and
// are never overwritten; meta.json sits beside risk.json.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DATA = path.join(ROOT, 'vibe/data');
const BASE = 'https://data.sf.gov/resource';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

const args = process.argv.slice(2);
function arg(name, dflt) { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : dflt; }
const DAYS = +arg('days', 90);
const OUT = path.resolve(ROOT, arg('out', 'vibe/data/summary/sf__risk/risk.json'));
const SPIKE_DAYS = 14;
const HALF_LIFE = 30;
const D_LAT = 0.0014, D_LON = 0.0018;
// SF proper (city limits incl. a margin, excludes the islands' bad geocodes)
const BOX = { minLat: 37.70, maxLat: 37.835, minLon: -122.52, maxLon: -122.35 };

// Local wall time "now" in America/Los_Angeles, as a floating timestamp the
// same way Socrata's floating datetimes parse with a 'Z' suffix.
function localNowMs() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);
}
const NOW = localNowMs();
const today = new Date(NOW).toISOString().slice(0, 10);
const since = new Date(NOW - DAYS * 864e5).toISOString().slice(0, 19);

function get(dataset, params) {
  const q = new URLSearchParams(params).toString();
  const url = `${BASE}/${dataset}.json?${q}`;
  const out = execFileSync('curl', ['-sSL', '--max-time', '120', '-A', UA, url], { maxBuffer: 1 << 28 });
  const json = JSON.parse(out.toString());
  if (!Array.isArray(json)) throw new Error(`${dataset}: ${JSON.stringify(json).slice(0, 300)}`);
  return { url, rows: json };
}

function fetchAll(dataset, params) {
  let rows = [], urls = [], offset = 0, page = 50000;
  for (;;) {
    const r = get(dataset, { ...params, $limit: page, $offset: offset, $order: ':id' });
    urls.push(r.url); rows = rows.concat(r.rows);
    if (r.rows.length < page) break;
    offset += page;
  }
  return { urls, rows };
}

function capture(dataset, data) {
  const dir = path.join(DATA, 'sources', today, 'sf', 'data.sf.gov');
  fs.mkdirSync(dir, { recursive: true });
  let f = path.join(dir, dataset + '.json');
  for (let n = 2; fs.existsSync(f); n++) f = path.join(dir, `${dataset}-${n}.json`);
  fs.writeFileSync(f, JSON.stringify(data));
  return path.relative(DATA, f);
}

// ---- classify -----------------------------------------------------------
// [mode, label, weight]; one event may count for both modes.
const LABELS = {
  homicide: ['homicide', 'homicides'], sexual: ['sexual assault', 'sexual assaults'],
  robbery: ['robbery', 'robberies'], assault: ['assault', 'assaults'],
  weapons: ['weapons call', 'weapons calls'], needles: ['needle report', 'needle reports'],
  drugs: ['drug incident', 'drug incidents'], carjack: ['carjacking', 'carjackings'],
  streetrob: ['street robbery', 'street robberies'], shooting: ['shooting at a car', 'shootings at cars'],
  breakin: ['car break-in', 'car break-ins']
};

function classifyIncident(r) {
  const cat = r.incident_category || '', sub = r.incident_subcategory || '', desc = r.incident_description || '';
  const out = [];
  if (/^Homicide/.test(cat)) { if (!/Vehicular/.test(desc)) out.push(['w', 'homicide', 10]); return out; }
  if (cat === 'Rape' || /Rape|Sexual Assault|Battery, Sexual|Sex Offenses/.test(desc)) {
    out.push(['w', 'sexual', 8]); return out;
  }
  if (cat === 'Robbery') {
    if (/Carjacking/i.test(desc) || /Carjacking/.test(sub)) { out.push(['d', 'carjack', 8]); return out; }
    if (/Chain Store|Comm|Residence|Shoplifting/i.test(desc) || /Commercial|Residential/.test(sub)) return out;
    const att = /Att\./.test(desc) ? 0.6 : 1;
    out.push(['w', 'robbery', 6 * att]);
    if (/Street or Public Place/.test(desc) || /Street/.test(sub)) out.push(['d', 'streetrob', 3 * att]);
    return out;
  }
  if (cat === 'Assault') {
    if (/Spouse|Dating|Cohabitant|Elder|Child/i.test(desc)) return out;   // domestic, not the street
    if (/Shooting into .*Vehicle|Discharging at Occupied .*Vehicle/i.test(desc)) out.push(['d', 'shooting', 6]);
    if (/Firearm|Shooting/.test(desc)) { out.push(['w', 'weapons', 4]); return out; }
    const w = /Aggravated|Att\. Homicide|Mayhem|Serious Injur|Caustic/.test(desc) ? 5 : 3;
    out.push(['w', 'assault', w]);
    return out;
  }
  if (/^Weapons? (Offen[cs]e|Carrying)/.test(cat) || sub === 'Weapons Offense') { out.push(['w', 'weapons', 3]); return out; }
  if (cat === 'Drug Offense' || cat === 'Drug Violation' || sub === 'Drug Violation') { out.push(['w', 'drugs', 0.7]); return out; }
  if (sub === 'Larceny - From Vehicle' || sub === 'Theft From Vehicle') { out.push(['d', 'breakin', 1]); return out; }
  return out;
}

// ---- fetch ----------------------------------------------------------------
const INC_WHERE = `incident_datetime > '${since}' AND latitude IS NOT NULL AND (` + [
  "incident_category in ('Homicide','Rape','Robbery','Assault','Sex Offense','Weapons Offense','Weapons Carrying Etc','Weapons Offence','Drug Offense','Drug Violation')",
  "incident_subcategory in ('Drug Violation','Larceny - From Vehicle','Theft From Vehicle','Weapons Offense')"
].join(' OR ') + ')';
const INC_SELECT = 'incident_id,incident_datetime,incident_category,incident_subcategory,incident_description,latitude,longitude';
const N311_WHERE = `requested_datetime > '${since}' AND service_details = 'needles_less_than_20' AND lat IS NOT NULL`;
const N311_SELECT = 'service_request_id,requested_datetime,service_details,lat,long';

console.error(`fetching incidents since ${since} ...`);
const inc = fetchAll('wg3w-h783', { $select: INC_SELECT, $where: INC_WHERE });
console.error(`  ${inc.rows.length} rows`);
console.error('fetching 311 needle reports ...');
const n311 = fetchAll('vw6y-z8j6', { $select: N311_SELECT, $where: N311_WHERE });
console.error(`  ${n311.rows.length} rows`);
const capInc = capture('wg3w-h783', { fetched: new Date().toISOString(), urls: inc.urls, rows: inc.rows });
const cap311 = capture('vw6y-z8j6', { fetched: new Date().toISOString(), urls: n311.urls, rows: n311.rows });

// ---- events -------------------------------------------------------------
const events = [];   // {lat, lon, t (local ms), mode, label, w}
const seen = new Set();
for (const r of inc.rows) {
  // Supplemental reports repeat the incident: count each (incident, offense) once.
  const k = r.incident_id + '|' + r.incident_description;
  if (seen.has(k)) continue;
  seen.add(k);
  const lat = +r.latitude, lon = +r.longitude, t = Date.parse(r.incident_datetime + 'Z');
  if (!isFinite(lat) || !isFinite(t)) continue;
  for (const [mode, label, w] of classifyIncident(r)) events.push({ lat, lon, t, mode, label, w });
}
for (const r of n311.rows) {
  const lat = +r.lat, lon = +r.long, t = Date.parse(r.requested_datetime + 'Z');
  if (!isFinite(lat) || !isFinite(t)) continue;
  events.push({ lat, lon, t, mode: 'w', label: 'needles', w: 2 });
}

// ---- cells ----------------------------------------------------------------
const cells = new Map();
const counts = {};
function cellOf(k) {
  let c = cells.get(k);
  if (!c) {
    c = {};
    for (const m of ['w', 'd']) c[m] = { day: 0, night: 0, recent: 0, total: 0, n14: 0, labels: {}, hours: new Array(24).fill(0), n: 0 };
    cells.set(k, c);
  }
  return c;
}
for (const e of events) {
  if (e.lat < BOX.minLat || e.lat > BOX.maxLat || e.lon < BOX.minLon || e.lon > BOX.maxLon) continue;
  const ageD = Math.max(0, (NOW - e.t) / 864e5);
  if (ageD > DAYS) continue;
  const k = Math.floor(e.lat / D_LAT) + ',' + Math.floor(e.lon / D_LON);
  const m = cellOf(k)[e.mode];
  const hour = new Date(e.t).getUTCHours();   // floating local time
  const dw = e.w * Math.pow(0.5, ageD / HALF_LIFE);
  const slot = hour >= 6 && hour < 20 ? 'day' : 'night';
  if (e.label === 'drugs') m[slot + 'Drugs'] = (m[slot + 'Drugs'] || 0) + dw;   // damped below
  else m[slot] += dw;
  m.total += e.w;
  if (ageD <= SPIKE_DAYS) { m.recent += e.w; m.n14++; }
  const L = m.labels[e.label] || (m.labels[e.label] = { n: 0, w: 0 });
  L.n++; L.w += e.w;
  m.hours[hour]++; m.n++;
  counts[e.label] = (counts[e.label] || 0) + 1;
}

// Drug incidents follow enforcement sweeps as much as use: past a point,
// more of them in one cell adds little (sqrt), so a sweep can't outrank violence.
function damp(x) { return x <= 5 ? x : 5 + Math.sqrt(x - 5); }
for (const c of cells.values()) {
  c.w.day += damp(c.w.dayDrugs || 0);
  c.w.night += damp(c.w.nightDrugs || 0);
}

// Spike: last-14-day rate vs the cell's 90-day rate.
let spikes = 0;
for (const c of cells.values()) {
  for (const mode of ['w', 'd']) {
    const m = c[mode];
    if (m.n14 < 3 || !m.total) continue;
    const ratio = (m.recent / SPIKE_DAYS) / (m.total / DAYS);
    if (ratio > 2) {
      const boost = Math.min(1.5, 1 + (ratio - 2) * 0.1 + 0.2);
      m.day *= boost; m.night *= boost; m.spike = true;
    }
  }
}

// 0-9 by percentile over all nonzero (cell, day|night) values of a mode.
const STEPS = [[0.98, 9], [0.95, 8], [0.90, 7], [0.80, 6], [0.65, 5], [0.50, 4], [0.35, 3], [0.20, 2], [0, 1]];
function scorer(mode) {
  const vals = [];
  for (const c of cells.values()) for (const v of [c[mode].day, c[mode].night]) if (v > 0) vals.push(v);
  vals.sort((a, b) => a - b);
  // A cell needs several events before it can reach the top scores: one
  // carjacking marks it, it does not make it a no-go zone.
  return (v, n) => {
    if (!(v > 0)) return 0;
    const cap = n < 3 ? 6 : n < 5 ? 7 : 9;
    return Math.min(cap, raw(v));
  };
  function raw(v) {
    let lo = 0, hi = vals.length;               // fraction of values below v
    while (lo < hi) { const mid = (lo + hi) >> 1; if (vals[mid] < v) lo = mid + 1; else hi = mid; }
    const p = lo / vals.length;
    for (const [q, s] of STEPS) if (p >= q) return s;
    return 1;
  }
}
const score = { w: scorer('w'), d: scorer('d') };

function hourLabel(h) { h = ((h % 24) + 24) % 24; return h === 0 ? '12am' : h < 12 ? h + 'am' : h === 12 ? '12pm' : (h - 12) + 'pm'; }
function reason(m) {
  const top = Object.entries(m.labels).sort((a, b) => b[1].w - a[1].w).slice(0, 2)
    .map(([l, v]) => v.n + ' ' + LABELS[l][v.n === 1 ? 0 : 1]);
  let s = top.join(', ') + ' / ' + DAYS + ' days';
  if (m.n >= 3) {
    let best = 0, at = 0;
    for (let h = 0; h < 24; h++) {
      let sum = 0;
      for (let i = 0; i < 4; i++) sum += m.hours[(h + i) % 24];
      if (sum > best) { best = sum; at = h; }
    }
    let night = 0;
    for (let h = 0; h < 24; h++) if (h < 6 || h >= 20) night += m.hours[h];
    if (best / m.n > 0.6) s += ', mostly ' + hourLabel(at) + '-' + hourLabel(at + 4);
    else if (night / m.n > 0.7) s += ', mostly night';
    else if (night / m.n < 0.2) s += ', mostly daytime';
  }
  return s;
}

const outCells = {};
let bbox = { minLat: 90, maxLat: -90, minLon: 180, maxLon: -180 };
let nW = 0, nD = 0, nSpike = 0;
for (const [k, c] of cells) {
  const w = [score.w(c.w.day, c.w.n), score.w(c.w.night, c.w.n)], d = [score.d(c.d.day, c.d.n), score.d(c.d.night, c.d.n)];
  if (!w[0] && !w[1] && !d[0] && !d[1]) continue;
  const o = { w, d };
  if (w[0] || w[1]) { o.ww = reason(c.w); nW++; }
  if (d[0] || d[1]) { o.wd = reason(c.d); nD++; }
  if (c.w.spike || c.d.spike) { o.s = 1; nSpike++; }
  outCells[k] = o;
  const [i, j] = k.split(',').map(Number);
  bbox.minLat = Math.min(bbox.minLat, i * D_LAT); bbox.maxLat = Math.max(bbox.maxLat, (i + 1) * D_LAT);
  bbox.minLon = Math.min(bbox.minLon, j * D_LON); bbox.maxLon = Math.max(bbox.maxLon, (j + 1) * D_LON);
}
for (const key in bbox) bbox[key] = +bbox[key].toFixed(4);

const built = Date.now();
const risk = { city: 'sf', built, windowDays: DAYS, cell: { dLat: D_LAT, dLon: D_LON }, bbox, cells: outCells };
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(risk));

const meta = {
  title: 'San Francisco risk layer (walk + drive)',
  city: 'sf', built: new Date(built).toISOString(), windowDays: DAYS, spikeDays: SPIKE_DAYS, halfLifeDays: HALF_LIFE,
  dayHours: '06:00-20:00 local',
  triggers: {
    walk: 'homicide, rape / sexual assault, robbery (not commercial / residence), assault (not domestic), weapons; 311 needle reports; drug incidents (low weight)',
    drive: 'carjacking, street robbery, shootings at vehicles, car break-ins (Larceny - From Vehicle, Theft From Vehicle)',
    never: 'demographics, income, housing, encampments, property crime other than car break-ins'
  },
  weights: { homicide: 10, sexual: 8, carjack: 8, robbery: 6, shooting: 6, assault: '5 aggravated / 3 simple', weapons: '3-4', streetrob: 3, needles: 2, breakin: 1, drugs: 0.7 },
  sources: [
    { dataset: 'wg3w-h783', name: 'Police Department Incident Reports: 2018 to Present', host: 'data.sf.gov', where: INC_WHERE, rows: inc.rows.length, capture: capInc },
    { dataset: 'vw6y-z8j6', name: '311 Cases', host: 'data.sf.gov', where: N311_WHERE, rows: n311.rows.length, capture: cap311 }
  ],
  counts, cells: { total: Object.keys(outCells).length, walk: nW, drive: nD, spiking: nSpike },
  output: path.relative(DATA, OUT)
};
fs.writeFileSync(path.join(path.dirname(OUT), 'meta.json'), JSON.stringify(meta, null, 2) + '\n');

// ---- sanity print -----------------------------------------------------------
console.log(`risk.json ${(fs.statSync(OUT).size / 1024).toFixed(0)} KB, ${meta.cells.total} cells (walk ${nW}, drive ${nD}, spiking ${nSpike})`);
console.log('counts', JSON.stringify(counts));
for (const mode of ['w', 'd']) {
  const top = [...cells.entries()].map(([k, c]) => [k, c[mode].day + c[mode].night, c[mode]])
    .filter(x => x[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 10);
  console.log(mode === 'w' ? '\ntop walk cells' : '\ntop drive cells');
  for (const [k, , m] of top) {
    const [i, j] = k.split(',').map(Number);
    const o = outCells[k];
    console.log(`  ${((i + 0.5) * D_LAT).toFixed(4)},${((j + 0.5) * D_LON).toFixed(4)}  ${JSON.stringify(mode === 'w' ? o.w : o.d)}${o.s ? ' spike' : ''}  ${mode === 'w' ? o.ww : o.wd}`);
  }
}
