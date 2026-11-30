#!/usr/bin/env node
// Build the risk layers for app.map (safer routing, docs/safe-routing.md):
// one data/summary/<city>__risk/{risk,meta}.json per city.
//
//   node scripts/build-risk.mjs [--city sf,oakland,berkeley] [--days 90]
//
// Only incidents count, never who lives somewhere:
//   walk  violent crime (homicide, rape / sexual assault, robbery, assault,
//         weapons) + open-air drug use (SF 311 needle reports, drug incidents;
//         incidents weigh less, arrests follow patrols)
//   drive carjacking, street robbery, shootings at vehicles, car break-ins
// Each event: severity weight x recency decay (half-life 30 days), split into
// day (06-20 local) and night. A cell whose last 14 days run well above its
// own 90-day rate is boosted (s:1). Weighted totals become 0-9 by percentile
// over the nonzero cells of every city built in the same run, so a 9 means
// the same in Berkeley as in SF; build the cities together.
//
// Sources (all keyless):
//   sf        DataSF (Socrata) police incidents wg3w-h783, 311 cases vw6y-z8j6
//   oakland   data.oaklandca.gov (Socrata) CrimeWatch 90 days ppgh-7dqv
//   berkeley  BPD Transparency Hub (ArcGIS) Berkeley_PD_Cases_2016_to_Current;
//             block addresses only, geocoded with the US Census batch
//             geocoder, cached in data/sources/geocode/census.json
// Raw captures go to data/sources/<date>/<city>/<host>/ and are never
// overwritten; meta.json sits beside each risk.json.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DATA = path.join(ROOT, 'vibe/data');
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

const args = process.argv.slice(2);
function arg(name, dflt) { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : dflt; }
const DAYS = +arg('days', 90);
const CITIES = String(arg('city', 'sf,oakland,berkeley')).split(',').map(s => s.trim()).filter(Boolean);
const SPIKE_DAYS = 14;
const HALF_LIFE = 30;
const D_LAT = 0.0014, D_LON = 0.0018;

// Local wall time in America/Los_Angeles as a "floating" timestamp: the wall
// clock read as if it were UTC, the way Socrata's floating datetimes parse
// with a 'Z' suffix. Hours below come from getUTCHours() of these.
function floating(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);
}
const NOW = floating(Date.now());
const today = new Date(NOW).toISOString().slice(0, 10);
const since = new Date(NOW - DAYS * 864e5).toISOString().slice(0, 19);

function curlJson(url, extra) {
  const out = execFileSync('curl', ['-sSL', '--max-time', '180', '-A', UA, ...(extra || []), url], { maxBuffer: 1 << 28 });
  return JSON.parse(out.toString());
}

// Socrata, paged by :id.
function socrata(host, dataset, params) {
  let rows = [], urls = [], offset = 0, page = 50000;
  for (;;) {
    const url = `https://${host}/resource/${dataset}.json?` +
      new URLSearchParams({ ...params, $limit: page, $offset: offset, $order: ':id' });
    const json = curlJson(url);
    if (!Array.isArray(json)) throw new Error(`${dataset}: ${JSON.stringify(json).slice(0, 300)}`);
    urls.push(url); rows = rows.concat(json);
    if (json.length < page) break;
    offset += page;
  }
  return { urls, rows };
}

// ArcGIS FeatureServer query, paged by resultOffset.
function arcgis(layer, where, fields) {
  let rows = [], urls = [], offset = 0;
  for (;;) {
    const url = `${layer}/query?` + new URLSearchParams({
      where, outFields: fields, orderByFields: 'ObjectId', resultOffset: offset,
      resultRecordCount: 2000, f: 'json'
    });
    const json = curlJson(url);
    if (json.error) throw new Error(`${layer}: ${JSON.stringify(json.error).slice(0, 300)}`);
    const feats = json.features || [];
    urls.push(url); rows = rows.concat(feats.map(f => f.attributes));
    if (!feats.length || !json.exceededTransferLimit) break;
    offset += feats.length;
  }
  return { urls, rows };
}

function capture(city, host, name, data) {
  const dir = path.join(DATA, 'sources', today, city, host);
  fs.mkdirSync(dir, { recursive: true });
  let f = path.join(dir, name + '.json');
  for (let n = 2; fs.existsSync(f); n++) f = path.join(dir, `${name}-${n}.json`);
  fs.writeFileSync(f, JSON.stringify({ fetched: new Date().toISOString(), ...data }));
  return path.relative(DATA, f);
}

// ---- US Census batch geocoder, with a cache shared by every run -----------
const GEO_CACHE = path.join(DATA, 'sources', 'geocode', 'census.json');
function geocode(addrs) {   // addrs: [{street, city, state, zip}] -> Map key -> [lat, lon] | null
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(GEO_CACHE, 'utf8')); } catch (e) {}
  const key = a => `${a.street}|${a.city}|${a.zip || ''}`.toUpperCase();
  const todo = [...new Map(addrs.filter(a => !(key(a) in cache)).map(a => [key(a), a])).values()];
  for (let i = 0; i < todo.length; i += 5000) {
    const chunk = todo.slice(i, i + 5000), csv = path.join(DATA, 'sources', 'geocode', 'batch.csv');
    fs.mkdirSync(path.dirname(csv), { recursive: true });
    const q = s => '"' + String(s || '').replace(/"/g, '') + '"';
    fs.writeFileSync(csv, chunk.map((a, n) => [n, q(a.street), q(a.city), q(a.state), q(a.zip)].join(',')).join('\n') + '\n');
    console.error(`  geocoding ${chunk.length} addresses (Census batch) ...`);
    const out = execFileSync('curl', ['-sS', '--max-time', '600', '--form', `addressFile=@${csv}`,
      '--form', 'benchmark=Public_AR_Current', 'https://geocoding.geo.census.gov/geocoder/locations/addressbatch'],
      { maxBuffer: 1 << 26 }).toString();
    fs.unlinkSync(csv);
    for (const line of out.split('\n')) {
      const m = /^"(\d+)","[^"]*","(Match|No_Match|Tie)"(?:,"[^"]*","[^"]*","(-?[\d.]+),(-?[\d.]+)")?/.exec(line);
      if (!m) continue;
      const a = chunk[+m[1]];
      if (a) cache[key(a)] = m[2] === 'Match' && m[3] ? [+(+m[4]).toFixed(6), +(+m[3]).toFixed(6)] : null;
    }
    for (const a of chunk) if (!(key(a) in cache)) cache[key(a)] = null;
  }
  fs.mkdirSync(path.dirname(GEO_CACHE), { recursive: true });
  fs.writeFileSync(GEO_CACHE, JSON.stringify(cache));
  return a => cache[key(a)] || null;
}

// ---- labels and weights -----------------------------------------------------
const LABELS = {
  homicide: ['homicide', 'homicides'], sexual: ['sexual assault', 'sexual assaults'],
  robbery: ['robbery', 'robberies'], assault: ['assault', 'assaults'],
  weapons: ['weapons call', 'weapons calls'], needles: ['needle report', 'needle reports'],
  drugs: ['drug incident', 'drug incidents'], carjack: ['carjacking', 'carjackings'],
  streetrob: ['street robbery', 'street robberies'], shooting: ['shooting at a car', 'shootings at cars'],
  breakin: ['car break-in', 'car break-ins']
};
const WEIGHTS = { homicide: 10, sexual: 8, carjack: 8, robbery: 6, shooting: 6, assault: '5 aggravated / 3 simple',
                  weapons: '3-4', streetrob: 3, needles: 2, breakin: 1, drugs: 0.7 };

// ---- San Francisco ----------------------------------------------------------
function sfClassify(r) {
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

function sf() {
  const host = 'data.sf.gov';
  const INC_WHERE = `incident_datetime > '${since}' AND latitude IS NOT NULL AND (` + [
    "incident_category in ('Homicide','Rape','Robbery','Assault','Sex Offense','Weapons Offense','Weapons Carrying Etc','Weapons Offence','Drug Offense','Drug Violation')",
    "incident_subcategory in ('Drug Violation','Larceny - From Vehicle','Theft From Vehicle','Weapons Offense')"
  ].join(' OR ') + ')';
  const INC_SELECT = 'incident_id,incident_datetime,incident_category,incident_subcategory,incident_description,latitude,longitude';
  const N311_WHERE = `requested_datetime > '${since}' AND service_details = 'needles_less_than_20' AND lat IS NOT NULL`;
  const N311_SELECT = 'service_request_id,requested_datetime,service_details,lat,long';
  console.error(`sf: incidents since ${since} ...`);
  const inc = socrata(host, 'wg3w-h783', { $select: INC_SELECT, $where: INC_WHERE });
  console.error(`  ${inc.rows.length} rows; 311 needle reports ...`);
  const n311 = socrata(host, 'vw6y-z8j6', { $select: N311_SELECT, $where: N311_WHERE });
  console.error(`  ${n311.rows.length} rows`);
  const events = [], seen = new Set();
  for (const r of inc.rows) {
    // Supplemental reports repeat the incident: count each (incident, offense) once.
    const k = r.incident_id + '|' + r.incident_description;
    if (seen.has(k)) continue;
    seen.add(k);
    const lat = +r.latitude, lon = +r.longitude, t = Date.parse(r.incident_datetime + 'Z');
    if (!isFinite(lat) || !isFinite(t)) continue;
    for (const [mode, label, w] of sfClassify(r)) events.push({ lat, lon, t, mode, label, w });
  }
  for (const r of n311.rows) {
    const lat = +r.lat, lon = +r.long, t = Date.parse(r.requested_datetime + 'Z');
    if (!isFinite(lat) || !isFinite(t)) continue;
    events.push({ lat, lon, t, mode: 'w', label: 'needles', w: 2 });
  }
  return {
    title: 'San Francisco', events,
    // City limits plus a margin; excludes the islands' bad geocodes.
    box: { minLat: 37.70, maxLat: 37.835, minLon: -122.52, maxLon: -122.35 },
    triggers: {
      walk: 'homicide, rape / sexual assault, robbery (not commercial / residence), assault (not domestic), weapons; 311 needle reports; drug incidents (low weight)',
      drive: 'carjacking, street robbery, shootings at vehicles, car break-ins (Larceny - From Vehicle, Theft From Vehicle)'
    },
    sources: [
      { dataset: 'wg3w-h783', name: 'Police Department Incident Reports: 2018 to Present', host, where: INC_WHERE,
        rows: inc.rows.length, capture: capture('sf', host, 'wg3w-h783', { urls: inc.urls, rows: inc.rows }) },
      { dataset: 'vw6y-z8j6', name: '311 Cases', host, where: N311_WHERE,
        rows: n311.rows.length, capture: capture('sf', host, 'vw6y-z8j6', { urls: n311.urls, rows: n311.rows }) }
    ]
  };
}

// ---- Oakland ------------------------------------------------------------------
// CrimeWatch: a crimetype plus a statute-style description. The type is
// loose (HOMICIDE holds 143 "SC UNEXPLAINED DEATH" a quarter, reported where a
// body is found; FORCIBLE RAPE holds the case's other charges), so classify by
// the description. Domestic cases, threats and paperwork never count.
function oakClassify(r) {
  const type = r.crimetype || '', desc = r.description || '', out = [];
  if (/SPOUSE|DATE\/|DATING|COHABIT|CHILD|ELDER|PEACE OFFICER|PROBATION|THREAT|UNEXPLAINED|ACCESSORY|CONSPIRACY/.test(desc)) return out;
  if (/MURDER/.test(desc) && !/ATTEMPT/.test(desc) && !/VEHICULAR|MANSLAUGHTER/.test(desc)) { out.push(['w', 'homicide', 10]); return out; }
  if (/RAPE|SEXUAL BATTERY|SEXUAL PENETRATION|SODOMY|ORAL COP/.test(desc)) { out.push(['w', 'sexual', 8]); return out; }
  if (/CARJACK/.test(desc)) { out.push(['d', 'carjack', 8]); return out; }
  if (/SHOOT AT .*VEHICLE/.test(desc)) { out.push(['d', 'shooting', 6]); out.push(['w', 'weapons', 4]); return out; }
  if (/ROBBERY/.test(desc)) {
    if (/HOME INVASION|RESIDEN|COMMERCIAL|BANK/.test(desc)) return out;
    out.push(['w', 'robbery', 6 * (/ATTEMPT/.test(desc) ? 0.6 : 1)]);
    return out;
  }
  if (/ATTEMPTED MURDER|DISCHARGE.*FIREARM|ASSAULT WITH FIREARM|EXHIBIT FIREARM|SHOOT AT/.test(desc)) { out.push(['w', 'weapons', 4]); return out; }
  if (/BATTERY|ASSAULT|ADW/.test(desc) || type === 'FELONY ASSAULT' || type === 'MISDEMEANOR ASSAULT') {
    out.push(['w', 'assault', /GBI|SERIOUS|ADW|DEADLY|KNIFE/.test(desc) ? 5 : 3]);
    return out;
  }
  if (type === 'WEAPONS' || /FIREARM|CONCEALED WEAPON|DEADLY WEAPON/.test(desc)) { out.push(['w', 'weapons', 3]); return out; }
  if (type === 'NARCOTICS') { out.push(['w', 'drugs', 0.7]); return out; }
  if (type === 'BURG - AUTO') { out.push(['d', 'breakin', 1]); return out; }
  return out;
}

function oakland() {
  const host = 'data.oaklandca.gov';
  const TYPES = ['HOMICIDE', 'FORCIBLE RAPE', 'OTHER SEX OFFENSES', 'ROBBERY', 'FELONY ASSAULT', 'MISDEMEANOR ASSAULT',
                 'WEAPONS', 'NARCOTICS', 'BURG - AUTO'];
  const WHERE = `datetime > '${since}' AND location IS NOT NULL AND crimetype in (${TYPES.map(t => `'${t}'`).join(',')})`;
  console.error('oakland: CrimeWatch ...');
  const res = socrata(host, 'ppgh-7dqv', { $select: 'casenumber,crimetype,description,datetime,location', $where: WHERE });
  console.error(`  ${res.rows.length} rows`);
  const events = [], seen = new Set();
  for (const r of res.rows) {
    const k = r.casenumber + '|' + r.description;
    if (seen.has(k)) continue;
    seen.add(k);
    const c = r.location && r.location.coordinates;
    const t = Date.parse(r.datetime + 'Z');
    if (!c || !isFinite(t)) continue;
    for (const [mode, label, w] of oakClassify(r)) events.push({ lat: +c[1], lon: +c[0], t, mode, label, w });
  }
  return {
    title: 'Oakland', events,
    box: { minLat: 37.70, maxLat: 37.89, minLon: -122.36, maxLon: -122.11 },
    triggers: {
      walk: 'murder (not unexplained deaths), rape / sexual battery, robbery (not home / commercial), assault (not domestic), weapons and gunfire; narcotics (low weight); no 311 needle data',
      drive: 'carjacking, shootings at vehicles, car break-ins (BURG - AUTO)'
    },
    sources: [{ dataset: 'ppgh-7dqv', name: 'CrimeWatch Maps Past 90-Days', host, where: WHERE, rows: res.rows.length,
                capture: capture('oakland', host, 'ppgh-7dqv', { urls: res.urls, rows: res.rows }) }]
  };
}

// ---- Berkeley ---------------------------------------------------------------
// One row per charge, so a case repeats: count each (case, incident type) once.
const BERK_LAYER = 'https://services7.arcgis.com/vIHhVXjE1ToSg0Fz/arcgis/rest/services/Berkeley_PD_Cases_2016_to_Current/FeatureServer/0';
function berkClassify(type, statutes) {
  const s = statutes.join(' | '), out = [];
  if (/SPOUSE|COHABIT|DATING|CHILD|ELDER/.test(s) && !/Robbery/.test(type)) return out;
  switch (type) {
    case 'Homicide': out.push(['w', 'homicide', 10]); break;
    case 'Sexual Assault Felony': out.push(['w', 'sexual', 8]); break;
    case 'Robbery':
      if (/CARJACK/.test(s)) out.push(['d', 'carjack', 8]);
      else if (!/HOME INVASION|INHABITED/.test(s)) out.push(['w', 'robbery', 6]);
      break;
    case 'Assault/Battery Felony': out.push(['w', 'assault', 5]); break;
    case 'Assault/Battery Misdemeanor': out.push(['w', 'assault', 3]); break;
    case 'Gun/Weapon': case 'Brandishing a weapon': out.push(['w', 'weapons', 3]); break;
    case 'Narcotics Violation': out.push(['w', 'drugs', 0.7]); break;
    case 'Theft from Auto': case 'Burglary Auto': out.push(['d', 'breakin', 1]); break;
  }
  return out;
}

function berkeley() {
  const host = 'services7.arcgis.com';
  const TYPES = ['Homicide', 'Sexual Assault Felony', 'Robbery', 'Assault/Battery Felony', 'Assault/Battery Misdemeanor',
                 'Gun/Weapon', 'Brandishing a weapon', 'Narcotics Violation', 'Theft from Auto', 'Burglary Auto'];
  const WHERE = `Occurred_Datetime > DATE '${since.slice(0, 10)}' AND Incident_Type IN (${TYPES.map(t => `'${t}'`).join(',')})`;
  console.error('berkeley: BPD cases ...');
  const res = arcgis(BERK_LAYER, WHERE, 'Case_Number,Occurred_Datetime,Incident_Type,Statute_Description,Block_Address,City,ZIP_Code');
  console.error(`  ${res.rows.length} rows`);
  const cases = new Map();
  for (const r of res.rows) {
    if (!r.Block_Address || !r.Occurred_Datetime) continue;
    const k = r.Case_Number + '|' + r.Incident_Type;
    const c = cases.get(k) || { r, statutes: [] };
    c.statutes.push(String(r.Statute_Description || '').toUpperCase());
    cases.set(k, c);
  }
  const addr = r => ({ street: String(r.Block_Address).replace(/\s+/g, ' ').trim(), city: r.City || 'BERKELEY', state: 'CA',
                       zip: r.ZIP_Code || '' });
  const where = geocode([...cases.values()].map(c => addr(c.r)));
  const events = [];
  let missed = 0;
  for (const { r, statutes } of cases.values()) {
    const p = where(addr(r));
    if (!p) { missed++; continue; }
    const t = floating(r.Occurred_Datetime);   // epoch ms (UTC) -> local wall time
    for (const [mode, label, w] of berkClassify(r.Incident_Type, statutes)) events.push({ lat: p[0], lon: p[1], t, mode, label, w });
  }
  console.error(`  ${cases.size} cases, ${missed} not geocoded`);
  return {
    title: 'Berkeley', events,
    box: { minLat: 37.84, maxLat: 37.91, minLon: -122.33, maxLon: -122.23 },
    triggers: {
      walk: 'homicide, felony sexual assault, robbery (not home invasion), assault (not domestic), guns / brandishing; narcotics (low weight); no 311 needle data',
      drive: 'carjacking, car break-ins (Theft from Auto, Burglary Auto)'
    },
    note: `Block addresses geocoded with the US Census batch geocoder; ${missed} of ${cases.size} cases did not match and are left out.`,
    sources: [{ dataset: 'Berkeley_PD_Cases_2016_to_Current', name: 'Berkeley PD Cases 2016 to Current (BPD Transparency Hub)',
                host, url: BERK_LAYER, where: WHERE, rows: res.rows.length,
                capture: capture('berkeley', host, 'Berkeley_PD_Cases', { urls: res.urls, rows: res.rows }) }]
  };
}

// ---- cells --------------------------------------------------------------------
function cellsFor(city) {
  const cells = new Map(), counts = {};
  function cellOf(k) {
    let c = cells.get(k);
    if (!c) {
      c = {};
      for (const m of ['w', 'd']) c[m] = { day: 0, night: 0, recent: 0, total: 0, n14: 0, labels: {}, hours: new Array(24).fill(0), n: 0 };
      cells.set(k, c);
    }
    return c;
  }
  const B = city.box;
  for (const e of city.events) {
    if (e.lat < B.minLat || e.lat > B.maxLat || e.lon < B.minLon || e.lon > B.maxLon) continue;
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
  const damp = x => x <= 5 ? x : 5 + Math.sqrt(x - 5);
  let spikes = 0;
  for (const c of cells.values()) {
    c.w.day += damp(c.w.dayDrugs || 0);
    c.w.night += damp(c.w.nightDrugs || 0);
    // Spike: last-14-day rate vs the cell's 90-day rate.
    for (const mode of ['w', 'd']) {
      const m = c[mode];
      if (m.n14 < 3 || !m.total) continue;
      const ratio = (m.recent / SPIKE_DAYS) / (m.total / DAYS);
      if (ratio > 2) {
        m.day *= Math.min(1.5, 1 + (ratio - 2) * 0.1 + 0.2); m.night *= Math.min(1.5, 1 + (ratio - 2) * 0.1 + 0.2);
        m.spike = true; spikes++;
      }
    }
  }
  return { cells, counts };
}

// 0-9 by percentile over all nonzero (cell, day|night) values of a mode, every
// city of this run pooled.
const STEPS = [[0.98, 9], [0.95, 8], [0.90, 7], [0.80, 6], [0.65, 5], [0.50, 4], [0.35, 3], [0.20, 2], [0, 1]];
function scorer(allCells, mode) {
  const vals = [];
  for (const cells of allCells) for (const c of cells.values()) for (const v of [c[mode].day, c[mode].night]) if (v > 0) vals.push(v);
  vals.sort((a, b) => a - b);
  // A cell needs several events before it can reach the top scores: one
  // carjacking marks it, it does not make it a no-go zone.
  return (v, n) => {
    if (!(v > 0)) return 0;
    let lo = 0, hi = vals.length;               // fraction of values below v
    while (lo < hi) { const mid = (lo + hi) >> 1; if (vals[mid] < v) lo = mid + 1; else hi = mid; }
    const p = lo / vals.length;
    let s = 1;
    for (const [q, st] of STEPS) if (p >= q) { s = st; break; }
    return Math.min(n < 3 ? 6 : n < 5 ? 7 : 9, s);
  };
}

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

// ---- run ----------------------------------------------------------------------
const BUILDERS = { sf, oakland, berkeley };
const built = [];
for (const name of CITIES) {
  if (!BUILDERS[name]) { console.error(`unknown city ${name} (have ${Object.keys(BUILDERS).join(', ')})`); process.exit(2); }
  const city = BUILDERS[name]();
  built.push({ name, city, ...cellsFor(city) });
}
const score = { w: scorer(built.map(b => b.cells), 'w'), d: scorer(built.map(b => b.cells), 'd') };

for (const { name, city, cells, counts } of built) {
  const outCells = {};
  const bbox = { minLat: 90, maxLat: -90, minLon: 180, maxLon: -180 };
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
  const dir = path.join(DATA, 'summary', `${name}__risk`), at = Date.now();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'risk.json'),
    JSON.stringify({ city: name, built: at, windowDays: DAYS, cell: { dLat: D_LAT, dLon: D_LON }, bbox, cells: outCells }));
  const meta = {
    title: `${city.title} risk layer (walk + drive)`, city: name, built: new Date(at).toISOString(),
    windowDays: DAYS, spikeDays: SPIKE_DAYS, halfLifeDays: HALF_LIFE, dayHours: '06:00-20:00 local',
    scale: `0-9 by percentile over ${CITIES.join(' + ')} together`,
    triggers: { ...city.triggers, never: 'demographics, income, housing, encampments, property crime other than car break-ins' },
    weights: WEIGHTS, note: city.note, sources: city.sources,
    counts, cells: { total: Object.keys(outCells).length, walk: nW, drive: nD, spiking: nSpike },
    output: path.relative(DATA, path.join(dir, 'risk.json'))
  };
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');

  // ---- sanity print ----
  console.log(`\n== ${name}: ${(fs.statSync(path.join(dir, 'risk.json')).size / 1024).toFixed(0)} KB, ` +
              `${meta.cells.total} cells (walk ${nW}, drive ${nD}, spiking ${nSpike})`);
  console.log('counts', JSON.stringify(counts));
  for (const mode of ['w', 'd']) {
    const top = [...cells.entries()].map(([k, c]) => [k, c[mode].day + c[mode].night])
      .filter(x => x[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 6);
    console.log(mode === 'w' ? 'top walk cells' : 'top drive cells');
    for (const [k] of top) {
      const [i, j] = k.split(',').map(Number), o = outCells[k];
      if (!o) continue;
      console.log(`  ${((i + 0.5) * D_LAT).toFixed(4)},${((j + 0.5) * D_LON).toFixed(4)}  ${JSON.stringify(mode === 'w' ? o.w : o.d)}${o.s ? ' spike' : ''}  ${mode === 'w' ? o.ww : o.wd}`);
    }
  }
}
