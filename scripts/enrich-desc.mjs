#!/usr/bin/env node
// Fill empty `desc` on a summary schedule.json from each event's own page:
// JSON-LD Event.description > og:description > meta description. Pages are fetched
// once with a desktop-Chrome UA (curl, -L) and cached under sources/_pages/desc/.
//   enrich-desc.mjs vibe/data/summary/<date>/<combo>/schedule.json [--force]
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const ROOT = "/storage/emulated/0/berry-os";
const CACHE = path.join(ROOT, "vibe/data/sources/_pages/desc");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const file = process.argv[2];
const force = process.argv.includes("--force");
if (!file) { console.error("usage: enrich-desc.mjs <schedule.json> [--force]"); process.exit(1); }

function fetchPage(url) {
  fs.mkdirSync(CACHE, { recursive: true });
  const f = path.join(CACHE, crypto.createHash("sha1").update(url).digest("hex") + ".html");
  if (fs.existsSync(f)) return fs.readFileSync(f, "utf8");
  const r = spawnSync("curl", ["-sL", "--max-time", "20", "-A", UA, url], { encoding: "utf8", maxBuffer: 32 << 20 });
  const html = r.status === 0 ? r.stdout : "";
  fs.writeFileSync(f, html);
  return html;
}
const unent = (s) => s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;|&#039;/g, "'").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ");
const clean = (s) => unent(unent(String(s || "")).replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

// Pull the description of the Event that matches `act` from JSON-LD, else page meta.
function extract(html, act) {
  const lds = [...html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)];
  const evs = [];
  const walk = (o) => { if (Array.isArray(o)) o.forEach(walk); else if (o && typeof o === "object") { if (/Event/.test(o["@type"]) && o.description) evs.push(o); Object.values(o).forEach(walk); } };
  for (const m of lds) { try { walk(JSON.parse(m[1])); } catch {} }
  const key = String(act).toLowerCase().split(/[\s:/,]+/).filter((w) => w.length > 3)[0] || "";
  const hit = evs.find((e) => String(e.name || "").toLowerCase().includes(key)) || (evs.length === 1 ? evs[0] : null);
  if (hit) return clean(hit.description);
  const meta = (n) => (html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${n}["'][^>]+content=["']([^"']*)`, "i")) ||
    html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${n}["']`, "i")) || [])[1];
  return clean(meta("og:description") || meta("description") || "");
}
// Site-wide boilerplate ("Buy tickets for upcoming shows at...") is not an event blurb.
const generic = (d) => !d || d.length < 25 || /^(buy|get|find|browse|discover|official|welcome|tickets?|upcoming|calendar)\b|upcoming (shows|events)|cookies|javascript|^events in |^event details about|is a (beloved |live )?(music )?venue|^(established|built|founded) in \d{4}|since its inception|navigation links|advance tickets are available/i.test(d);
const short = (d, n = 320) => d.length <= n ? d : d.slice(0, d.lastIndexOf(" ", n)).replace(/[,;:.\s]+$/, "") + "…";

const s = JSON.parse(fs.readFileSync(file, "utf8"));
let filled = 0, skipped = 0;
// One blurb on two different acts is the venue's page-wide text, not either show's.
const seen = new Map();
for (const t of s.tracks) for (const e of t.events) if (e.url && (!e.desc || force)) {
  const d = extract(fetchPage(e.url), (e.label || "").split("|")[1] || "");
  const acts = seen.get(d) || new Set(); acts.add((e.label || "").split("|")[1]); seen.set(d, acts);
}
const shared = (d) => (seen.get(d) || new Set()).size > 1;
for (const t of s.tracks) for (const e of t.events) {
  if (e.desc && !force) continue;
  if (!e.url) { skipped++; continue; }
  const act = (e.label || "").split("|")[1] || "";
  const d = extract(fetchPage(e.url), act);
  if (generic(d) || shared(d)) { e.desc = ""; skipped++; console.log("  -", act.slice(0, 40), "<-", e.url.slice(0, 60)); continue; }
  e.desc = short(d); filled++;
  console.log("  +", act.slice(0, 40), "=", e.desc.slice(0, 70));
}
fs.writeFileSync(file, JSON.stringify(s, null, 2));
console.log(`filled ${filled}, missing ${skipped}`);
