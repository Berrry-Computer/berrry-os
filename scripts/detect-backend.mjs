#!/usr/bin/env node
// Classify every venue's DATA TYPE once, so the pipeline can parse deterministically
// where possible and reserve the LLM/vision path for genuinely visual sources.
//
// Fetches each venue's event/calendar page ONCE (parallel pool, fail-fast timeout),
// matches ticketing/CMS signatures in the HTML, extracts an account/venue id when the
// vendor exposes one, and classifies into one of:
//   - a machine-readable backend (venuepilot / eventbrite / ticketmaster / dice /
//     seetickets / ticketweb / tixr / axs / etix / ovationtix / tock / wix /
//     the-events-calendar / wordpress / squarespace)  -> non-LLM parser
//   - `direct`  (schema.org ld+json Event in the page)                -> non-LLM parser
//   - `image` / `pdf`                                                 -> LLM/vision read
//   - `auth`    (facebook/instagram-only)                             -> manual/phone
//   - `unknown` (nothing matched; likely JS SPA -> WPE browser)       -> escalate
//
//   detect-backend.mjs                       # classify all, print table + summary
//   detect-backend.mjs --write               # also rewrite registry backend.kind/id/access
//   detect-backend.mjs --changed             # only print venues whose kind would change
//   detect-backend.mjs --host ivyroom.com    # one venue
//   detect-backend.mjs --conc 10 --timeout 8000
//
// Pages are cached to vibe/data/sources/_pages/<host>.{html,json} (gitignored) and
// reused for --max-age N days (default 7); --refresh forces a re-fetch. Re-runs and
// future selector-based parsers read the cached capture instead of the network.
import fs from "node:fs";
import path from "node:path";

const ROOT = "/storage/emulated/0/berry-os";
const REG = path.join(ROOT, "docs/source-registry/venue");
// Raw-page capture cache (gitignored, on-device). Classification + future selector
// parsers read from here instead of re-hitting the network every run. This IS the
// `sources/` raw-capture tier: fetch once, reuse.
const PAGES = path.join(ROOT, "vibe/data/sources/_pages");
const BROWSER = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

function walk(dir, hit) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, hit);
    else hit(p);
  }
}
function loadRegistry() {
  const out = [];
  walk(REG, (p) => { if (path.basename(p) === "source.json") out.push({ file: p, entry: JSON.parse(fs.readFileSync(p, "utf8")) }); });
  return out;
}
async function netGet(url, timeout) {
  try {
    const r = await fetch(url, { headers: BROWSER, redirect: "follow", signal: AbortSignal.timeout(timeout) });
    return { ok: r.ok, status: r.status, url: r.url, text: await r.text() };
  } catch (e) { return { ok: false, status: 0, text: "", err: String(e.message || e) }; }
}
const safe = (h) => h.replace(/[^a-z0-9.-]/gi, "_");
// Read-through page cache: return the on-disk capture when it is younger than
// maxAgeMs, else fetch and persist. `refresh` forces a re-fetch.
async function get(url, host, timeout, maxAgeMs, refresh) {
  fs.mkdirSync(PAGES, { recursive: true });
  const hp = path.join(PAGES, safe(host) + ".html");
  const mp = path.join(PAGES, safe(host) + ".json");
  if (!refresh && fs.existsSync(hp) && fs.existsSync(mp)) {
    const meta = JSON.parse(fs.readFileSync(mp, "utf8"));
    if (Date.now() - Date.parse(meta.fetched) < maxAgeMs)
      return { ok: meta.status >= 200 && meta.status < 400, status: meta.status, url: meta.url, text: fs.readFileSync(hp, "utf8"), cached: true };
  }
  const r = await netGet(url, timeout);
  if (r.text || r.status) {
    fs.writeFileSync(hp, r.text || "");
    fs.writeFileSync(mp, JSON.stringify({ url: r.url || url, status: r.status, fetched: new Date().toISOString(), err: r.err || null }) + "\n");
  }
  return r;
}

// Ordered most-specific first; first hit wins. Each: [kind, test(html)->id|true|false, access].
// `access`: js-api = has a JSON/ticketing API; direct = server-rendered ld+json;
// image/pdf = vision; auth = login-gated.
const first = (re, html) => { const m = html.match(re); return m ? (m[1] || true) : false; };
const SIGS = [
  ["venuepilot", (h) => first(/venuepilot[^]*?account[Ii]ds?["'\s:=\[]+(\d+)/, h) || (/venuepilot/i.test(h) ? true : false), "js-api"],
  ["dice",        (h) => first(/dice\.fm\/(?:partner\/)?venue[\/=]([a-z0-9-]+)/i, h) || (/dice\.fm|api\.dice\.fm/i.test(h) ? true : false), "js-api"],
  ["eventbrite",  (h) => first(/eventbrite\.[a-z.]+\/o(?:rg)?\/[^"'\/]*?(\d{6,})/i, h) || (/eventbrite/i.test(h) ? true : false), "js-api"],
  ["seetickets",  (h) => /seetickets|see\.tickets/i.test(h), "js-api"],
  ["ticketweb",   (h) => /ticketweb/i.test(h), "js-api"],
  ["tixr",        (h) => first(/tixr\.com\/(?:groups\/)?([a-z0-9-]+)/i, h) || (/tixr\.com/i.test(h) ? true : false), "js-api"],
  ["axs",         (h) => /axs\.com/i.test(h), "js-api"],
  ["etix",        (h) => /etix\.com/i.test(h), "js-api"],
  ["ovationtix",  (h) => first(/ovationtix\.com[^"']*?clientId[=:]?(\d+)/i, h) || (/ovationtix/i.test(h) ? true : false), "js-api"],
  ["showare",     (h) => /showare|accesso/i.test(h), "js-api"],
  ["tessitura",   (h) => /tessitura|tnew\b|\/tnew\//i.test(h), "js-api"],
  ["tock",        (h) => /exploretock\.com|\btock\b/i.test(h), "js-api"],
  ["ticketmaster",(h) => (/__NEXT_DATA__/.test(h) && /ticketmaster|livenation/i.test(h)) ? true : false, "js-api"],
  ["livenation",  (h) => /livenation/i.test(h), "js-api"],
  ["wix",         (h) => /wix\.com|wixstatic|wix-events|_api\/wix/i.test(h), "js-api"],
  ["the-events-calendar", (h) => /tribe-events|tribe_events|the-events-calendar|wp-json\/tribe/i.test(h), "js-api"],
  ["bandsintown", (h) => first(/bandsintown\.com\/[a-z]*\/?(\d{5,})/i, h) || (/bandsintown/i.test(h) ? true : false), "js-aggregator"],
  ["songkick",    (h) => /songkick/i.test(h), "js-aggregator"],
  ["squarespace", (h) => /squarespace\.com|static1\.squarespace|sqs-block|Static\.SQUARESPACE/i.test(h), "js-api"],
  // schema.org events rendered into the page -> a plain parser can read it. Ranked
  // ABOVE the generic CMS/visual guesses: real markup beats a hosting hint.
  ["direct",      (h) => /"@type"\s*:\s*"(?:MusicEvent|Event|TheaterEvent)"/i.test(h), "direct"],
  // visual-only schedules -> vision, NOT a parser. STRICT: an actual calendar image
  // asset (wsimg/isteam or a calendar.{png,jpg}), never a bare footer .jpg.
  ["image",       (h) => /wsimg\.com|\.isteam\.|\/calendar[^"']*\.(?:png|jpe?g)/i.test(h), "image"],
  ["pdf",         (h) => /href=["'][^"']*(?:calendar|schedule|events)[^"']*\.pdf/i.test(h), "pdf"],
  // booking only through social -> can't fetch headless. STRICT: a real FB *events*
  // link, not the ubiquitous footer "follow us" icon.
  ["auth",        (h) => /facebook\.com\/events\/\d|facebook\.com\/pg\/[^"']+\/events/i.test(h), "auth"],
  // NOTE: bare "wordpress"/"wp-content" is a HOSTING hint, not an events feed. A WP
  // site with no vendor, no ld+json, no tribe REST is `unknown` (needs a real look),
  // NOT a parseable backend. Do not classify generic WordPress as directly fetchable.
];

function classify(html) {
  for (const [kind, test, access] of SIGS) {
    const r = test(html);
    if (r) return { kind, id: typeof r === "string" ? r : null, access, confidence: typeof r === "string" ? "high" : "med" };
  }
  return { kind: "unknown", id: null, access: "js-aggregator", confidence: "low" };
}

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? (args[i + 1] ?? true) : d; };
const conc = Number(opt("--conc", 10));
const timeout = Number(opt("--timeout", 8000));
const maxAgeMs = Number(opt("--max-age", 7)) * 86400000;   // page-cache TTL in days
const refresh = args.includes("--refresh");                 // force re-fetch all
const doWrite = args.includes("--write");
const onlyChanged = args.includes("--changed");
const hostFilter = opt("--host", null);

let items = loadRegistry().filter(({ entry }) => entry.active !== false);
if (hostFilter) items = items.filter(({ entry }) => entry.host === hostFilter);

const results = [];
let i = 0;
async function worker() {
  while (i < items.length) {
    const it = items[i++];
    const { entry } = it;
    const url = entry.url || ("https://" + entry.host);
    const r = await get(url, entry.host, timeout, maxAgeMs, refresh);
    let det;
    if (!r.text) det = { kind: r.status === 403 || /403|cloudflare/i.test(r.err || "") ? "unknown" : "unknown", id: null, access: "js-aggregator", confidence: "low", note: r.status ? "HTTP " + r.status : (r.err || "no body").slice(0, 24) };
    else det = classify(r.text);
    const cur = (entry.backend || {}).kind || (entry.access === "direct" ? "direct" : entry.access) || "unknown";
    results.push({ it, host: entry.host, name: entry.name, cur, det, cached: !!r.cached });
  }
}
await Promise.all(Array.from({ length: conc }, worker));

results.sort((a, b) => a.host.localeCompare(b.host));
const changed = results.filter((r) => r.det.kind !== "unknown" && r.det.kind !== r.cur);
const show = onlyChanged ? changed : results;
console.log("HOST                             CURRENT        -> DETECTED       id/conf");
for (const r of show) {
  const arrow = r.det.kind !== r.cur ? "=>" : "  ";
  console.log(`${r.host.padEnd(32)} ${String(r.cur).padEnd(14)} ${arrow} ${String(r.det.kind).padEnd(14)} ${r.det.id ? r.det.id + " " : ""}${r.det.confidence}${r.det.note ? " [" + r.det.note + "]" : ""}`);
}

// summary by detected kind
const tally = {};
for (const r of results) tally[r.det.kind] = (tally[r.det.kind] || 0) + 1;
const nCached = results.filter((r) => r.cached).length;
console.log(`\n# detected data types (${results.length} venues, ${nCached} from page cache)`);
for (const [k, n] of Object.entries(tally).sort((a, b) => b[1] - a[1])) {
  const lane = ["image", "pdf"].includes(k) ? "LLM/vision" : k === "auth" ? "manual" : k === "unknown" ? "WPE browser / escalate" : "non-LLM parser";
  console.log(`  ${String(n).padStart(3)}  ${k.padEnd(20)} ${lane}`);
}
console.log(`\n${changed.length} venues would change kind` + (doWrite ? " (writing)" : " (run --write to apply)"));

if (doWrite) {
  // Only high-confidence (an id was extracted) is trustworthy enough to overwrite a
  // curated registry entry. Medium hits (domain/keyword match, no id) are guesses —
  // a footer link to a vendor doesn't prove events flow through it. Use --force-med
  // to apply those too, after eyeballing --changed.
  const forceMed = args.includes("--force-med");
  const writable = changed.filter((r) => forceMed || r.det.confidence === "high");
  let wrote = 0;
  for (const r of writable) {
    const { it, det } = r;
    const e = it.entry;
    e.backend = e.backend || {};
    e.backend.kind = det.kind;
    if (det.id) { if (det.kind === "venuepilot") { e.backend.accountId = Number(det.id); e.backend.graphql = "https://www.venuepilot.co/graphql"; } else e.backend.id = det.id; }
    if (det.access) e.access = det.access;
    e.backend.detected = true;
    fs.writeFileSync(it.file, JSON.stringify(e, null, 2) + "\n");
    wrote++;
  }
  console.log(`wrote ${wrote} registry files (high-confidence only unless --force-med)`);
}
