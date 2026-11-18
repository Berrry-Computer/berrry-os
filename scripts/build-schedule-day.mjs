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
const REG = path.join(ROOT, "docs/source-registry/venue");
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
const NONMUSIC = /\b(pilates|yoga|aikido|zumba|tai ?chi|meditation|spin class|class|lesson|workshop|seminar|lecture|\bcamp\b|trivia|bingo|quiz night|(?<!live[- ]band )karaoke|happy hour|brunch|farmers?.market|wine tasting|tasting room|watch party|watch [a-z. ]+ vs|big screen|viewing party|world cup|\bvs\.?\b|screening|\bfilm\b|movie|book club|story ?time|meeting|comedy|stand[- ]?up|taco tuesday|game night|mah ?jong|singo|milonga|tango|line danc(e|ing)|plant swap|paint|kids|toddler|worship|sunday service|networking|private event|industry night|case of the mondays|\bgala\b|fundraiser gala|author (talk|event)|speaker series|redesigning the stories|the musical|\bbroadway\b|\bimprov\b|youth theat|children'?s theat|\bPYTC\b)\b/i;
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
  return !NONMUSIC.test(a);
}
// Decode HTML entities so cached acts (e.g. "Vito &amp; Friends") render clean.
function decodeEntities(s) {
  return String(s == null ? "" : s)
    .replace(/&amp;/g, "&").replace(/&#0?39;|&rsquo;|&#8217;|&apos;/g, "'").replace(/&quot;|&#0?34;/g, '"')
    .replace(/&#8211;|&ndash;/g, "–").replace(/&#8212;|&mdash;/g, "—").replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#0?(\d+);/g, (_, n) => String.fromCharCode(+n));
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
    url: e.url || undefined,
    doors: Number.isFinite(Number(e.doors)) ? fmtHour(e.doors) : undefined,
    priceAge: priceAge(e),
    desc: shortDesc(e.desc || "")
  };
}
function regionRank(e) {
  const city = String(e.city || "").toLowerCase();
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
  for (const w of cache.weekly || [])
    if ((w.days || []).includes(dow) && (includeNonMusic || isMusic(w.act, w.cat)))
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
  "east-bay": [
    "alameda", "albany", "antioch", "berkeley", "concord", "danville",
    "dublin", "el-cerrito", "emeryville", "fremont", "hayward",
    "livermore", "martinez", "oakland", "pleasant-hill", "pleasanton",
    "richmond", "san-leandro", "union-city", "walnut-creek"
  ],
};
const preset = opt("--preset", null);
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
        ...ev
      });
    }
  }
  else if (prio < 9) fetchQueue.push([prio, host, name, c ? "stale" : "missing"]);
}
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

console.log(`# ${date} (${dow}) — ${playing.length} events from cache`);
for (const e of playing)
  console.log(`  ${String(e.start ?? "?").padStart(5)} ${e.name.slice(0, 24).padEnd(24)} ${(e.act || "").slice(0, 30)}`);
console.log(`\n# FETCH QUEUE (${fetchQueue.length}) — probable-active first`);
for (const [prio, host, name, why] of fetchQueue.slice(0, 40))
  console.log(`  p${prio} ${host.padEnd(32)} ${why}  (${name.slice(0, 28)})`);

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
  const placeBits = [...targetCities, ...targetHoods].filter(Boolean);
  const placeSubtitle = placeBits.length ? `${date} · ${placeBits.join("+")}` : date;
  const titleTopic = includeNonMusic ? "Nightlife" : "Live music";
  const sched = { title: `${titleTopic} · ${dow[0].toUpperCase() + dow.slice(1)}`, subtitle: placeSubtitle, start: 16, end: 26, packed: true, tracks };
  fs.writeFileSync(path.join(outdir, "schedule.json"), JSON.stringify(sched, null, 2) + "\n");
  const pinByHost = new Map();
  for (const e of playing) {
    if (!e.geo_verified || typeof e.lat !== "number" || typeof e.lon !== "number" || pinByHost.has(e.host)) continue;
    pinByHost.set(e.host, {
      name: decodeEntities(e.name),
      lat: e.lat,
      lon: e.lon,
      label: `${fmtHour(e.start)} ${decodeEntities(e.act || "")}`.trim(),
      star: !!e.star,
      src: e.host,
      verified: true
    });
  }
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
