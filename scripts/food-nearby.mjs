#!/usr/bin/env node
// Build a "where to eat now" summary from keyless OSM/Overpass nearby places.
//
// Writes the same two-tier data shape as the live-music pipeline:
//   sources/<date>/<city>/<hood>/overpass-api.de/amenity-food-nearby.json
//   summary/<date>/<slug>/{meta,food,map}.json
//
// OSM opening_hours are useful hints, not verified restaurant hours. The output
// marks items verified:false so an agent can web/call-verify finalists before
// quoting exact hours.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = "/storage/emulated/0/berry-os";
const DATA = path.join(ROOT, "vibe/data");
const UA = "VibeOS-food-nearby/1.0 (keyless local planning)";

const FOOD_AMENITIES = [
  "restaurant",
  "fast_food",
  "cafe",
  "food_court",
  "pub",
  "bar",
  "biergarten",
  "ice_cream"
];
const DOW = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

function usage() {
  console.error(`usage: food-nearby.mjs [--lat N --lon N] [--date YYYY-MM-DD] [--radius M] [--city slug] [--hood slug] [--slug slug] [--limit N] [--write]

Defaults:
  lat/lon  from node scripts/vibe-data location get
  date     local date
  radius   900
  city     san-francisco
  hood     union-square
  slug     <hood>__food-now

Examples:
  node scripts/food-nearby.mjs --write
  node scripts/food-nearby.mjs --lat 37.7879 --lon -122.4054 --hood union-square --write`);
}

function opt(args, name, d = null) {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? true) : d;
}
function flag(args, name) { return args.includes(name); }
function mkdirp(p) { fs.mkdirSync(p, { recursive: true }); }
function writeJson(p, v) {
  mkdirp(path.dirname(p));
  fs.writeFileSync(p, JSON.stringify(v, null, 2) + "\n");
}
function slugify(s, allowDims = false) {
  return String(s || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(allowDims ? /[^a-z0-9_]+/g : /[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-") || "_";
}
function localDate() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
function isoNow() { return new Date().toISOString(); }
function miles(m) { return m / 1609.344; }
function distanceMeters(aLat, aLon, bLat, bLon) {
  const R = 6371000;
  const toRad = (x) => x * Math.PI / 180;
  const p1 = toRad(aLat), p2 = toRad(bLat), dp = toRad(bLat - aLat), dl = toRad(bLon - aLon);
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
function getLocation() {
  const p = spawnSync(process.execPath, ["scripts/vibe-data", "--timeout", "10", "location", "get"], {
    cwd: ROOT,
    encoding: "utf8"
  });
  if (p.status !== 0) throw new Error((p.stderr || p.stdout || "location provider failed").trim());
  const loc = JSON.parse(p.stdout);
  return {
    lat: Number(loc.lat),
    lon: Number(loc.lng ?? loc.lon),
    accuracy: loc.acc,
    provider: loc.provider,
    src: loc.src,
    time: loc.time ? new Date(Number(loc.time)).toISOString() : null,
    age: loc.age
  };
}
function compactTags(tags = {}) {
  const keep = [
    "amenity", "name", "cuisine", "opening_hours", "addr:housenumber", "addr:street",
    "addr:city", "phone", "website", "contact:website", "takeaway", "delivery",
    "outdoor_seating", "wheelchair", "diet:vegetarian", "diet:vegan"
  ];
  const out = {};
  for (const k of keep) if (tags[k] != null && tags[k] !== "") out[k] = tags[k];
  return out;
}
// The main Overpass server sheds load with 502/429 at busy hours: try mirrors.
const OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter",
                  "https://overpass.private.coffee/api/interpreter"];
async function queryOverpass(lat, lon, radius) {
  let err;
  for (const url of OVERPASS) {
    try { return await queryOverpassAt(url, lat, lon, radius); } catch (e) { err = e; }
  }
  throw err;
}
function queryOverpassAt(url, lat, lon, radius) {
  const filters = AMENITIES.map((a) => `node["amenity"="${a}"](around:${radius},${lat},${lon});way["amenity"="${a}"](around:${radius},${lat},${lon});`).join("");
  const q = `[out:json][timeout:25];(${filters});out center tags;`;
  return fetch(url, {
    method: "POST",
    headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
    body: new URLSearchParams({ data: q })
  }).then(async (res) => {
    const text = await res.text();
    if (!res.ok) throw new Error(`Overpass ${res.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text);
  });
}
function addr(tags) {
  const num = tags["addr:housenumber"], street = tags["addr:street"];
  return [num, street].filter(Boolean).join(" ") || "";
}
function kind(tags) {
  const cuisine = tags.cuisine ? String(tags.cuisine).split(";").slice(0, 2).join("/") : "";
  if (cuisine) return cuisine;
  return (tags.amenity || "food").replace(/_/g, " ");
}
function hmToMin(s) {
  const m = String(s || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}
function dayMatches(expr, dow) {
  expr = String(expr || "").trim();
  if (!expr) return true;
  if (expr === "Mo-Su") return true;
  const parts = expr.split(",");
  for (const part of parts) {
    const p = part.trim();
    if (p === dow) return true;
    const r = p.match(/^(Mo|Tu|We|Th|Fr|Sa|Su)-(Mo|Tu|We|Th|Fr|Sa|Su)$/);
    if (r) {
      const a = DOW.indexOf(r[1]), b = DOW.indexOf(r[2]), d = DOW.indexOf(dow);
      if (a <= b ? d >= a && d <= b : d >= a || d <= b) return true;
    }
  }
  return false;
}
function openState(openingHours) {
  if (!openingHours) return { state: "unknown", hint: "" };
  const now = new Date();
  const dow = DOW[now.getDay()];
  const s = String(openingHours);
  if (/24\/7/.test(s)) return { state: "open", hint: "24/7" };
  const nowMin = now.getHours() * 60 + now.getMinutes();
  let sawToday = false;
  for (const rawRule of s.split(";")) {
    const rule = rawRule.trim();
    if (!rule) continue;
    const m = rule.match(/^((?:Mo|Tu|We|Th|Fr|Sa|Su)(?:[-,](?:Mo|Tu|We|Th|Fr|Sa|Su))*)\s+(.+)$/);
    const days = m ? m[1] : "";
    const times = m ? m[2] : rule;
    if (days && !dayMatches(days, dow)) continue;
    sawToday = true;
    for (const tr of times.split(",")) {
      const tm = tr.trim().match(/(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})/);
      if (!tm) continue;
      const start = hmToMin(tm[1]), endRaw = hmToMin(tm[2]);
      if (start == null || endRaw == null) continue;
      const end = endRaw <= start ? endRaw + 1440 : endRaw;
      const n = nowMin < start && endRaw <= start ? nowMin + 1440 : nowMin;
      if (n >= start && n <= end) return { state: "open", hint: rule };
    }
  }
  if (sawToday) return { state: "closed", hint: s.split(";")[0].trim() };
  const dayRe = new RegExp(`(?:^|;)\\s*(?:${dow}|Mo-Su|Mo-Fr|Sa-Su|Fr-Sa|Th-Su)[^;]*`, "i");
  const m = s.match(dayRe);
  return { state: "unknown", hint: m ? m[0].replace(/^;\s*/, "").trim() : s.split(";")[0].trim() };
}
function scoreItem(item) {
  let s = 1000 - item.distance_m;
  if (item.open_now === true) s += 450;
  else if (item.open_now === false) s -= 600;
  else if (item.open_hint) s += 40;
  if (item.website) s += 80;
  if (item.phone) s += 35;
  if (item.amenity === "restaurant") s += 60;
  if (item.amenity === "fast_food") s += 15;
  if (item.name.length < 3) s -= 1000;
  return s;
}
function toItem(el, origin) {
  const tags = el.tags || {};
  const lat = Number(el.lat ?? el.center?.lat);
  const lon = Number(el.lon ?? el.center?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !tags.name) return null;
  const d = Math.round(distanceMeters(origin.lat, origin.lon, lat, lon));
  const website = tags.website || tags["contact:website"] || "";
  const oh = openState(tags.opening_hours);
  return {
    name: tags.name,
    kind: kind(tags),
    amenity: tags.amenity || "",
    addr: addr(tags),
    distance_m: d,
    walk: `${Math.max(1, Math.round(d / 80))} min`,
    hours: tags.opening_hours || "",
    open_hint: oh.hint || "",
    open_now: oh.state === "open" ? true : (oh.state === "closed" ? false : null),
    phone: tags.phone || "",
    website,
    lat,
    lon,
    star: false,
    verified: false,
    src: `overpass-api.de/${el.type}/${el.id}`
  };
}
function dedupe(items) {
  const byKey = new Map();
  for (const it of items) {
    const key = `${it.name.toLowerCase()}|${Math.round(it.lat * 10000)}|${Math.round(it.lon * 10000)}`;
    const old = byKey.get(key);
    if (!old || scoreItem(it) > scoreItem(old)) byKey.set(key, it);
  }
  return [...byKey.values()];
}

const args = process.argv.slice(2);
if (flag(args, "--help") || flag(args, "-h")) { usage(); process.exit(0); }

const date = String(opt(args, "--date", localDate()));
const radius = Number(opt(args, "--radius", 900));
const limit = Number(opt(args, "--limit", 18));
const city = slugify(opt(args, "--city", "san-francisco"));
const hood = slugify(opt(args, "--hood", "union-square"));
const slug = slugify(opt(args, "--slug", `${hood}__food-now`), true);
const doWrite = flag(args, "--write");
// --amenities bar,pub,nightclub: a drinks list instead of food; --title names it.
const AMENITIES = opt(args, "--amenities", null) ? String(opt(args, "--amenities")).split(",").map((s) => s.trim()).filter(Boolean) : FOOD_AMENITIES;
const titleOpt = opt(args, "--title", null);
// --overlay f.json: facts an agent verified on the web for named places
// ({"<name>": {hours, note, star, open_now, website}}), merged over OSM's.
// Keep the overlay under sources/ so the check is part of the capture.
const overlayPath = opt(args, "--overlay", null);
const overlay = overlayPath ? JSON.parse(fs.readFileSync(path.resolve(ROOT, overlayPath), "utf8")) : {};
const ovKey = (n) => String(n || "").toLowerCase().replace(/^the\s+/, "").replace(/[^a-z0-9]+/g, "");
const OVERLAY = {};
for (const [k, v] of Object.entries(overlay)) OVERLAY[ovKey(k)] = v;

let origin;
const latOpt = opt(args, "--lat", null), lonOpt = opt(args, "--lon", opt(args, "--lng", null));
if (latOpt != null && lonOpt != null) {
  origin = { lat: Number(latOpt), lon: Number(lonOpt), src: "cli", provider: "manual", accuracy: null, time: isoNow() };
} else {
  origin = getLocation();
}
if (!Number.isFinite(origin.lat) || !Number.isFinite(origin.lon)) throw new Error("missing usable lat/lon");

const raw = await queryOverpass(origin.lat, origin.lon, radius);
const fetched = isoNow();
raw.fetched = fetched;
raw.query = { lat: origin.lat, lon: origin.lon, radius, amenities: AMENITIES };

let items = dedupe((raw.elements || []).map((el) => toItem(el, origin)).filter(Boolean));
// Overlay places OSM doesn't have (Whiskey Dick's, Rojo's): added when the
// overlay gives a point.
const have = new Set(items.map((it) => ovKey(it.name)));
for (const [name, ov] of Object.entries(overlay)) {
  if (have.has(ovKey(name)) || typeof ov.lat !== "number" || typeof ov.lon !== "number") continue;
  const d = distanceMeters(origin.lat, origin.lon, ov.lat, ov.lon);
  items.push({ name, kind: ov.kind || "bar", amenity: ov.amenity || "bar", addr: ov.addr || "", distance_m: Math.round(d),
    walk: Math.max(1, Math.round(d / 80)) + " min", lat: ov.lat, lon: ov.lon, src: ov.src || "web" });
}
for (const it of items) {
  const ov = OVERLAY[ovKey(it.name)];
  if (!ov) continue;
  for (const k of ["hours", "note", "open_now", "website", "kind"]) if (ov[k] != null) it[k] = ov[k];
  if (ov.hours) it.open_hint = ov.hours;
  it.verified = true;
  it.verified_src = ov.src || "web";
  it._pin = !!ov.star;
}
items.sort((a, b) => ((b._pin ? 1 : 0) - (a._pin ? 1 : 0)) || ((b.verified ? 1 : 0) - (a.verified ? 1 : 0)) ||
  scoreItem(b) - scoreItem(a) || a.distance_m - b.distance_m);
items = items.slice(0, limit);
if (Object.keys(OVERLAY).length) {
  for (const it of items) { if (it._pin) it.star = true; }
} else for (let i = 0; i < Math.min(3, items.length); i++) items[i].star = true;
for (const it of items) delete it._pin;

const titleHood = hood === "_" ? city : hood.split("-").map((s) => s[0]?.toUpperCase() + s.slice(1)).join(" ");
const food = {
  title: titleOpt || `Eat now - ${titleHood}`,
  subtitle: `${Math.round(radius)}m radius - OSM discovery`,
  origin: { lat: origin.lat, lon: origin.lon },
  items
};
const map = {
  title: food.title,
  subtitle: food.subtitle,
  center: { lat: origin.lat, lon: origin.lon },
  items: items.map((it) => ({
    name: it.name,
    lat: it.lat,
    lon: it.lon,
    label: [it.kind, it.walk].filter(Boolean).join(" - "),
    star: it.star,
    src: it.src,
    verified: !!it.verified
  }))
};
const meta = {
  title: food.title,
  date,
  query: "what to eat near current location",
  formulated: `${date} food near ${hood}, ${city}`,
  dims: { date, city, hoods: hood === "_" ? [] : [hood], topic: "food-now", audience: null },
  places: [city, hood].filter((v) => v && v !== "_"),
  topic: "food-now",
  origin: {
    lat: origin.lat,
    lon: origin.lon,
    src: origin.src === "cli" ? "cli" : `location-provider/${origin.src || origin.provider || "unknown"}`,
    provider: origin.provider || null,
    accuracy: origin.accuracy ?? null,
    time: origin.time || null,
    age_ms: origin.age ?? null,
    note: origin.src === "cli" ? "manual lat/lon" : "last-known fix from scripts/vibe-data location get"
  },
  sources: [`sources/${date}/${city}/${hood}/overpass-api.de/amenity-food-nearby.json`],
  generated: fetched,
  notes: "Food discovery uses OSM/Overpass for nearby candidates. OSM opening_hours are not treated as verified; web/call-check finalists before quoting exact hours."
};

console.log(`# ${food.title} (${items.length})`);
for (const it of items) {
  const hint = it.open_hint ? `; ${it.open_hint}` : "";
  console.log(`  ${it.star ? "*" : " "} ${it.name} - ${it.kind}, ${it.walk}${hint}`);
}

if (doWrite) {
  const sourcePath = path.join(DATA, "sources", date, city, hood, "overpass-api.de", "amenity-food-nearby.json");
  const outdir = path.join(DATA, "summary", date, slug);
  writeJson(sourcePath, raw);
  writeJson(path.join(outdir, "meta.json"), meta);
  writeJson(path.join(outdir, "food.json"), food);
  writeJson(path.join(outdir, "map.json"), map);
  console.log(`\nwrote ${path.relative(ROOT, outdir)}/{meta,food,map}.json`);
}
