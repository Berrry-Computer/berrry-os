#!/usr/bin/env node
// Coordinates for venues only aggregators know (no registry entry to hold a
// geo_verified point): casino rooms, coffee bars, a stage in a plaza. Reads the
// aggregator month caches, geocodes each venue that has no point yet, and keeps
// the result in docs/source-registry/venue-geo.json keyed by normalised venue
// name. build-schedule-day pins a lead from there when the feed gave no geo.
//
// Lookup order per venue (first hit wins):
//   1. Nominatim on the feed's street address + town ("15 Hwy 50" -> "15 US-50")
//   2. Overpass: a named OSM feature matching the venue name near the town
//   3. Nominatim on "<venue name>, <town>"
// A room "inside"/"at" a bigger place ("Peek Nightclub inside Harrah's") also
// tries the host place's name. Misses are recorded (null) so reruns skip them;
// --retry re-attempts misses.
//
//   venue-geo.mjs 2026-11                 # all aggregators, that month
//   venue-geo.mjs 2026-11 --agg tahoemusic.live --retry
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = "/storage/emulated/0/berry-os";
const AGG = path.join(ROOT, "vibe/data/sources/aggregator");
const OUT = path.join(ROOT, "docs/source-registry/venue-geo.json");
const UA = "BerrryOS-venue-geo/1.0";

const args = process.argv.slice(2);
const month = args.find((a) => /^\d{4}-\d{2}$/.test(a)) || new Date().toISOString().slice(0, 7);
const only = args.includes("--agg") ? args[args.indexOf("--agg") + 1] : null;
const retry = args.includes("--retry");

const decode = (s) => String(s || "").replace(/&#0?39;|&#8217;|&rsquo;/g, "'").replace(/&amp;/g, "&").replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)));
export const normName = (n) => decode(n).toLowerCase().replace(/^the\s+/, "").replace(/[^a-z0-9]+/g, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function getJson(url, body) {
  const a = ["-s", "--max-time", "60", "-A", UA];
  if (body) a.push("--data-urlencode", "data=" + body);
  a.push(url);
  const r = spawnSync("curl", a, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  try { return JSON.parse(r.stdout); } catch { return null; }
}
async function nominatim(q) {
  await sleep(1100);   // Nominatim policy: 1 req/s
  const j = getJson("https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=us&q=" + encodeURIComponent(q));
  const h = j && j[0];
  return h ? { lat: Number(h.lat), lon: Number(h.lon), match: String(h.display_name).slice(0, 90) } : null;
}
// A named OSM feature near the town's centre whose name contains the venue name.
async function overpassName(name, town) {
  const t = await nominatim(town);
  if (!t) return null;
  const key = decode(name).replace(/["\\]/g, "").replace(/\s+(co\.?|company|inc\.?)$/i, "").trim();
  if (key.length < 4) return null;
  const q = `[out:json][timeout:40];nwr["name"~"${key.replace(/[.*+?^${}()|[\]]/g, "\\$&")}",i](around:6000,${t.lat},${t.lon});out center 1;`;
  const j = getJson("https://overpass-api.de/api/interpreter", q);
  const e = j && j.elements && j.elements[0];
  if (!e) return null;
  const lat = e.lat ?? (e.center && e.center.lat), lon = e.lon ?? (e.center && e.center.lon);
  return lat != null ? { lat, lon, match: "osm " + e.type + "/" + e.id + " " + (e.tags && e.tags.name || "") } : null;
}
const fixAddr = (a) => String(a || "").replace(/\b(?:Hwy|Highway|US Hwy|U\.S\. Hwy)\.?\s*50\b/i, "US-50").replace(/\bState Route NV-?28\b/i, "NV-28").replace(/,\s*,/g, ",").trim();
const townOf = (c) => String(c || "").replace(/,\s*$/, "").trim();

async function locate(v) {
  const town = townOf(v.city);
  const tries = [];
  if (v.address && /\d/.test(v.address)) tries.push(["addr", () => nominatim(`${fixAddr(v.address)}, ${town}`)]);
  if (town) tries.push(["osm", () => overpassName(v.venue, town)]);
  const host = decode(v.venue).match(/\b(?:inside|at)\s+(.+)$/i);
  if (host && town) tries.push(["host", () => overpassName(host[1], town)]);
  if (town) tries.push(["name", () => nominatim(`${decode(v.venue)}, ${town}`)]);
  for (const [how, fn] of tries) {
    const g = await fn();
    if (g) return { ...g, how };
  }
  return null;
}

const db = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")) : {};
const venues = new Map();
for (const a of fs.existsSync(AGG) ? fs.readdirSync(AGG) : []) {
  if (only && a !== only) continue;
  const f = path.join(AGG, a, month + ".json");
  if (!fs.existsSync(f)) continue;
  for (const e of JSON.parse(fs.readFileSync(f, "utf8")).events || []) {
    if (!e.venue || typeof e.lat === "number") continue;
    const k = normName(e.venue);
    if (k.length < 3) continue;
    const cur = venues.get(k);
    if (!cur || (!cur.address && e.address)) venues.set(k, { venue: decode(e.venue), address: e.address || "", city: e.city || "", agg: a });
  }
}
let found = 0, missed = 0, skipped = 0;
for (const [k, v] of venues) {
  if (k in db && (db[k] || !retry)) { skipped++; continue; }
  const g = await locate(v);
  db[k] = g ? { name: v.venue, lat: Number(g.lat.toFixed(6)), lon: Number(g.lon.toFixed(6)), address: v.address || undefined, town: townOf(v.city) || undefined,
                how: g.how, match: g.match, src: v.agg, checked: new Date().toISOString().slice(0, 10) } : null;
  if (g) found++; else missed++;
  console.log(`${g ? "+" : "-"} ${v.venue} (${townOf(v.city)})${g ? "  " + g.how + ": " + g.match : ""}`);
}
const sorted = Object.fromEntries(Object.keys(db).sort().map((k) => [k, db[k]]));
fs.writeFileSync(OUT, JSON.stringify(sorted, null, 1) + "\n");
console.log(`venue-geo ${month}: ${found} found, ${missed} missed, ${skipped} cached -> ${path.relative(ROOT, OUT)}`);
