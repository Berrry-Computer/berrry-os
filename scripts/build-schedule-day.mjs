#!/usr/bin/env node
// Assemble a day's live-music schedule from per-venue MONTH CACHES. Zero network.
// Reads vibe/data/sources/venue/<host>/<YYYY-MM>.json, expands `weekly`
// residencies for the target weekday and merges `dated` one-offs on that date.
// Venues are ordered by the registry's dark_days so the caller fetches
// probable-active rooms first (dark_days is a PRIORITY hint, never a hard skip).
//
//   build-schedule-day.mjs 2026-07-06
//   build-schedule-day.mjs 2026-07-06 --combo bay-area__live-music --write
//   build-schedule-day.mjs 2026-07-09 --preset sf-east-bay --combo sf-east-bay__live-music --write
//   build-schedule-day.mjs 2026-07-09 --cities san-francisco,oakland,berkeley,albany --combo sf-east-bay__live-music --write
//   build-schedule-day.mjs 2026-07-16 --cities san-francisco --hoods marina,cow-hollow --combo marina__nightlife --write
//   build-schedule-day.mjs 2026-07-06 --stale-days 31
import fs from "node:fs";
import path from "node:path";

const ROOT = "/storage/emulated/0/berry-os";
const CACHE = path.join(ROOT, "vibe/data/sources/venue");
const REG = path.join(ROOT, "data/source-registry/venue");
const DOW = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

function walk(dir, hit) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, hit);
    else hit(p);
  }
}
function loadRegistry() {
  const reg = {};
  walk(REG, (p) => {
    if (path.basename(p) === "source.json") {
      const o = JSON.parse(fs.readFileSync(p, "utf8"));
      reg[o.host] = o;
    }
  });
  return reg;
}
function monthCache(host, month) {
  const p = path.join(CACHE, host, month + ".json");
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
}
function priority(entry, dow) {
  if (!entry) return 1;
  if (entry.active === false) return 9;
  if ((entry.dark_days || []).includes(dow)) return 5;
  if ((entry.music_days || []).includes(dow)) return 0;
  return 1;
}
// Raw ticketing/ld+json feeds carry non-music noise (fitness classes, dining
// specials, trivia/karaoke, screenings) and date-only stubs. Curation drops
// them here so the schedule stays live-music. Blocklist (music genres are too
// varied to allowlist); default = keep.
const NONMUSIC = /\b(pilates|yoga|aikido|zumba|tai ?chi|meditation|spin class|class|lesson|workshop|seminar|lecture|\bcamp\b|trivia|bingo|quiz night|(?<!live[- ]band )karaoke|sketch|figure drawing|keep the pint|tree lighting|magic (show|fusion)|\bmagician|nightclub|hockey|meetup|mix (&|&amp;|&#0?38;|and) mingle|speed dating|poet(ry)?|a reading|happy hour|brunch|farmers?.market|wine tasting|tasting room|watch party|watch [a-z. ]+ vs|big screen|viewing party|world cup|\bvs\.?\b|screening|\bfilm\b|movie|book club|story ?time|meeting|comedy|stand[- ]?up|taco tuesday|game night|mah ?jong|singo|milonga|tango|line danc(e|ing)|plant swap|paint|kids|toddler|worship|sunday service|networking|private event|industry night|case of the mondays|\bgala\b|fundraiser gala|author (talk|event)|speaker series|redesigning the stories|the musical|\bbroadway\b|\bimprov\b|youth theat|children'?s theat|\bPYTC\b)\b/i;
// Feed category (schema.org @type via venue-fetch) is authoritative when present: a
// ComedyEvent/ScreeningEvent/etc. drops regardless of title, catching the name-only
// noise (a bare comedian name, an untitled musical) a text blocklist can't. Music /
// dance / generic events carry no cat and fall through to the text filter.
const DROP_CATS = new Set(["comedy", "theater", "theatre", "screening", "sports", "childrens", "education", "business", "social", "food", "literary", "visualarts", "course"]);
function isMusic(act, cat) {
  if (cat && DROP_CATS.has(String(cat).toLowerCase())) return false;
  if (!act) return false;
  const a = String(act).trim();
  if (!a || a[0] === "(") return false;   // empty / "(needs title pass)" stubs
  if (/^(reserved|private reservation|closed)$/i.test(a)) return false;
  if (/\b(poets|karaokiki|the good talks|sports end of year celebration)\b/i.test(a)) return false;
  return !NONMUSIC.test(a);
}
// Decode HTML entities so cached acts (e.g. "Vito &amp; Friends") render clean.
function decodeEntities(s) {
  return String(s == null ? "" : s)
    .replace(/&amp;/g, "&").replace(/&#0?39;|&rsquo;|&#8217;|&apos;/g, "'").replace(/&quot;|&#0?34;/g, '"')
    .replace(/&#8211;|&ndash;/g, "–").replace(/&#8212;|&mdash;/g, "—").replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16))).replace(/&#0?(\d+);/g, (_, n) => String.fromCharCode(+n));
}
function fmtHour(h) {
  if (h == null) return "";
  const hh = Math.floor(h);
  const mm = Math.round((h - hh) * 60);
  const h12 = ((hh % 12) || 12);
  return `${h12}${mm ? ":" + String(mm).padStart(2, "0") : ""}${hh < 12 || hh >= 24 ? "a" : "p"}`;
}
function evStart(e) { return e.start ?? 20; }
function evEnd(e) {
  const s = evStart(e);
  let end = e.end ?? s + 2;
  if (end < s) end += 24;
  return end;
}
function priceAge(e) {
  return [e.price, e.age].map((v) => decodeEntities(v || "").trim()).filter(Boolean).join(" · ");
}
function shortDesc(s, max = 420) {
  const text = decodeEntities(s || "").replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const sentence = cut.match(/^([\s\S]*[.!?])\s+\S*$/);
  return (sentence ? sentence[1] : cut.replace(/\s+\S*$/, "")) + " ...";
}
function scheduleEvent(e) {
  return {
    label: `${decodeEntities(e.name)}|${decodeEntities(e.act)}|${e.genre || ""}|${[e.city, e.hood].filter(Boolean).join("/")}`,
    start: evStart(e),
    end: evEnd(e),
    star: e.star || undefined,
    // Event detail's Directions opens app.map on this point (lib/_intents.js openPlace).
    lat: typeof e.lat === "number" ? e.lat : undefined,
    lon: typeof e.lon === "number" ? e.lon : undefined,
    url: e.url || undefined,
    // The venue's own page, shown beside the event page as a source link.
    src: e.src || e.srcUrl || e.url || e.host,
    verified: e.verified === true,
    doors: e.doors != null && Number.isFinite(Number(e.doors)) ? fmtHour(e.doors) : undefined,
    priceAge: priceAge(e),
    desc: shortDesc([e.note, e.desc].filter(Boolean).join(". "))
  };
}
function regionRank(e) {
  const city = String(e.city || "").toLowerCase();
  if (args.includes("--east-bay-first")) {
    if (cityPresets["east-bay"].includes(city)) return 0;
    if (city === "san-francisco") return 1;
    return 2;
  }
  if (city === "san-francisco") return 0;
  if (["oakland", "berkeley", "albany", "emeryville", "richmond", "el-cerrito"].includes(city)) return 1;
  return 2;
}
function placeKey(e) {
  return [
    regionRank(e),
    String(e.city || "").toLowerCase(),
    String(e.hood || "").toLowerCase(),
    String(e.name || e.host || "").toLowerCase()
  ].join("\u0001");
}

function expand(cache, date, dow, includeNonMusic = false) {
  const out = [];
  // A dated lineup replaces the weekly fallback for that same set.
  const dated = (cache.dated || []).filter((d) => d.date === date);
  for (const w of cache.weekly || [])
    if ((w.days || []).includes(dow) && !dated.some((d) => d.start != null && w.start != null && d.start === w.start) && (includeNonMusic || isMusic(w.act, w.cat)))
      out.push(Object.fromEntries(["act", "genre", "start", "end", "doors", "price", "age", "desc", "note", "url", "cat"].filter((k) => k in w).map((k) => [k, w[k]])));
  for (const d of cache.dated || [])
    if (d.date === date && (includeNonMusic || isMusic(d.act, d.cat))) { const { date: _, ...rest } = d; out.push(rest); }
  return out;
}
function daysBetween(a, b) { return Math.round((a - b) / 86400000); }

const args = process.argv.slice(2);
const date = args[0];
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? (args[i + 1] ?? true) : d; };
if (!date) { console.error("usage: build-schedule-day.mjs <YYYY-MM-DD> [--combo <c> --write] [--stale-days N] [--cities a,b | --preset sf-east-bay] [--hoods a,b] [--include-nonmusic]"); process.exit(1); }

const staleDays = Number(opt("--stale-days", 31));
const combo = opt("--combo", null);
const doWrite = args.includes("--write");
const cityPresets = {
  "sf-east-bay": ["san-francisco", "oakland", "berkeley", "albany"],
  // Both shores + Truckee; aggregator leads carry their own city (Stateline, Zephyr Cove, ...).
  "lake-tahoe": ["south-lake-tahoe", "stateline", "zephyr-cove", "meyers", "truckee", "tahoe-city", "olympic-valley",
    "kings-beach", "carnelian-bay", "tahoe-vista", "crystal-bay", "incline-village", "homewood", "tahoma", "glenbrook"],
  "east-bay": [
    "alameda", "albany", "antioch", "berkeley", "concord", "danville",
    "dublin", "el-cerrito", "emeryville", "fremont", "hayward",
    "livermore", "martinez", "oakland", "pleasant-hill", "pleasanton",
    "richmond", "san-leandro", "union-city", "walnut-creek"
  ],
};
const preset = opt("--preset", null);
cityPresets["east-bay-sf"] = [...cityPresets["east-bay"], "san-francisco"];
const cityOpt = opt("--cities", null);
const hoodOpt = opt("--hoods", null);
const targetCities = new Set(
  (cityOpt ? String(cityOpt).split(",") : (preset && cityPresets[preset]) || [])
    .map((s) => String(s).trim().toLowerCase())
    .filter(Boolean)
);
const targetHoods = new Set(
  (hoodOpt ? String(hoodOpt).split(",") : [])
    .map((s) => String(s).trim().toLowerCase())
    .filter(Boolean)
);
const includeNonMusic = args.includes("--include-nonmusic") || /(^|__)nightlife($|__)/.test(String(combo || ""));
const dt = new Date(date + "T00:00:00Z");
const dow = DOW[(dt.getUTCDay() + 6) % 7];
const month = date.slice(0, 7);
const reg = loadRegistry();
const today = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z");

const hosts = new Set([...Object.keys(reg), ...(fs.existsSync(CACHE) ? fs.readdirSync(CACHE) : [])]);
const playing = [], fetchQueue = [];
for (const host of hosts) {
  const entry = reg[host];
  if (targetCities.size && (!entry || !targetCities.has(String(entry.city || "").toLowerCase()))) continue;
  if (targetHoods.size && (!entry || !targetHoods.has(String(entry.hood || "").toLowerCase()))) continue;
  const prio = priority(entry, dow);
  const c = monthCache(host, month);
  let stale = true;
  if (c) {
    const age = c.fetched ? daysBetween(today, new Date(c.fetched + "T00:00:00Z")) : 9999;
    stale = c.month !== month || age > staleDays;
  }
  const name = (entry || {}).name || host;
  if (c && !stale) {
    for (const ev of expand(c, date, dow, includeNonMusic)) {
      playing.push({
        host,
        name,
        city: entry && entry.city,
        hood: entry && entry.hood,
        lat: entry && entry.geo_verified === true ? entry.lat : undefined,
        lon: entry && entry.geo_verified === true ? entry.lon : undefined,
        geo_verified: entry && entry.geo_verified === true,
        srcUrl: entry && entry.url,
        ...ev
      });
    }
  }
  else if (prio < 9) fetchQueue.push([prio, host, name, c ? "stale" : "missing"]);
}
// No music room starts a set at 4-8am: that's an am/pm slip in the source (AleWorX's
// 5:00 "Sidewalk Sound Waves" is 5pm the next day). Flip it and say so.
for (const e of playing) if (e.start != null && e.start >= 4 && e.start < 8) { e.start += 12; e.note = [e.note, "time read as pm (source says am)"].filter(Boolean).join("; "); }
const seenPlaying = new Set();
const deduped = [];
for (const e of playing) {
  const key = [e.host, e.act, e.genre || "", e.start ?? "", e.end ?? ""].join("\u0001");
  if (seenPlaying.has(key)) continue;
  seenPlaying.add(key);
  deduped.push(e);
}
playing.length = 0;
playing.push(...deduped);
playing.sort((a, b) => regionRank(a) - regionRank(b) || (a.start ?? 99) - (b.start ?? 99) || placeKey(a).localeCompare(placeKey(b)));
fetchQueue.sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1]));

// Aggregator leads (venue-fetch --aggregator <host> <month>): shows the venue feeds
// missed. A lead at a registered venue whose cache is silent at that hour, or at a
// venue not in the registry, joins the schedule flagged "via <aggregator>" and is
// listed below for own-site verification + backfill (data/source-registry/README.md).
// A covered slot whose act is a placeholder ("act varies") takes the lead's act name.
const AGG = path.join(ROOT, "vibe/data/sources/aggregator");
const AGG_HOME = { "offbeatsf.com": "San Francisco", "visitlaketahoe.com": "South Lake Tahoe", "tahoemusic.live": "South Lake Tahoe", "moonshineink.com": "Truckee" };
// Points for aggregator-only venues (scripts/venue-geo.mjs), keyed by normName;
// "Co." / "Company" / "Inc" tails don't count (feeds disagree on them).
const VGEO_FILE = path.join(ROOT, "data/source-registry/venue-geo.json");
const VGEO = fs.existsSync(VGEO_FILE) ? JSON.parse(fs.readFileSync(VGEO_FILE, "utf8")) : {};
const geoKey = (k) => k.replace(/(company|co|inc|llc)$/, "");
const VGEO_LOOSE = {};
for (const [k, v] of Object.entries(VGEO)) if (v) VGEO_LOOSE[geoKey(k)] = v;
const venueGeo = (name) => { const k = normName(name); return VGEO[k] || VGEO_LOOSE[geoKey(k)] || null; };
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
const slugCity = (c) => String(c || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-");
const normName = (n) => decodeEntities(n).toLowerCase().replace(/^the\s+/, "").replace(/[^a-z0-9]+/g, "");
const regByName = {};
for (const [h, e] of Object.entries(reg)) if (e.name) regByName[normName(e.name)] = h;
const leads = [];
for (const agg of fs.existsSync(AGG) ? fs.readdirSync(AGG) : []) {
  const f = path.join(AGG, agg, month + ".json"); if (!fs.existsSync(f)) continue;
  const label = (reg[agg] && reg[agg].name) || agg;
  for (const a of JSON.parse(fs.readFileSync(f, "utf8")).events || []) {
    if (a.date !== date) continue;
    // Categorised feeds (Visit Lake Tahoe tags magic shows and hockey 'Attractions'): no music category = not music.
    if (!includeNonMusic && (a.cats || []).length && !(a.cats || []).some((c) => /music|concert|jazz|blues/i.test(c))) continue;
    // Nightlife keeps clubs/comedy/karaoke but not the family attractions
    // (hockey, magic shows, mini golf) a tourism feed files beside them.
    if (includeNonMusic && (a.cats || []).length && !(a.cats || []).some((c) => /nightlife|music|concert|dance|comedy|jazz|blues/i.test(c))) continue;
    if (!includeNonMusic && !isMusic(a.act)) continue;
    if (/^\s*(untitled|tba|tbd|private event)\s*$/i.test(a.act || "")) continue;
    if (a.start === 0 && (a.end == null || a.end >= 23.5)) continue;   // all-day listing (a festival), not a set   // placeholder listing, no act
    const wh = hostOf(a.website), an = normName(a.venue);
    const social = /(^|\.)(instagram|facebook|linktr|eventbrite|yelp|google|tiktok|x|twitter)\.(com|ee)$/.test(wh);
    // "Royal Cuckoo Organ Lounge" ~ registry "The Royal Cuckoo": name prefix match (>= 6 chars).
    const host = (wh && !social && reg[wh] ? wh : null) || regByName[an] ||
      Object.entries(regByName).find(([n]) => n.length >= 6 && an.length >= 6 && (an.startsWith(n) || n.startsWith(an)))?.[1] || null;
    const entry = host ? reg[host] : null;
    // A region-wide listing ("Lake Tahoe CA & NV") has no town: count it in the
    // feed's home town so a city/preset filter keeps it.
    const city = entry ? entry.city : slugCity(a.city || AGG_HOME[agg] || "");
    if (targetCities.size && !targetCities.has(String(city).toLowerCase())) continue;
    if (targetHoods.size && !(entry && targetHoods.has(String(entry.hood || "").toLowerCase()))) continue;
    if (entry && entry.active === false) continue;
    const near = playing.filter((e) => (host ? e.host === host : normName(e.name) === normName(a.venue)) &&
      (a.start == null || e.start == null || Math.abs(e.start - a.start) <= 1.5));
    const vague = near.find((e) => /varies|tba|tbd|see calendar/i.test(e.act || ""));
    if (vague) { vague.act = a.act; vague.note = `act via ${label}`; continue; }
    if (near.length) continue;
    if (typeof a.lat !== "number") { const vg = venueGeo(a.venue); if (vg) { a.lat = vg.lat; a.lon = vg.lon; } }
    const ev = { host: host || "lead:" + normName(a.venue), name: entry ? entry.name : a.venue, city, hood: entry && entry.hood,
      act: a.act, genre: `via ${label}`, start: a.start, end: a.end, price: a.price, url: a.url, lead: agg, registered: !!host,
      // Unregistered venue: the aggregator's own venue geo pins it (map item marked verified:false).
      lat: entry && entry.geo_verified === true ? entry.lat : (typeof a.lat === "number" ? a.lat : undefined),
      lon: entry && entry.geo_verified === true ? entry.lon : (typeof a.lon === "number" ? a.lon : undefined),
      geo_verified: !!(entry && entry.geo_verified === true), geo_agg: !(entry && entry.geo_verified === true) && typeof a.lat === "number" };
    if (entry && entry.url) ev.srcUrl = entry.url;
    playing.push(ev); leads.push(ev);
  }
}
playing.sort((a, b) => regionRank(a) - regionRank(b) || (a.start ?? 99) - (b.start ?? 99) || placeKey(a).localeCompare(placeKey(b)));

// --now: only what's still on (today, by the device clock in Pacific time):
// drop sets that already ended. After midnight the night runs on (hours 24+).
if (args.includes("--now")) {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date());
  const g = (t) => p.find((x) => x.type === t).value;
  const today = `${g("year")}-${g("month")}-${g("day")}`;
  let nowH = Number(g("hour")) % 24 + Number(g("minute")) / 60;
  if (today !== date) nowH += 24;   // the date asked for is yesterday: its night is still going
  for (let i = playing.length - 1; i >= 0; i--) {
    const e = playing[i], s0 = e.start ?? 20;
    let end = e.end ?? s0 + 2; if (end < s0) end += 24;
    if (end <= nowH) playing.splice(i, 1);
  }
}
console.log(`# ${date} (${dow}) — ${playing.length} events from cache`);
for (const e of playing)
  console.log(`  ${String(e.start ?? "?").padStart(5)} ${e.name.slice(0, 24).padEnd(24)} ${(e.act || "").slice(0, 30)}`);
console.log(`\n# FETCH QUEUE (${fetchQueue.length}) — probable-active first`);
for (const [prio, host, name, why] of fetchQueue.slice(0, 40))
  console.log(`  p${prio} ${host.padEnd(32)} ${why}  (${name.slice(0, 28)})`);
if (leads.length) {
  console.log(`\n# AGGREGATOR LEADS (${leads.length}) — missed by venue feeds; verify on own site, then backfill or register`);
  for (const e of leads) console.log(`  ${String(e.start ?? "?").padStart(5)} ${e.registered ? "         " : "UNREGIST "}${e.name.slice(0, 26).padEnd(26)} ${e.act.slice(0, 34)}`);
}

if (doWrite && combo) {
  const outdir = path.join(ROOT, "vibe/data/summary", date, combo);
  fs.mkdirSync(outdir, { recursive: true });
  // Lane-pack so the timeline uses fewer, wider columns. Two steps:
  //  1. coalesce each venue's non-overlapping events into blocks (Saloon matinee +
  //     night share a block), but split a venue if its cached sets overlap.
  //  2. interval-partition the venue-blocks into lanes: two blocks share a column only
  //     if their time spans don't intersect (a late/early outlier fills an evening gap).
  const packGroup = (groupEvents) => {
    const byHost = {};
    for (const e of groupEvents) (byHost[e.host] = byHost[e.host] || []).push(e);
    const blocks = [];
    for (const evs of Object.values(byHost)) {
    evs.sort((a, b) => evStart(a) - evStart(b));
    const hostBlocks = [];
    for (const e of evs) {
      const b = hostBlocks.find((candidate) => candidate.end <= evStart(e));
      if (b) { b.events.push(e); b.end = Math.max(b.end, evEnd(e)); }
      else hostBlocks.push({ events: [e], start: evStart(e), end: evEnd(e) });
    }
    blocks.push(...hostBlocks);
    }
    blocks.sort((a, b) => placeKey(a.events[0]).localeCompare(placeKey(b.events[0])) || a.start - b.start);
    const lanes = [];
    for (const b of blocks) {
      const lane = lanes.find((l) => l.end <= b.start);   // first column this block fits under
      if (lane) { lane.events.push(...b.events); lane.end = b.end; }
      else lanes.push({ events: [...b.events], end: b.end });
    }
    return lanes;
  };
  const lanes = [];
  for (const rank of [0, 1, 2]) {
    const group = playing.filter((e) => regionRank(e) === rank);
    lanes.push(...packGroup(group));
  }
  const tracks = lanes.map((l) => ({
    name: l.events[0].host,
    events: l.events.map(scheduleEvent),
  }));
  const placeBits = (preset && !cityOpt ? [preset, ...targetHoods] : [...targetCities, ...targetHoods]).filter(Boolean);
  const placeSubtitle = placeBits.length ? `${date} · ${placeBits.join("+")}` : date;
  const titleTopic = includeNonMusic ? "Nightlife" : "Live music";
  const sched = { title: `${titleTopic} · ${dow[0].toUpperCase() + dow.slice(1)}`, subtitle: placeSubtitle, start: 16, end: 26, packed: true, tracks };
  fs.writeFileSync(path.join(outdir, "schedule.json"), JSON.stringify(sched, null, 2) + "\n");
  // One pin per venue; its label lists every set as "8–11p Act", one per line
  // (app.map wraps each line). Aggregator titles repeat the venue ("Live Music
  // at McP's Taphouse Tahoe"): the "at <venue>" tail is dropped.
  const fmtRange = (e) => {
    let end = evEnd(e);
    if (end % 24 >= 23.9) end = Math.ceil(end);   // "11:59p" listings end at midnight
    const a = fmtHour(evStart(e)), b = fmtHour(end >= 24 ? end - 24 : end);
    return a.slice(-1) === b.slice(-1) ? `${a.slice(0, -1)}–${b}` : `${a}–${b}`;
  };
  const shortAct = (e) => {
    // A listing whose "act" is just the room's own name (Peek Nightclub's nightly entry).
    if (normName(e.act || "") === normName(e.name || "")) return /night ?club|club/i.test(e.name) ? "Club night" : "Open";
    let a = decodeEntities(e.act || "").replace(/\s+(at|@)\s+.*$/i, "").trim();
    return a || decodeEntities(e.act || "");
  };
  const pinByHost = new Map();
  for (const e of [...playing].sort((x, y) => evStart(x) - evStart(y))) {
    if (!(e.geo_verified || e.geo_agg) || typeof e.lat !== "number" || typeof e.lon !== "number") continue;
    const line = `${fmtRange(e)} ${shortAct(e)}`.trim();
    const pin = pinByHost.get(e.host);
    if (pin) { if (!pin.label.split("\n").includes(line)) pin.label += "\n" + line; continue; }
    pinByHost.set(e.host, {
      name: decodeEntities(e.name),
      lat: e.lat,
      lon: e.lon,
      label: line,
      star: !!e.star,
      src: e.host,
      verified: !!e.geo_verified
    });
  }
  // Rooms in one building share a point (Tessie's and the piano bar are both
  // Caesars Republic, 18 US-50): stacked pins hide each other's labels, so
  // merge them into one pin named for the building, one line per room's sets.
  const byPoint = new Map();
  for (const pin of pinByHost.values()) {
    const k = pin.lat.toFixed(4) + "," + pin.lon.toFixed(4);
    (byPoint.get(k) || byPoint.set(k, []).get(k)).push(pin);
  }
  const merged = [];
  for (const group of byPoint.values()) {
    if (group.length === 1) { merged.push(group[0]); continue; }
    const names = group.map((g) => g.name);
    // The building: a name the others are "inside"/"at", else the shortest.
    const host = names.map((n) => (n.match(/\b(?:inside|at)\s+(.+)$/i) || [])[1]).find(Boolean);
    const short = (n) => n.replace(/\s+(?:inside|at)\s+.+$/i, "").replace(/\s*\(.*\)\s*$/, "").trim();
    const building = host ? short(host) : names.slice().sort((a, b) => a.length - b.length)[0];
    merged.push({ ...group[0], name: building,
      // The building's own listing needs no room prefix.
      label: group.map((g) => g.label.split("\n").map((l) => short(g.name).startsWith(building) ? l : `${short(g.name)}: ${l}`).join("\n")).join("\n"),
      star: group.some((g) => g.star) });
  }
  pinByHost.clear();
  merged.forEach((m, i) => pinByHost.set("pin" + i, m));
  if (pinByHost.size) {
    const items = [...pinByHost.values()];
    fs.writeFileSync(path.join(outdir, "map.json"), JSON.stringify({
      title: sched.title,
      subtitle: sched.subtitle,
      items,
      pins: items.map(({ name, lat, lon, label, star }) => ({ name, lat, lon, label, star }))
    }, null, 2) + "\n");
  }
  console.log(`\nwrote ${outdir}/schedule.json (${tracks.length} tracks)`);
  if (pinByHost.size) console.log(`wrote ${outdir}/map.json (${pinByHost.size} pins)`);
}
