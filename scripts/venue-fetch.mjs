#!/usr/bin/env node
// Multi-format venue processor: turn ANY venue's source into a month cache.
// The registry records how to read each venue (`access` + `backend.kind`); this
// dispatches to a handler per data type instead of blindly fetching HTML that
// JS-renders to nothing. Output is the month cache build-schedule-day.mjs reads:
//   vibe/data/sources/venue/<host>/<YYYY-MM>.json
//
//   venue-fetch.mjs --coverage                  # which data types are processable
//   venue-fetch.mjs --host yoshis.com 2026-07   # fetch one venue's month
//   venue-fetch.mjs --queue 2026-07-06 --limit 20
//
// A handler is async (entry, month) -> [events] | null  (null = not implemented).
// Event: {date, act, genre, start, end, doors?, price?, age?, desc?, note?, url?}
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = "/storage/emulated/0/berry-os";
const CACHE = path.join(ROOT, "vibe/data/sources/venue");
const REG = path.join(ROOT, "data/source-registry/venue");
// Stale-while-revalidate progress marker: a running --fill publishes {total,done,…}
// here so a widget can show "updating N/M" and know when to stop re-polling.
const REFRESH = path.join(ROOT, "vibe/data/sources/_refresh");
const PAGES = path.join(ROOT, "vibe/data/sources/_pages");   // shared L1 raw-page cache
const SELF = fileURLToPath(import.meta.url);
const UA = "Mozilla/5.0 (Android) VibeOS-venue-fetch";
function writeProgress(month, p) {
  fs.mkdirSync(REFRESH, { recursive: true });
  fs.writeFileSync(path.join(REFRESH, month + ".json"), JSON.stringify(p) + "\n");
}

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
// Some Cloudflare "managed challenge" sites (e.g. thefreight.org) fingerprint Node's
// undici TLS/HTTP2 stack and serve a "Just a moment" JS challenge even with a full
// browser header set — but curl's OpenSSL fingerprint passes. Detect the challenge and
// retry the GET through curl (present on-device + desktop). GET only.
const cfChallenged = (status, text) => (status === 403 || status === 503) &&
  /Just a moment|challenge-platform|cf-mitigated|_cf_chl_/i.test(text || "");
function curlGet(url, headers = {}) {
  const args = ["-s", "--compressed", "-L", "--max-time", "30", "-A", UA];
  for (const [k, v] of Object.entries({ ...headers })) { if (k.toLowerCase() !== "user-agent") args.push("-H", `${k}: ${v}`); }
  args.push("-w", "\n%{http_code}", url);
  const r = spawnSync("curl", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 || !r.stdout) return { ok: false, status: 0, text: "", err: r.error ? String(r.error) : "curl failed" };
  const nl = r.stdout.lastIndexOf("\n");
  const code = Number(r.stdout.slice(nl + 1).trim()) || 0;
  return { ok: code >= 200 && code < 400, status: code, text: r.stdout.slice(0, nl), viaCurl: true };
}
async function get(url, headers = {}, opts = {}) {
  const isGet = !(opts.method && opts.method !== "GET");
  try {
    const ctl = AbortSignal.timeout(25000);
    const r = await fetch(url, { method: opts.method || "GET", body: opts.body,
      headers: { "User-Agent": UA, ...headers }, signal: ctl, redirect: "follow" });
    const text = await r.text();
    if (isGet && cfChallenged(r.status, text)) {
      const c = curlGet(url, { "User-Agent": UA, ...headers });
      if (c.ok && !cfChallenged(c.status, c.text)) return c;
    }
    return { ok: r.ok, status: r.status, text };
  } catch (e) {
    if (isGet) { const c = curlGet(url, { "User-Agent": UA, ...headers }); if (c.ok) return c; }
    return { ok: false, status: 0, text: "", err: String(e) };
  }
}
// Read-through page cache (same L1 store detect-backend writes): reparse without
// refetch. Selector parsers read from here so a config tweak costs no network.
async function getPage(host, url, headers, maxAgeMs = 86400000) {
  fs.mkdirSync(PAGES, { recursive: true });
  const safe = String(host).replace(/[^a-z0-9.-]/gi, "_");
  const hp = path.join(PAGES, safe + ".html"), mp = path.join(PAGES, safe + ".json");
  if (fs.existsSync(hp) && fs.existsSync(mp)) {
    try { const m = JSON.parse(fs.readFileSync(mp, "utf8")); if (m.url === url && Date.now() - Date.parse(m.fetched) < maxAgeMs) return { text: fs.readFileSync(hp, "utf8"), status: m.status, cached: true }; } catch {}
  }
  const r = await get(url, headers || {});
  if (r.text || r.status) { fs.writeFileSync(hp, r.text || ""); fs.writeFileSync(mp, JSON.stringify({ url, status: r.status, fetched: new Date().toISOString() }) + "\n"); }
  return { text: r.text, status: r.status };
}

// ---- shared date/time + field extraction for the selector parsers ----
const MONTHS = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
function normDate(s) {
  if (s == null) return null;
  s = String(s).replace(/(\d)(st|nd|rd|th)\b/gi, "$1"); // strip ordinal suffixes: "Aug 2nd" -> "Aug 2"
  let m = s.match(/(\d{4})-(\d{2})-(\d{2})/); if (m) return m[0];
  m = s.match(/([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})/);
  if (m) { const mo = MONTHS[m[1].slice(0, 3).toLowerCase()]; if (mo) return `${m[3]}-${mo}-${("0" + m[2]).slice(-2)}`; }
  m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/); if (m) return `${m[3]}-${("0" + m[1]).slice(-2)}-${("0" + m[2]).slice(-2)}`;
  return null;
}
function parseTime(s) {
  if (s == null) return null;
  s = String(s);
  let m = s.match(/T(\d{2}):(\d{2})/); if (m) return Number(m[1]) + Number(m[2]) / 60;
  m = s.match(/(\d{1,2}):(\d{2})\s*([ap])\.?m/i); if (m) { let h = Number(m[1]) % 12; if (/p/i.test(m[3])) h += 12; return h + Number(m[2]) / 60; }
  m = s.match(/(\d{1,2})\s*([ap])\.?m/i); if (m) { let h = Number(m[1]) % 12; if (/p/i.test(m[2])) h += 12; return h; }
  m = s.match(/^\s*(\d{1,2}):(\d{2})(?::\d{2})?\s*$/); if (m) return Number(m[1]) + Number(m[2]) / 60;
  return null;
}
const applyRe = (v, re) => { if (v == null) return v; const m = String(v).match(new RegExp(re)); return m ? (m[1] ?? m[0]) : null; };
const decodeEntities = (s) => String(s == null ? "" : s)
  .replace(/&amp;/g, "&").replace(/&#0?39;|&rsquo;|&#8217;|&apos;/g, "'").replace(/&quot;|&#0?34;/g, '"')
  .replace(/&#8211;|&ndash;/g, "–").replace(/&#8212;|&mdash;/g, "—").replace(/&#8230;|&hellip;/g, "…")
  .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16))).replace(/&#0?(\d+);/g, (_, n) => String.fromCharCode(+n)).trim();

// json-map: field spec = dotted path (a.b[0].c), or [path, "regex"] to post-extract.
function jsonPath(obj, p) {
  return String(p).split(".").reduce((o, k) => {
    if (o == null) return null;
    const m = k.match(/^(.*)\[(\d+)\]$/);
    if (m) { const base = m[1] ? o[m[1]] : o; return Array.isArray(base) ? base[+m[2]] : null; }
    return o[k];
  }, obj);
}
const jsonField = (item, spec) => spec == null ? null : Array.isArray(spec) ? applyRe(jsonPath(item, spec[0]), spec[1]) : jsonPath(item, spec);
async function hJsonMap(entry, month) {
  const b = entry.backend || {}, pr = b.parser || {};
  if (!pr.act || !pr.date) return null;
  const r = await getPage(entry.host, b.api || entry.url, b.headers);
  let j; try { j = JSON.parse(r.text); } catch { return null; }
  const root = pr.root ? jsonPath(j, pr.root) : j;
  if (!Array.isArray(root)) return null;
  const out = [];
  for (const it of root) {
    const dRaw = jsonField(it, pr.date), date = normDate(dRaw);
    if (!date || !date.startsWith(month)) continue;
    const act = jsonField(it, pr.act); if (!act) continue;
    const ev = { date, act: String(act).trim(), genre: pr.genre ? (jsonField(it, pr.genre) || "") : "",
      start: parseTime(jsonField(it, pr.start) ?? dRaw), end: pr.end ? parseTime(jsonField(it, pr.end)) : null,
      url: pr.url ? jsonField(it, pr.url) : (b.api || entry.url) };
    for (const k of ["doors", "price", "age", "desc", "note"]) {
      if (pr[k]) {
        const v = jsonField(it, pr[k]);
        if (v != null && v !== "") ev[k] = k === "doors" ? parseTime(v) : decodeEntities(v);
      }
    }
    // a feed-supplied schema.org @type (e.g. "MusicEvent"/"ComedyEvent") -> cat filter
    if (pr.cat) { const c = catFromType(jsonField(it, pr.cat)); if (c) ev.cat = c; }
    out.push(ev);
  }
  return out;
}

// html-list: DOM-free selector extraction. Select repeated item blocks by class/tag,
// pull fields per block by class/tag, optional @attr, optional [sel, "regex"]. Enough
// for server-rendered event lists; the config author picks cleanly-isolating selectors.
function stripTags(s) {
  return s.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&#0?38;/g, "&")
    .replace(/&[a-z0-9#]+;/gi, " ").replace(/\s+/g, " ").trim();
}
function parseSel(sel) { const at = String(sel).split("@"); const s = at[0]; const cm = s.match(/\.([\w-]+)/); const tm = s.match(/^([a-z0-9]+)/i); return { cls: cm ? cm[1] : null, tag: tm ? tm[1] : null, attr: at[1] || null }; }
function selectBlocks(html, sel) {
  const { cls, tag } = parseSel(sel), blocks = [];
  if (cls) {
    const re = new RegExp("<([a-z0-9]+)[^>]*class\\s*=\\s*['\"][^'\"]*\\b" + cls + "(?![\\w-])[^'\"]*['\"][^>]*>", "gi");
    const idx = []; let m; while ((m = re.exec(html))) idx.push(m.index);
    for (let i = 0; i < idx.length; i++) blocks.push(html.slice(idx[i], idx[i + 1] ?? html.length));
  } else if (tag) { const re = new RegExp("<" + tag + "\\b[\\s\\S]*?</" + tag + ">", "gi"); let m; while ((m = re.exec(html))) blocks.push(m[0]); }
  return blocks;
}
function fieldFromBlock(block, sel) {
  if (!sel) return null;
  let spec = sel, re = null; if (Array.isArray(sel)) { spec = sel[0]; re = sel[1]; }
  const { cls, tag, attr } = parseSel(spec);
  let frag = block;
  if (cls) { const m = block.match(new RegExp("<([a-z0-9]+)[^>]*class\\s*=\\s*['\"][^'\"]*\\b" + cls + "(?![\\w-])[^'\"]*['\"][^>]*>([\\s\\S]*?)</\\1>", "i")) || block.match(new RegExp("<[a-z0-9]+[^>]*class\\s*=\\s*['\"][^'\"]*\\b" + cls + "(?![\\w-])[^'\"]*['\"][^>]*>", "i")); frag = m ? m[0] : ""; }
  else if (tag) { const m = block.match(new RegExp("<" + tag + "\\b[\\s\\S]*?</" + tag + ">", "i")); frag = m ? m[0] : ""; }
  let val;
  if (attr) { const am = frag.match(new RegExp(attr + "\\s*=\\s*['\"]([^'\"]*)['\"]", "i")); val = am ? am[1] : null; }
  else val = stripTags(frag);
  return re ? applyRe(val, re) : val;
}
async function hHtmlList(entry, month) {
  const b = entry.backend || {}, pr = b.parser || {};
  if (!pr.item || !pr.act || !pr.date) return null;
  // Per-month calendar pages (Rite Spot: /November2026.html): backend.monthUrl takes
  // {Month} (full name), {Mon}, {YYYY}, {MM} for the target month.
  const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const mName = MONTH_NAMES[Number(month.slice(5, 7)) - 1];
  const url = b.monthUrl ? b.monthUrl.replace(/\{Month\}/g, mName).replace(/\{Mon\}/g, mName.slice(0, 3)).replace(/\{YYYY\}/g, month.slice(0, 4)).replace(/\{MM\}/g, month.slice(5, 7)) : entry.url;
  const r = await getPage(entry.host, url, b.headers);
  if (!r.text) return null;
  const out = [];
  for (const blk of selectBlocks(r.text, pr.item)) {
    const dRaw = fieldFromBlock(blk, pr.date);
    let date = normDate(dRaw);
    // Numeric yearless venue calendars (e.g. The Grove's 12/5 cards).
    if (!date && dRaw) { const md = String(dRaw).trim().match(/^(\d{1,2})\/(\d{1,2})$/); if (md) date = `${month.slice(0, 4)}-${md[1].padStart(2, "0")}-${md[2].padStart(2, "0")}`; }
    // Month page listing only the day ("17th Tue"): parser.dayOfMonth resolves it in the target month.
    if (!date && dRaw && pr.dayOfMonth) { const d = String(dRaw).match(/^\s*(\d{1,2})(?:st|nd|rd|th)?\b/i); if (d) date = `${month}-${("0" + d[1]).slice(-2)}`; }
    // Yearless date ("Wed, Jul 8") — infer the year from the target month.
    if (!date && dRaw) { const m2 = String(dRaw).match(/([A-Za-z]{3,9})\s+(\d{1,2})/); if (m2) { const mo = MONTHS[m2[1].slice(0, 3).toLowerCase()]; if (mo) date = `${month.slice(0, 4)}-${mo}-${("0" + m2[2]).slice(-2)}`; } }
    if (!date || !date.startsWith(month)) continue;
    const act = fieldFromBlock(blk, pr.act); if (!act) continue;
    // Listings that show only a date (no per-card time) can declare the venue's
    // fixed showtime via parser.defaultStart / .defaultDoors (e.g. CJC: 8pm show).
    let start = parseTime(fieldFromBlock(blk, pr.start) ?? dRaw);
    if (start == null && pr.defaultStart != null) start = pr.defaultStart;
    const ev = { date, act: String(act).trim().slice(0, 120), genre: pr.genre ? (fieldFromBlock(blk, pr.genre) || "") : "",
      start, end: pr.end ? parseTime(fieldFromBlock(blk, pr.end)) : (pr.defaultEnd ?? null),
      url: pr.url ? fieldFromBlock(blk, pr.url) : url };
    if (ev.doors == null && pr.defaultDoors != null) ev.doors = pr.defaultDoors;
    for (const k of ["doors", "price", "age", "desc", "note"]) {
      if (pr[k]) {
        const v = fieldFromBlock(blk, pr[k]);
        if (v != null && v !== "") ev[k] = k === "doors" ? parseTime(v) : decodeEntities(v);
      }
    }
    out.push(ev);
  }
  return out;
}

// Weebly blog-as-calendar (Make-Out Room): one post per night titled "Tuesday,
// November 17", each .paragraph in the body one act (name in the first <strong>).
// Titles get typos ("Tuesday, November 18" for Tue the 17th): when the weekday
// disagrees with the date, snap to the nearest date with that weekday (±3 days).
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
async function hWeeblyBlog(entry, month) {
  const b = entry.backend || {};
  const r = await getPage(entry.host, b.url || entry.url, b.headers || BROWSER);
  if (!r.text) return null;
  const out = [];
  for (const blk of selectBlocks(r.text, ".blog-post")) {
    const title = stripTags(fieldFromBlock(blk, ".blog-title-link") || "");
    const m = title.match(/([A-Za-z]+),?\s+([A-Za-z]{3,9})\s+(\d{1,2})/); if (!m) continue;
    const mo = MONTHS[m[2].slice(0, 3).toLowerCase()]; if (!mo) continue;
    let yr = Number(month.slice(0, 4)); if (month.slice(5, 7) === "12" && mo === "01") yr++; else if (month.slice(5, 7) === "01" && mo === "12") yr--;
    const d = new Date(Date.UTC(yr, Number(mo) - 1, Number(m[3])));
    const want = WEEKDAYS.indexOf(m[1].toLowerCase());
    if (want >= 0 && want !== d.getUTCDay()) { let diff = (want - d.getUTCDay() + 7) % 7; if (diff > 3) diff -= 7; d.setUTCDate(d.getUTCDate() + diff); }
    const date = d.toISOString().slice(0, 10);
    if (!date.startsWith(month)) continue;
    const href = (blk.match(/class="blog-title-link[^"]*"\s+href="([^"]+)"/) || [])[1];
    const url = href ? (href.startsWith("//") ? "https:" + href : href) : entry.url;
    for (const para of blk.match(/<div class="paragraph"[\s\S]*?<\/div>/g) || []) {
      const act = decodeEntities(stripTags((para.match(/<strong>([\s\S]*?)<\/strong>/i) || [])[1] || "")).replace(/[~\s]+$/, "");
      if (!act || act.length < 3) continue;
      const txt = stripTags(para);
      const show = txt.match(/(\d{1,2}(?::\d{2})?\s*[ap]m)\s*show/i), doors = txt.match(/(\d{1,2}(?::\d{2})?\s*[ap]m)\s*doors/i);
      const price = /\b(free|no cover)\b/i.test(txt) ? "Free" : ((txt.match(/\$\d+(?:\.\d\d)?/) || [])[0] || "");
      out.push({ date, act: act.slice(0, 120), genre: "", start: parseTime(show ? show[1] : txt), end: null,
        ...(doors ? { doors: parseTime(doors[1]) } : {}), price, desc: decodeEntities(txt).slice(0, 300), url });
    }
  }
  return out;
}

async function hPrekindle(entry, month) {
  const r = await getPage(entry.host, entry.url, BROWSER);
  if (!r.text) return null;
  const events = parseLdEvents(r.text, month);
  for (const ev of events) {
    const card = selectBlocks(r.text, ".pk-eachevent").find(b =>
      fieldFromBlock(b, ".pk-headline") === ev.act);
    if (!card) continue;
    const times = fieldFromBlock(card, ".pk-times") || "";
    ev.start = parseTime((times.match(/Start\s+([^,]+)/i) || [])[1]);
    ev.doors = parseTime((times.match(/Doors\s+([^,]+)/i) || [])[1]);
    ev.url = fieldFromBlock(card, ".pk-title-link@href") || ev.url;
    ev.src = entry.url;
    ev.verified = true;
  }
  return events;
}

// Student festivals use a multi-day overview plus dated headings and set lists.
async function hJazzschool(entry, month) {
  const out = await hHtmlList(entry, month) || [];
  const home = await getPage(entry.host, entry.url, BROWSER);
  const urls = [...new Set([...home.text.matchAll(/href="([^"]+)"[^>]*>Jazzschool Student Performance Series/gi)].map(m => m[1]))];
  for (const url of urls) {
    const page = await getPage(entry.host + ".series", url, BROWSER);
    for (const section of page.text.split(/<h3[^>]*>/).slice(1)) {
      const heading = stripTags(section.split("</h3>")[0]);
      const date = normDate(heading + ", " + month.slice(0, 4));
      if (!date || !date.startsWith(month)) continue;
      for (const li of section.matchAll(/<li>([\s\S]*?)<\/li>/g)) {
        const txt = stripTags(decodeEntities(li[1]).replace(/&middot;/g, "·"));
        const m = txt.match(/^(\d{1,2}:\d{2})\s*[–-]\s*(\d{1,2}:\d{2})\s*([ap])\.?m\.?\s*·?\s*(.*)$/i);
        if (!m) continue;
        out.push({date, act:m[4], start:parseTime(m[1]+m[3]+"m"), end:parseTime(m[2]+m[3]+"m"), genre:"jazz / student performance", price:"Free", url, src:url, verified:true});
      }
    }
  }
  return out;
}

async function hCornerstoneWebflow(entry, month) {
  const r = await getPage(entry.host, entry.url, BROWSER);
  if (!r.text) return null;
  const out = [];
  for (const blk of selectBlocks(r.text, ".w-dyn-item")) {
    const date = normDate(fieldFromBlock(blk, ".date-2"));
    if (!date || !date.startsWith(month)) continue;
    const act = fieldFromBlock(blk, ".show-name") || fieldFromBlock(blk, ".event-name");
    if (!act) continue;
    const doors = blk.match(/<div class="doors">Doors:<\/div>\s*<div class="time-2">([^<]+)/i);
    const starts = blk.match(/<div class="doors">Starts:<\/div>\s*<div class="time-2">([^<]+)/i) ||
      blk.match(/<div class="doors-time">starts<\/div>\s*<div class="doors-time">([^<]+)/i);
    const ticket = fieldFromBlock(blk, ".tixr-link@href") || fieldFromBlock(blk, ".tickets@href") || entry.url;
    const price = blk.match(/"price"\s*:\s*"([^"]+)"/i);
    const desc = blk.match(/<div id="event-desc"[^>]*>([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>\s*<\/div>\s*<\/div>/i);
    out.push({
      date,
      act: decodeEntities(act),
      genre: "",
      start: parseTime(starts && starts[1]),
      doors: parseTime(doors && doors[1]),
      end: null,
      price: price && price[1] && price[1] !== "0" ? `$${price[1]}` : "",
      age: /\ball-ages-set\b/i.test(blk) ? "All ages" : "",
      desc: desc ? decodeEntities(stripTags(desc[1])) : "",
      url: ticket
    });
  }
  const seen = new Set();
  return out.filter((e) => {
    const key = [e.date, e.act, e.start ?? "", e.url || ""].join("\u0001");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Wix Events. Keyless: the site's per-app `instance` token (a short-lived JWT) is
// served by /_api/v2/dynamicmodel keyed by the Wix Events appDefinitionId; pass it as
// the Authorization header to /_api/wix-events-web/v1/events. The response carries
// pre-localized startDateFormatted / startTimeFormatted (already in the venue's tz), so
// no UTC->local math. Only venues that actually keep their Wix Events app current return
// upcoming events (many abandoned Wix sites list only years-old ENDED shows).
const WIX_EVENTS_APPDEFS = [
  "140603ad-af8d-84a5-2c80-a0f60cb47351",   // Wix Events (current)
  "1380b703-ce81-ff05-f115-39571d94dfcd",   // Wix Events (legacy id, still mapped on some sites)
];
async function hWix(entry, month) {
  const base = "https://" + entry.host;
  // instance token is short-lived — fetch fresh (uncached), don't reuse a stale page cache.
  const dm = await get(base + "/_api/v2/dynamicmodel", BROWSER);
  if (!dm.text) return null;
  let apps; try { apps = (JSON.parse(dm.text) || {}).apps || {}; } catch { return null; }
  let inst = null;
  for (const id of WIX_EVENTS_APPDEFS) { const a = apps[id]; if (a && a.instance) { inst = a.instance; break; } }
  if (!inst) return null;
  const r = await get(base + "/_api/wix-events-web/v1/events?limit=100", { Authorization: inst });
  let j; try { j = JSON.parse(r.text); } catch { return null; }
  const out = [];
  for (const e of j.events || []) {
    const sc = e.scheduling || {}, cfg = sc.config || {};
    if (cfg.scheduleTbd) continue;
    const date = normDate(sc.startDateFormatted || cfg.startDate);
    if (!date || !date.startsWith(month)) continue;
    const act = String(e.title || "").trim();
    if (!act) continue;
    out.push({
      date,
      act: decodeEntities(act),
      genre: "",
      start: parseTime(sc.startTimeFormatted || cfg.startDate),
      end: parseTime(sc.endTimeFormatted) ?? null,
      url: e.slug ? `${base}/event-details/${e.slug}` : entry.url,
    });
  }
  return out;
}

// AXS / AEG. Keyless: AEG-templated venue sites (Mountain Winery, etc.) load a static
// JSON events feed from blob storage at
//   aegwebprod.blob.core.windows.net/json/events/<siteId>/events.json
// The <siteId> is the AEG site number embedded in the page (NOT venue.venueId, which is
// the AXS internal id). Set backend.id to that site number. Fields are venue-local ISO
// (eventDateTimeISO with offset) + doorDateTime; ticketPriceLow/High are usually "$0"
// placeholders (AXS hides price), so we skip price. Titles come clean in headlinersText.
async function hAxs(entry, month) {
  const id = (entry.backend || {}).id;
  if (!id) return null;
  // distinct cross-host blob resource — fetch directly, don't reuse the host page cache.
  const url = `https://aegwebprod.blob.core.windows.net/json/events/${id}/events.json`;
  const r = await get(url, BROWSER);
  let j; try { j = JSON.parse(r.text); } catch { return null; }
  const out = [];
  const push = (iso, ev) => {
    const date = normDate(iso);
    if (!date || !date.startsWith(month)) return;
    const t = ev.title || {};
    const act = decodeEntities(stripTags(t.headlinersText || t.eventTitleText || ""));
    if (!act) return;
    const price = String((ev.ticketPriceLow || "").replace(/[^0-9.]/g, ""));
    out.push({
      date,
      act,
      genre: "",
      start: parseTime(iso),
      end: null,
      doors: parseTime(ev.doorDateTime),
      ...(price && price !== "0" ? { price: "$" + price } : {}),
      url: (ev.ticketing && ev.ticketing.url) || entry.url,
    });
  };
  for (const ev of j.events || []) {
    push(ev.eventDateTimeISO || ev.eventDateTime, ev);
    for (const ad of ev.additionalDates || []) push(ad.eventDateTimeISO || ad.eventDateTime || ad, ev);
  }
  return out;
}

// Freight & Salvage (thefreight.org/shows/). Elementor WordPress, no tribe/ld+json feed,
// but the shows page server-renders one `list-view-item card` per show with all fields.
// Reachable only with the full BROWSER header set (Cloudflare 403s a bare UA).
async function hFreight(entry, month) {
  const r = await getPage(entry.host, entry.url || "https://thefreight.org/shows/", BROWSER);
  if (!r.text) return null;
  const out = [];
  for (const b of selectBlocks(r.text, ".list-view-item")) {
    const dText = fieldFromBlock(b, ".dates"); const date = normDate(dText);
    if (!date || !date.startsWith(month)) continue;
    const act = fieldFromBlock(b, ".event-name"); if (!act) continue;
    const times = fieldFromBlock(b, ".times") || stripTags(b);
    const doorM = times.match(/doors?:?\s*([0-9:apm. ]+?)(?:\/|show|$)/i);
    const showM = times.match(/show:?\s*([0-9:apm. ]+)/i);
    const genre = fieldFromBlock(b, ".genre");
    const priceM = stripTags(b).match(/\$\d[\d/$.,]*(?:\s*\$\d[\d/$.,]*)*/);
    const urlM = b.match(/href=["'](https?:\/\/secure\.thefreight\.org\/[^"']+)["']/i);
    out.push({
      date, act: decodeEntities(act), genre: genre ? decodeEntities(genre) : "",
      start: parseTime(showM ? showM[1] : dText), end: null,
      ...(doorM ? { doors: parseTime(doorM[1]) } : {}),
      ...(priceM ? { price: priceM[0].trim() } : {}),
      url: urlM ? urlM[1] : entry.url,
    });
  }
  return out;
}

// Ludus ticketing (<org>.ludus.com/index.php?sections=events). Cloudflare-gated (needs
// the full BROWSER header set), then server-renders each event as a `show_item` block
// with a `show_item_title` and one or more dated showtimes. One venue event can run many
// dates, so we emit one row per showtime.
async function hLudus(entry, month) {
  const id = (entry.backend || {}).id;
  const base = id ? `https://${id}.ludus.com` : ("https://" + entry.host);
  const r = await getPage(entry.host, base + "/index.php?sections=events", BROWSER);
  if (!r.text) return null;
  const out = [];
  const url = base + "/index.php?sections=events";
  for (const b of selectBlocks(r.text, ".show_item")) {
    const tm = b.match(/show_item_title[^>]*>([\s\S]*?)<\/div>/i);
    const act = tm ? stripTags(decodeEntities(tm[1])) : ""; if (!act) continue;
    // desktop_copy + mobile_copy render each date twice (once with, once without the
    // time span). Collect the best start per date, then emit one row per date.
    const byDate = new Map();
    const re = /([A-Z][a-z]+day,\s*[A-Z][a-z]+\s+\d{1,2},?\s*\d{4})(?:[\s\S]{0,120}?(\d{1,2}:\d{2}\s*[AP]M))?/g;
    let m;
    while ((m = re.exec(b))) {
      const date = normDate(m[1]);
      if (!date || !date.startsWith(month)) continue;
      const start = m[2] ? parseTime(m[2]) : null;
      if (!byDate.has(date) || (byDate.get(date) == null && start != null)) byDate.set(date, start);
    }
    for (const [date, start] of byDate) out.push({ date, act, genre: "", start, end: null, url });
  }
  return out;
}

async function hSimpleEventsCalendar(entry, month) {
  const r = await getPage(entry.host, entry.url, BROWSER);
  if (!r.text) return null;
  const out = [];
  const dayBlocks = selectBlocks(r.text, ".simple-events-calendar-month-mobile-events__mobile-day");
  for (const day of dayBlocks) {
    const dm = day.match(/datetime="(\d{4}-\d{2}-\d{2})"/);
    const date = dm && dm[1];
    if (!date || !date.startsWith(month)) continue;
    const events = [...day.matchAll(/<article\b[^>]*class\s*=\s*"[^"]*\bsimple-events-calendar-month__calendar-event\b[^"]*"[^>]*>([\s\S]*?)<\/article>/gi)]
      .map((m) => m[0]);
    for (const ev of events) {
      const act = fieldFromBlock(ev, ".simple-events-calendar-month__calendar-event-title-link@title") ||
                  fieldFromBlock(ev, ".simple-events-calendar-month__calendar-event-title-link");
      if (!act) continue;
      const start = fieldFromBlock(ev, "time@datetime") || fieldFromBlock(ev, "time");
      const href = fieldFromBlock(ev, ".simple-events-calendar-month__calendar-event-title-link@href");
      out.push({
        date,
        act: decodeEntities(act),
        genre: "",
        start: parseTime(start),
        end: null,
        url: href ? new URL(href, entry.url).toString() : entry.url
      });
    }
  }
  return out;
}
const hourOf = (d) => d.getUTCHours() + d.getUTCMinutes() / 60;
// schema.org event @type -> a coarse category the schedule filter can act on. Generic
// "Event" and "MusicEvent" carry no useful category (undefined -> fall to text filter);
// specific non-music types (ComedyEvent, ScreeningEvent, …) are tagged so the build can
// drop them cleanly. DanceEvent stays music-adjacent (Ashkenaz world/folk dance).
function catFromType(type) {
  const t = String(type);
  if (t === "Event" || t === "MusicEvent" || t === "DanceEvent") return null;
  const c = t.replace(/Event$/, "").toLowerCase();
  return c || null;
}

// ---- handlers ----
async function hSquarespace(entry, month) {
  const url = entry.url.split("?")[0].replace(/\/$/, "") + "?format=json";
  const r = await get(url);
  let data; try { data = JSON.parse(r.text); } catch { return null; }
  const out = [];
  for (const it of data.items || []) {
    if (!it.startDate) continue;
    const d = new Date(it.startDate);
    if (d.toISOString().slice(0, 7) !== month) continue;
    out.push({ date: d.toISOString().slice(0, 10), act: it.title || "", genre: "",
      start: hourOf(d), end: null,
      url: entry.url.split("?")[0].replace(/\/$/, "") + "/" + (it.urlId || "") });
  }
  return out;
}
// Squarespace calendar blocks expose a public month feed with epoch timestamps.
async function hSquarespaceCalendar(entry, month) {
  const origin = new URL(entry.url).origin;
  const monthName = new Date(month + "-15T12:00:00Z").toLocaleString("en-US", {month:"long", timeZone:"UTC"});
  const url = `${origin}/api/open/GetItemsByMonth?collectionId=${encodeURIComponent(entry.backend.collectionId)}&month=${monthName}-${month.slice(0, 4)}`;
  const r = await getPage(entry.host, url, BROWSER);
  let items; try { items = JSON.parse(r.text); } catch { return null; }
  if (!Array.isArray(items)) return null;
  return items.filter(it => it.structuredContent?.startDate).map(it => {
    const start = laParts(new Date(it.structuredContent.startDate));
    const end = it.structuredContent.endDate ? laParts(new Date(it.structuredContent.endDate)) : null;
    return {date:start.date, act:decodeEntities(it.title), start:start.hour,
      end:end ? end.hour + (end.date > start.date ? 24 : 0) : null,
      url:new URL(it.fullUrl, origin).href, src:url, verified:true};
  }).filter(e => e.date.startsWith(month));
}
async function hWpTribe(entry, month) {
  const base = (entry.url.match(/^https?:\/\/[^/]+/) || [""])[0];
  const url = `${base}/wp-json/tribe/events/v1/events?start_date=${month}-01&per_page=50`;
  const r = await get(url);
  let data; try { data = JSON.parse(r.text); } catch { return null; }
  const out = [];
  for (const ev of data.events || []) {
    const st = ev.start_date || "";
    if (!st.startsWith(month)) continue;
    const hh = st.length >= 16 ? Number(st.slice(11, 13)) + Number(st.slice(14, 16)) / 60 : 20;
    const en = ev.end_date || "";
    out.push({ date: st.slice(0, 10), act: decodeEntities(ev.title || ""), genre: "", start: hh,
      end: en.length >= 16 ? Number(en.slice(11, 13)) + Number(en.slice(14, 16)) / 60 : null,
      price: ev.cost || "", desc: stripTags(decodeEntities(ev.description || "")),
      url: ev.url || entry.url, src: url, verified: true });
  }
  return out;
}
// schema.org Event objects embedded as <script type="application/ld+json"> —
// present on many server-rendered venue sites, keyless. Pairs title+date.
function parseLdEvents(html, month) {
  const out = [];
  const push = (o) => {
    const type = o && o["@type"];
    if (!type || !/Event$/.test(String(type))) return;
    const s = o.startDate || "";
    if (!s.startsWith(month)) return;
    const hh = s.length >= 16 ? Number(s.slice(11, 13)) + Number(s.slice(14, 16)) / 60 : null;
    const ev = { date: s.slice(0, 10), act: typeof o.name === "string" ? o.name : "", genre: "",
      start: hh, end: null, url: (typeof o.url === "string" && o.url) || "" };
    const cat = catFromType(type);   // ComedyEvent/TheaterEvent/... -> a category the build filter can drop
    if (cat) ev.cat = cat;
    out.push(ev);
  };
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g)) {
    let j; try { j = JSON.parse(m[1].trim()); } catch { continue; }
    const items = Array.isArray(j) ? j : j["@graph"] ? j["@graph"] : [j];
    for (const it of items) {
      push(it);
      for (const el of it.itemListElement || []) push(el.item || el);
    }
  }
  return out;
}

async function hDirectHtml(entry, month) {
  const r = await getPage(entry.host, entry.url, BROWSER);
  if (!r.text || !/<html/i.test(r.text)) return null;
  const ld = parseLdEvents(r.text, month);
  if (ld.length) return ld.map((e) => ({ ...e, url: e.url || entry.url }));
  // No schema.org markup — emit date-only stubs for a human/agent title pass.
  const dates = [...new Set([...r.text.matchAll(new RegExp(`${month}-\\d\\d`, "g"))].map((m) => m[0]))].sort();
  if (!dates.length) return null;
  return dates.map((d) => ({ date: d, act: "(needs title pass)", genre: "", start: 20, end: null, url: entry.url }));
}
async function hTupeloCalendar(entry, month) {
  const r = await getPage(entry.host, entry.url, BROWSER);
  if (!r.text) return null;
  const year = month.slice(0, 4);
  const out = [];
  const blocks = String(r.text).split(/<div class=['"]event-container['"]>/i).slice(1)
    .map((part) => part.split(/<div class=['"]event-container['"]>/i)[0]);
  for (const blk of blocks) {
    const dateText = fieldFromBlock(blk, ".event-date");
    const dm = String(dateText || "").match(/([A-Za-z]{3,9})\s+(\d{1,2})/);
    const mo = dm && MONTHS[dm[1].slice(0, 3).toLowerCase()];
    const date = mo ? `${year}-${mo}-${String(dm[2]).padStart(2, "0")}` : null;
    if (!date || !date.startsWith(month)) continue;
    const act = fieldFromBlock(blk, ".event-name");
    if (!act) continue;
    const timeText = fieldFromBlock(blk, ".event-time") || "";
    const [startText, endText] = String(timeText).split(/\s*-\s*/);
    const desc = fieldFromBlock(blk, ".event-description") || "";
    out.push({
      date,
      act: decodeEntities(act),
      genre: "",
      start: parseTime(startText),
      end: endText ? parseTime(endText) : null,
      price: /\bno cover\b/i.test(desc) ? "No Cover" : "",
      desc: decodeEntities(desc),
      url: entry.url
    });
  }
  return out;
}

async function hVenuepilot(entry, month) {
  // Keyless GraphQL. accountId in backend.id; introspection off so field names
  // are fixed (see source-registry/README). Fetch a month window.
  const b = entry.backend || {};
  const id = b.accountId ?? b.id;   // schema uses accountId; tolerate legacy id
  if (!id || !/^\d+$/.test(String(id))) return null;
  const end = month + "-01";
  const y = Number(month.slice(0, 4)), mo = Number(month.slice(5, 7));
  const endD = `${mo === 12 ? y + 1 : y}-${String(mo === 12 ? 1 : mo + 1).padStart(2, "0")}-01`;
  const q = `{ paginatedEvents(arguments:{accountIds:[${id}],startDate:"${month}-01",endDate:"${endD}"}){ collection{ date name doorTime startTime minimumAge description slug artists{ name } } } }`;
  const r = await get("https://www.venuepilot.co/graphql", { "Content-Type": "application/json" }, { method: "POST", body: JSON.stringify({ query: q }) });
  let j; try { j = JSON.parse(r.text); } catch { return null; }
  const col = j?.data?.paginatedEvents?.collection || [];
  return col.filter((e) => (e.date || "").startsWith(month)).map((e) => {
    const t = e.startTime || "";
    const hh = parseTime(t) ?? 20;
    const doors = e.doorTime ? parseTime(e.doorTime) : undefined;
    const arts = (e.artists || []).map((a) => a.name).filter(Boolean).join(", ");
    const desc = decodeEntities(stripTags(e.description || ""));
    const prices = [...new Set([...desc.matchAll(/\$\d+(?:\.\d{2})?/g)].map((m) => m[0]))];
    return { date: e.date, act: e.name || arts, genre: "", start: hh, end: null,
      doors, age: e.minimumAge ? `${e.minimumAge}+` : "", price: prices.slice(0, 3).join(" / "),
      desc, url: e.slug ? `https://tickets.venuepilot.com/e/${e.slug}` : entry.url };
  });
}

// Browser-shaped headers get past Ticketmaster's PerimeterX header check (the
// JS challenge is a red herring — the real page + data ships to a browser UA).
// Full Chrome header set. Cloudflare's managed challenge gates on header COMPLETENESS
// (Sec-Ch-Ua / Sec-Fetch-* / Upgrade-Insecure-Requests), not just the UA string — a
// bare-UA request 403s where this passes. Verified 2026-08: this reaches Ludus
// (themarsh.ludus.com) and Freight & Salvage (thefreight.org), both of which 403'd on
// UA-only. Does NOT beat DataDome captcha (tixr) or an actual login wall (showslinger).
const BROWSER = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Sec-Ch-Ua": '"Chromium";v="126", "Google Chrome";v="126", "Not-A.Brand";v="99"',
  "Sec-Ch-Ua-Mobile": "?0", "Sec-Ch-Ua-Platform": '"Windows"',
  "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "none", "Sec-Fetch-User": "?1",
  "Upgrade-Insecure-Requests": "1",
};
// Image-calendar venues have no parseable feed — the schedule is a picture. The
// "parser" is an agent with vision: this does the deterministic half (find + download
// the calendar image at a legible size), prints the path, and the agent Reads it and
// writes the month cache by transcription. No OCR API key — the agent IS the OCR.
async function fetchCalendarImage(entry) {
  const r = await getPage(entry.host, entry.url, BROWSER);
  const imgs = [...(r.text || "").matchAll(/https?:\/\/[^"' )]*isteam[^"' )]*/g)].map((m) => m[0]);
  const pick = imgs.find((u) => /cal|calendar|schedule|month/i.test(u)) || imgs[0];
  if (!pick) return null;
  const url = pick.split("/:/")[0] + "/:/rs=w:1400,h:1400,cg:true";   // <2000px legible copy
  let buf;
  try { const raw = await fetch(url, { headers: BROWSER, signal: AbortSignal.timeout(20000) }); if (!raw.ok) return null; buf = Buffer.from(await raw.arrayBuffer()); }
  catch { return null; }
  fs.mkdirSync(PAGES, { recursive: true });
  const out = path.join(PAGES, String(entry.host).replace(/[^a-z0-9.-]/gi, "_") + ".calendar.jpg");
  fs.writeFileSync(out, buf);
  return out;
}
// etix venues embed etix.com/ticket/p/<id>/<slug> links whose slug carries the act
// AND the date, e.g. `mark-curry-wed7826-oakland-yoshis` = Wed 7/8/26. Parse both from
// the page's links — no API key, whole month in one fetch.
function etixDate(s) {
  let year, rest;
  if (s.length >= 6 && /^(19|20)\d\d$/.test(s.slice(-4))) { year = s.slice(-4); rest = s.slice(0, -4); }
  else { year = "20" + s.slice(-2); rest = s.slice(0, -2); }
  let M, D;
  if (rest.length === 2) { M = rest[0]; D = rest[1]; }
  else if (rest.length === 3) { if (+rest.slice(1) >= 1 && +rest.slice(1) <= 31) { M = rest[0]; D = rest.slice(1); } else { M = rest.slice(0, 2); D = rest[2]; } }
  else if (rest.length === 4) { M = rest.slice(0, 2); D = rest.slice(2); }
  else return null;
  M = +M; D = +D;
  if (!(M >= 1 && M <= 12 && D >= 1 && D <= 31)) return null;
  return `${year}-${("0" + M).slice(-2)}-${("0" + D).slice(-2)}`;
}
// Yoshi's own calendar (li.event-indv): "Tue 11.17 to Thu 11.19" date ranges are
// multi-night runs sold under one etix link, which hEtix's slug dates miss. Each night
// of a run becomes an event; time from the aria-label "- 7:30PM", sold-out kept as note.
async function hYoshis(entry, month) {
  const r = await getPage(entry.host, entry.url, BROWSER);
  if (!r.text) return null;
  const out = [], year = Number(month.slice(0, 4));
  for (const li of r.text.split(/<li\s+class="event-indv">/).slice(1)) {
    const when = stripTags((li.match(/event-cell\s+edate[^>]*>([\s\S]*?)<\/div>/) || [])[1] || "");
    const ds = [...when.matchAll(/(\d{1,2})\.(\d{1,2})/g)].map((m) => [Number(m[1]), Number(m[2])]);
    if (!ds.length) continue;
    const act = decodeEntities(stripTags((li.match(/<h3>([\s\S]*?)<\/h3>/) || [])[1] || "")); if (!act) continue;
    const aria = (li.match(/aria-label="([^"]*\d{1,2}:\d{2}\s*[AP]M[^"]*)"/i) || [])[1] || "";
    const url = (li.match(/<h3><a\s[^>]*href="([^"]+)"/) || [])[1] || entry.url;
    const price = stripTags((li.match(/class="price">([\s\S]*?)<\/p>/) || [])[1] || "");
    const sold = /sold out/i.test(aria + li.slice(0, 1500));
    const [m0, d0] = ds[0], [m1, d1] = ds[ds.length - 1];
    const a = new Date(Date.UTC(year, m0 - 1, d0)), b = new Date(Date.UTC(m1 < m0 ? year + 1 : year, m1 - 1, d1));
    for (let t = a; t <= b; t = new Date(t.getTime() + 86400000)) {
      const date = t.toISOString().slice(0, 10);
      if (!date.startsWith(month)) continue;
      out.push({ date, act, genre: decodeEntities(stripTags((li.match(/class="topline">([\s\S]*?)<\/p>/) || [])[1] || "")), start: parseTime(aria), end: null,
        price, ...(sold ? { note: "Sold out" } : {}), url });
    }
  }
  // Calendar cards show only the first set. Detail pages list each performance
  // separately, including late sets and their own availability and price.
  const enriched = [];
  for (const url of new Set(out.map(e => e.url))) {
    const fallback = out.filter(e => e.url === url);
    const detail = await getPage(entry.host + "." + url.split("/").slice(-2, -1)[0], url, BROWSER);
    const sets = [];
    for (const block of (detail.text || "").split(/<li\s+class="event-indv">/).slice(1)) {
      const label = decodeEntities((block.match(/aria-label="([^"]+)"/) || [])[1] || "");
      const dm = label.match(/([A-Za-z]+) (\d{1,2}), (\d{4}) - (\d{1,2}:\d{2}\s*[AP]M)/i);
      if (!dm) continue;
      const date = `${dm[3]}-${MONTHS[dm[1].slice(0, 3).toLowerCase()]}-${dm[2].padStart(2, "0")}`;
      if (!date.startsWith(month)) continue;
      const price = stripTags((block.match(/class="price">([\s\S]*?)<\/p>/) || [])[1] || "");
      const doors = parseTime((stripTags(block).match(/Doors:\s*([\d:]+\s*[AP]M)/i) || [])[1]);
      const { note, ...base } = fallback[0];
      sets.push({ ...base, date, start: parseTime(dm[4]), doors, price,
        verified: true, src: url, ...(/sold out/i.test(label) ? { note: "Sold out" } : {}) });
    }
    enriched.push(...(sets.length ? sets : fallback));
  }
  return enriched;
}

// Elementor event grids (Crystal Bay Casino): each event is an <h3> date link
// ("Nov 27") and an <h2> title link to the same /event/ URL; the time ("8:00 pm")
// and room ("Crown Room") follow in the post-info list.
async function hElementorEvents(entry, month) {
  const b = entry.backend || {};
  const r = await getPage(entry.host, b.url || entry.url, BROWSER);
  if (!r.text) return null;
  const t = r.text, year = month.slice(0, 4), out = [], seen = new Set();
  const heads = [...t.matchAll(/elementor-heading-title[^>]*>\s*<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => ({ href: m[1], text: stripTags(decodeEntities(m[2])), at: m.index }));
  for (let i = 0; i < heads.length; i++) {
    const d = heads[i].text.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2})$/); if (!d) continue;
    const mo = MONTHS[d[1].slice(0, 3).toLowerCase()]; if (!mo) continue;
    const date = `${year}-${mo}-${d[2].padStart(2, "0")}`;
    if (!date.startsWith(month)) continue;
    const title = heads.slice(i + 1, i + 4).find((h) => h.href === heads[i].href && !/^[A-Za-z]{3,9}\.?\s+\d{1,2}$/.test(h.text));
    if (!title || seen.has(heads[i].href)) continue;
    seen.add(heads[i].href);
    const tail = stripTags(t.slice(title.at, title.at + 4000));
    const room = (tail.match(/\b(Crown Room|Red Room|Showroom|Lounge|Ballroom)\b/) || [])[1];
    const age = (tail.match(/\b(21\+|18\+|All Ages)/i) || [])[1];
    out.push({ date, act: title.text.slice(0, 120), genre: "", start: parseTime(tail), end: null, ...(room ? { note: room } : {}), ...(age ? { age } : {}), url: heads[i].href });
  }
  return out;
}

async function hEtix(entry, month) {
  const r = await getPage(entry.host, entry.url || ("https://www." + entry.host), BROWSER);
  if (!r.text) return null;
  const slugs = [...new Set([...r.text.matchAll(/etix\.com\/ticket\/p\/\d+\/([a-z0-9-]+)/gi)].map((m) => m[1]))];
  const out = [], seen = new Set();
  for (const slug of slugs) {
    const dm = slug.match(/-(?:mon|tue|wed|thu|fri|sat|sun)(\d{4,7})(?:-|$)/i);
    if (!dm) continue;
    const date = etixDate(dm[1]);
    if (!date || !date.startsWith(month)) continue;
    let act = slug.slice(0, dm.index).replace(/-/g, " ").replace(/\s+/g, " ").trim();
    act = act.replace(/\bfeat\b/gi, "feat.").replace(/\b\w/g, (c) => c.toUpperCase());
    const key = date + "|" + act;
    if (!act || seen.has(key)) continue;
    seen.add(key);
    out.push({ date, act, genre: "", start: null, end: null, url: entry.url || ("https://www." + entry.host) });
  }
  return out;
}
// seetickets WordPress plugin renders event cards server-side: .seetickets-list-event
// -container with .date ("Tue Jul 7", yearless), .title, .see-showtime. Year inferred
// from the target month. Whole month in one fetch, no key.
async function hSeetickets(entry, month) {
  const r = await getPage(entry.host, entry.url || ("https://" + entry.host), BROWSER);
  if (!r.text) return null;
  const year = month.slice(0, 4);
  const out = [], seen = new Set();
  for (const blk of selectBlocks(r.text, ".seetickets-list-event-container")) {
    const dtxt = fieldFromBlock(blk, ".date"), title = fieldFromBlock(blk, ".title");
    if (!dtxt || !title) continue;
    const dm = dtxt.match(/([A-Za-z]{3,9})\s+(\d{1,2})/);
    if (!dm) continue;
    const mo = MONTHS[dm[1].slice(0, 3).toLowerCase()]; if (!mo) continue;
    const date = `${year}-${mo}-${("0" + dm[2]).slice(-2)}`;
    if (!date.startsWith(month)) continue;
    const key = date + "|" + title.trim(); if (seen.has(key)) continue; seen.add(key);
    out.push({ date, act: decodeEntities(title), genre: "", start: parseTime(fieldFromBlock(blk, ".see-showtime")), end: null, url: entry.url });
  }
  return out;
}
// ticketweb WordPress plugin ("tw-more-info-btn") renders a More-Info button whose
// title attr is "More Info Button - <act> - <DD Month>" — act + date in one string.
// Year inferred from the target month. Whole month, one fetch, no key.
async function hTicketweb(entry, month) {
  const r = await getPage(entry.host, entry.url || ("https://" + entry.host), BROWSER);
  if (!r.text) return null;
  const year = month.slice(0, 4);
  const out = [], seen = new Set();
  // Legacy dialect: a "More Info Button - <act> - <DD Month>" title carries act + date.
  for (const m of r.text.matchAll(/title="More Info Button - (.+?) - (\d{1,2}) ([A-Za-z]{3,9})"/g)) {
    const act = decodeEntities(m[1]);
    const mo = MONTHS[m[3].slice(0, 3).toLowerCase()]; if (!mo) continue;
    const date = `${year}-${mo}-${("0" + m[2]).slice(-2)}`;
    if (!date.startsWith(month)) continue;
    const key = date + "|" + act; if (seen.has(key)) continue; seen.add(key);
    out.push({ date, act, genre: "", start: null, end: null, url: entry.url });
  }
  if (out.length) return out;
  // Modern tw-plugin dialect: <div class="tw-section"> wraps each whole event (one per
  // show; tw-date-time repeats twice per event so it can't be the split boundary). Read
  // the date span, name, times. Two date encodings: dialect A = tw-event-month(name) +
  // tw-event-date(DD); dialect B (brick) = tw-event-date(M.D) dotted, no month span.
  for (const row of r.text.split(/<div class="tw-section"/i).slice(1)) {
    let date = null;
    const dotted = row.match(/tw-event-date">\s*(\d{1,2})\.(\d{1,2})\s*</);
    if (dotted) date = `${year}-${("0" + dotted[1]).slice(-2)}-${("0" + dotted[2]).slice(-2)}`;
    else {
      const mon = row.match(/tw-event-month">\s*([A-Za-z]+)/), day = row.match(/tw-event-date">\s*(\d{1,2})\s*</);
      if (mon && day) { const mo = MONTHS[mon[1].slice(0, 3).toLowerCase()]; if (mo) date = `${year}-${mo}-${("0" + day[1]).slice(-2)}`; }
    }
    if (!date || !date.startsWith(month)) continue;
    const am = row.match(/tw-name">\s*<a[^>]*>([\s\S]*?)<\/a>/i); if (!am) continue;
    const act = decodeEntities(stripTags(am[1])); if (!act) continue;
    const key = date + "|" + act; if (seen.has(key)) continue; seen.add(key);
    const start = (row.match(/tw-event-time">(?:\s*Show:)?\s*([^<]+)/i) || [])[1];
    const door = (row.match(/tw-event-door-time">([^<]+)/i) || [])[1];
    const priceM = row.match(/tw-price">\s*\$?([\d.]+)/);
    const urlM = row.match(/href="(https:\/\/www\.ticketweb\.com\/event\/[^"]+)"/i);
    const ev = { date, act, genre: "", start: start ? parseTime(start) : null, end: null, url: urlM ? decodeEntities(urlM[1]) : entry.url };
    if (door) { const d = parseTime(door); if (d != null) ev.doors = d; }
    if (priceM) ev.price = "$" + priceM[1];
    out.push(ev);
  }
  return out;
}
async function hTicketmaster(entry, month) {
  // Keyless: scrape the venue page's __NEXT_DATA__. pageProps.eventsJsonLD is an
  // array of schema.org MusicEvent arrays with LOCAL startDate (no API key).
  const id = (entry.backend || {}).id;
  if (!id) return null;
  const r = await get(`https://www.ticketmaster.com/venue/${id}`, BROWSER);
  const m = r.text.match(/__NEXT_DATA__[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  let j; try { j = JSON.parse(m[1]); } catch { return null; }
  const ld = ((j.props || {}).pageProps || {}).eventsJsonLD || [];
  const flat = ld.flat(2).filter((o) => o && /Event$/.test(o["@type"] || ""));
  const out = [];
  for (const o of flat) {
    const s = o.startDate || "";           // local ISO, e.g. 2026-07-05T20:00:00
    if (!s.startsWith(month)) continue;
    const hh = s.length >= 16 ? Number(s.slice(11, 13)) + Number(s.slice(14, 16)) / 60 : null;
    out.push({ date: s.slice(0, 10), act: typeof o.name === "string" ? o.name : "",
      genre: "", start: hh, end: null, url: (typeof o.url === "string" && o.url) || entry.url });
  }
  return out;
}

async function hEventbrite(entry, month) {
  // Keyless: the org "showmore" endpoint returns clean JSON (no OAuth). Paginate
  // future events; each has name.text + start.local (ISO local) + end.local.
  const id = (entry.backend || {}).id;
  if (!id) return null;
  const localHour = (iso) => (iso && iso.length >= 16 ? Number(iso.slice(11, 13)) + Number(iso.slice(14, 16)) / 60 : null);
  const out = [];
  for (let page = 1; page <= 8; page++) {
    const url = `https://www.eventbrite.com/org/${id}/showmore/?type=future&page=${page}`;
    const r = await get(url, { Accept: "application/json" });
    // showmore went 403 (CloudFront "Request blocked") in Nov 2026 for every org;
    // the organizer page still embeds the same events as "upcomingEvents" JSON.
    let j; try { j = JSON.parse(r.text); } catch { return page === 1 ? await eventbriteOrgPage(entry, month) : out; }
    const evs = (j.data || {}).events || [];
    for (const e of evs) {
      const local = e.start && e.start.local;
      if (!local || local.slice(0, 7) !== month) continue;
      if (e.status && e.status !== "live" && e.status !== "started") continue;
      out.push({ date: local.slice(0, 10), act: (e.name && e.name.text) || "", genre: "",
        start: localHour(local), end: localHour(e.end && e.end.local),
        price: e.is_free ? "free" : (e.price_range || ""), url: e.url || entry.url });
    }
    if (!(j.data || {}).has_next_page) break;
  }
  return out;
}

async function eventbriteOrgPage(entry, month) {
  const id = entry.backend.id;
  const r = await get(`https://www.eventbrite.com/o/${id}`, BROWSER);
  const t = r.text || "";
  const i = t.indexOf('"upcomingEvents":[');
  if (i < 0) return null;
  let d = 0, k = i + 17;
  for (; k < t.length; k++) { if (t[k] === "[") d++; else if (t[k] === "]" && --d === 0) break; }
  let evs; try { evs = JSON.parse(t.slice(i + 17, k + 1)); } catch { return null; }
  const hour = (hms) => (hms ? Number(hms.slice(0, 2)) + Number(hms.slice(3, 5)) / 60 : null);
  return evs.filter((e) => e.start_date && e.start_date.slice(0, 7) === month && !e.is_cancelled)
    .map((e) => {
      const start = hour(e.start_time), end = hour(e.end_time);
      return { date: e.start_date, act: e.name || "", genre: "", start,
        end: end != null && end !== start ? end : null, price: "", url: e.url || entry.url };
    });
}

async function hRhpEvents(entry, month) {
  const year = month.slice(0, 4);
  const out = [];
  for (const url of [entry.url, entry.url.replace(/\/$/, "") + "/upcoming-events/"]) {
    const r = await getPage(entry.host, url, BROWSER);
    if (!r.text) continue;
    for (const blk of selectBlocks(r.text, ".eventWrapper")) {
      const dRaw = fieldFromBlock(blk, ".eventDateListTop");
      let date = normDate(dRaw);
      if (!date && dRaw) {
        const m = String(dRaw).match(/([A-Za-z]{3,9})\s+(\d{1,2})/);
        const mo = m && MONTHS[m[1].slice(0, 3).toLowerCase()];
        if (mo) date = `${year}-${mo}-${("0" + m[2]).slice(-2)}`;
      }
      if (!date || !date.startsWith(month)) continue;
      const act = fieldFromBlock(blk, ".rhp-event__title--list") ||
                  fieldFromBlock(blk, ".rhp-event__title--grid");
      if (!act) continue;
      const tag = fieldFromBlock(blk, ".rhp-event__tagline--list") ||
                  fieldFromBlock(blk, ".rhp-event__tagline--grid") || "";
      const timeText = fieldFromBlock(blk, ".eventDoorStartDate") || "";
      const show = String(timeText).match(/Show:\s*([0-9:]+\s*[ap]\.?m?)/i);
      const doors = String(timeText).match(/Doors:\s*([0-9:]+\s*[ap]\.?m?)/i);
      const more = fieldFromBlock(blk, ".eventMoreInfo a@href");
      const buy = fieldFromBlock(blk, ".rhp-event-cta a@href");
      const price = fieldFromBlock(blk, ".rhp-event__cost-text--list") ||
                    fieldFromBlock(blk, ".rhp-event__cost-text--grid") || "";
      out.push({
        date,
        act: decodeEntities(act),
        genre: decodeEntities(tag),
        start: parseTime(show ? show[1] : timeText),
        doors: doors ? parseTime(doors[1]) : undefined,
        end: null,
        price: decodeEntities(price),
        url: (buy && !/^javascript:/i.test(buy)) ? buy : (more || url)
      });
    }
  }
  const seen = new Set();
  return out.filter((e) => {
    const k = [e.date, e.act, e.start ?? "", e.url].join("\u0001");
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function nthWeekdayDates(month, dow) {
  const [year, mon] = month.split("-").map(Number);
  const out = [];
  const d = new Date(Date.UTC(year, mon - 1, 1));
  while (d.getUTCMonth() === mon - 1) {
    if (d.getUTCDay() === dow) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}
function pushUniqueEvent(out, ev) {
  const key = [ev.date, ev.act, ev.start ?? "", ev.url || ""].join("\u0001");
  if (out.some((e) => [e.date, e.act, e.start ?? "", e.url || ""].join("\u0001") === key)) return;
  out.push(ev);
}
async function hStarryPlough(entry, month) {
  const parsed = await hRhpEvents(entry, month);
  const dated = Array.isArray(parsed) ? [...parsed] : [...((parsed || {}).dated || [])];
  const weekly = [
    {
      days: ["sun"],
      act: "Early Traditional Irish Session",
      genre: "trad Irish session",
      start: 17.5,
      end: 19,
      price: "No cover",
      url: "https://thestarryplough.com/sunday-irish-music-session/",
      note: "Official weekly page; every Sunday 5:30-7pm."
    },
    {
      days: ["mon"],
      act: "Monday Ceili",
      genre: "trad Irish",
      start: 20.75,
      end: 23,
      price: "$10 suggested donation",
      url: "https://thestarryplough.com/monday-ceili-irish-dance/",
      note: "Official weekly page; live music starts about 8:45pm."
    },
    {
      days: ["tue"],
      act: "Open Mic Night",
      genre: "open mic",
      start: 20,
      end: 23,
      price: "No cover",
      url: "https://thestarryplough.com/tuesday-open-mic-night/"
    },
    {
      days: ["thu"],
      act: "Free Funk Glory Jams",
      genre: "funk / soul / community jam",
      start: 21,
      end: 25,
      price: "No cover",
      url: "https://thestarryplough.com/free-funk-glory-jams-every-thursday/",
      note: "Official Thursday page; live funk house band 9-11pm, jam 11pm-1am. Trivia is not included."
    }
  ];
  const sundays = nthWeekdayDates(month, 0);
  const addNthSunday = (idx, ev) => {
    if (sundays[idx]) pushUniqueEvent(dated, { date: sundays[idx], ...ev });
  };
  const addLastSunday = (ev) => {
    if (sundays.length) pushUniqueEvent(dated, { date: sundays[sundays.length - 1], ...ev });
  };
  const daytimeUrl = "https://thestarryplough.com/free-daytime-shows-jams/";
  addNthSunday(0, {
    act: "East Bay Swing Jam",
    genre: "swing jam",
    start: 14,
    end: 16,
    price: "Free",
    url: daytimeUrl,
    note: "1st Sunday daytime jam from official Free Daytime Shows & Jams page."
  });
  addNthSunday(1, {
    act: "Bluegrass Jam",
    genre: "bluegrass / folk jam",
    start: 14,
    end: 16,
    price: "Free",
    url: daytimeUrl,
    note: "2nd Sunday daytime jam from official Free Daytime Shows & Jams page."
  });
  for (const idx of [1, 3]) addNthSunday(idx, {
    act: "Kids & Beginners Irish Session",
    genre: "trad Irish session",
    start: 14,
    end: 16,
    price: "No cover",
    url: daytimeUrl,
    note: "2nd and 4th Sunday daytime session from official Free Daytime Shows & Jams page."
  });
  addNthSunday(2, {
    act: "Old Time Shred Sesh",
    genre: "old-time string band jam",
    start: 14,
    end: 16,
    price: "Free",
    url: daytimeUrl,
    note: "3rd Sunday daytime jam from official Free Daytime Shows & Jams page."
  });
  addNthSunday(3, {
    act: "The Squeeze Variety with Rocksteady Berletti Show & Jam",
    genre: "accordion / Zydeco / open circle jam",
    start: 14,
    end: 16,
    price: "Free",
    url: daytimeUrl,
    note: "4th Sunday daytime show and jam from official Free Daytime Shows & Jams page."
  });
  addLastSunday({
    act: "Music with Sara Jayne & Friends",
    genre: "family music",
    start: 12.5,
    end: 13,
    price: "Donation",
    url: daytimeUrl,
    note: "Last Sunday family music from official Free Daytime Shows & Jams page."
  });
  // NOTE: removed a hardcoded 7:30pm "Starry Plough Irish Session" on the 2nd-5th
  // Sundays — it duplicated the weekly 5:30pm Early Traditional Irish Session at a wrong
  // time. The venue's printed monthly calendar and its weekly Sunday page both list ONE
  // Sunday session at 5:30pm; the 7:30 entry was a phantom. The 5:30 session is covered
  // by the weekly[] entry above.
  return { dated, weekly };
}

async function hSpotappsCalendar(entry, month) {
  const r = await getPage(entry.host, entry.url, BROWSER);
  if (!r.text) return null;
  const out = [], seen = new Set();
  for (const day of selectBlocks(r.text, ".day-card")) {
    const dm = day.match(/\bdata-date="(20\d\d-\d\d-\d\d)"/);
    const cls = day.match(/\bclass="([^"]*)"/);
    const date = dm && dm[1];
    if (!date || !date.startsWith(month) || !/\bhas-events\b/.test(cls ? cls[1] : "")) continue;
    for (const ev of selectBlocks(day, ".calendar-day-event")) {
      const act = fieldFromBlock(ev, ".ev-title");
      if (!act) continue;
      const timeText = fieldFromBlock(ev, ".ev-time") || "";
      const [startText, endText] = String(timeText).split(/\s*[-–]\s*/, 2);
      const key = [date, act, startText].join("\u0001");
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        date,
        act: decodeEntities(act),
        genre: "",
        start: parseTime(startText),
        end: endText ? parseTime(endText) : null,
        url: entry.url
      });
    }
  }
  return out;
}

async function hManual(entry, month) {
  const b = entry.backend || {};
  const weekly = Array.isArray(b.weekly) ? b.weekly : [];
  return { dated: [], weekly };
}

// Humanitix: collections.humanitix.com/<id> is an SSR page linking each show to
// events.humanitix.com/<slug>; every event page carries a keyless schema.org
// Event (name + startDate). backend.id = the collection slug (or a full URL).
async function hHumanitix(entry, month) {
  const id = (entry.backend || {}).id || "";
  const colUrl = /^https?:/.test(id) ? id : `https://collections.humanitix.com/${id}`;
  const col = await getPage(entry.host, colUrl, BROWSER);
  if (!col.text) return null;
  const slugs = [...new Set([...col.text.matchAll(/events\.humanitix\.com\/([a-z0-9-]+)/g)].map((m) => m[1]))]
    .filter((s) => s && s !== "host");
  if (!slugs.length) return null;
  const out = [];
  for (const s of slugs.slice(0, 60)) {
    const ev = await getPage(entry.host + "__" + s, `https://events.humanitix.com/${s}`, BROWSER);
    if (!ev.text) continue;
    for (const e of parseLdEvents(ev.text, month))
      out.push({ ...e, url: e.url || `https://events.humanitix.com/${s}` });
  }
  return out;
}

// ---- ticketing-platform handlers (keyless), added in the handler-maxxing pass ----

// dice.fm: venue pages SSR the event list into __NEXT_DATA__ JSON. Keyless — the
// api.dice.fm JSON API is Cloudflare-walled, but the venue page isn't. backend.id is
// the dice slug. event_start_date is an offset-aware ISO, so its HH:MM is already
// venue-local. SSR caps ~30 events (enough for one month).
function diceHour(iso) {
  const m = String(iso || "").match(/T(\d{2}):(\d{2})/);
  return m ? Number(m[1]) + Number(m[2]) / 60 : null;
}
async function hDice(entry, month) {
  const slug = entry.backend && entry.backend.id;
  if (!slug) return null;
  const url = "https://dice.fm/venue/" + slug;
  const r = await getPage(entry.host, url, BROWSER);
  if (!r.text || (r.status && r.status >= 400)) return null;
  const m = r.text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  let j; try { j = JSON.parse(m[1]); } catch { return null; }
  const prof = j && j.props && j.props.pageProps && j.props.pageProps.profile;
  if (!prof) return null;
  const events = [];
  for (const sec of (prof.sections || [])) for (const e of (sec.events || [])) events.push(e);
  const out = [], seen = new Set();
  for (const e of events) {
    const d = e.dates || {};
    const date = d.event_start_date ? String(d.event_start_date).slice(0, 10) : null;
    if (!date || !date.startsWith(month)) continue;
    const act = decodeEntities(e.name); if (!act) continue;
    const key = date + "|" + act.toLowerCase();
    if (seen.has(key)) continue; seen.add(key);
    const genre = ((e.tags_types || []).map((t) => t.title).filter(Boolean).join(", ")) || "";
    const cents = (e.price && (e.price.amount || e.price.amount_from)) || 0;
    const venue = (e.venues && e.venues[0]) || {};
    const ev = {
      date, act, genre,
      start: diceHour(d.event_start_date),
      end: diceHour(d.event_end_date),
      url: e.perm_name ? "https://dice.fm/event/" + e.perm_name : url,
    };
    const doors = diceHour(venue.doors_open_date); if (doors != null) ev.doors = doors;
    if (cents > 0) ev.price = "$" + (cents / 100).toFixed(2).replace(/\.00$/, "");
    out.push(ev);
  }
  out.sort((a, b) => a.date.localeCompare(b.date) || (a.start || 0) - (b.start || 0));
  return out;
}

// eventim-whitelabel (Eventim.US / See Tickets storefront, e.g. HopMonk Taverns). The
// venue's own site carries no shows — only a link to wl.eventim.us/<id>. That storefront
// bot-walls a bare UA but serves a clean 200 under BROWSER headers; the listing gives
// act+date (aria-label has the year) and each /event/.../<id> detail page carries ld+json
// Event (start/end/price) or Doors:/Show: labels for free shows. backend.id is the slug.
async function hEventim(entry, month) {
  const id = (entry.backend || {}).id || null;
  const base = id ? `https://wl.eventim.us/${id}` : entry.url;
  if (!base) return null;
  // multiple HopMonk venues share host=hopmonk.com — key the cache by id so they don't collide.
  const r = await getPage(entry.host + (id ? "__" + id : ""), base, BROWSER);
  if (!r.text || (r.status && r.status >= 400)) return null;
  const out = [], seen = new Set(), year = month.slice(0, 4);
  const blocks = [...r.text.matchAll(/<div id="li(\d+)" class="search-event">([\s\S]*?)<div class="clear-b">\s*<\/div>\s*<\/div>/g)];
  for (const b of blocks) {
    const eid = b[1], blk = b[2];
    let date = null;
    const al = blk.match(/aria-label="Buy tickets for .*? on ([A-Za-z]+) (\d{1,2}) (\d{4})"/);
    if (al) { const mo = MONTHS[al[1].slice(0, 3).toLowerCase()]; if (mo) date = `${al[3]}-${mo}-${("0" + al[2]).slice(-2)}`; }
    if (!date) { const ed = fieldFromBlock(blk, ".event-date"); const dm = ed && ed.match(/([A-Za-z]{3,9})\s+(\d{1,2})/); if (dm) { const mo = MONTHS[dm[1].slice(0, 3).toLowerCase()]; if (mo) date = `${year}-${mo}-${("0" + dm[2]).slice(-2)}`; } }
    if (!date || !date.startsWith(month)) continue;
    const act = decodeEntities(fieldFromBlock(blk, ".event-name") || fieldFromBlock(blk, ".hover-name") || "");
    if (!act) continue;
    const key = date + "|" + eid; if (seen.has(key)) continue; seen.add(key);
    const url = `https://wl.eventim.us/event/x/${eid}${id ? `?afflky=${id}` : ""}`;
    const ev = { date, act, genre: "", start: null, end: null, url };
    const d = await get(url, BROWSER);
    const dt = d.text || "";
    const jm = dt.match(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/i);
    if (jm) { try {
      const jj = JSON.parse(jm[1].trim());
      if (jj.startDate) ev.start = parseTime(jj.startDate);
      if (jj.endDate) ev.end = parseTime(jj.endDate);
      const off = jj.offers || {}, p = off.lowPrice || off.price;
      if (p) ev.price = "$" + String(p).replace(/^\$/, "");
    } catch {} }
    if (ev.start == null) { const sm = dt.match(/Show:\s*<\/span>\s*([\d:]+\s*[AP]M)/i); if (sm) ev.start = parseTime(sm[1]); }
    const dm2 = dt.match(/Doors:\s*<\/span>\s*([\d:]+\s*[AP]M)/i); if (dm2) ev.doors = parseTime(dm2[1]);
    out.push(ev);
  }
  return out;
}

// AEG legacy "AudienceView"-style template (e.g. thewarfieldtheatre.com). NOT the
// aegwebprod blob feed (those venues use kind:axs) and NOT the accord API. /events/all
// server-renders the full upcoming list as `.entry` cards. backend.id may override the
// list URL; defaults to <url>/events/all.
async function hAegAccord(entry, month) {
  const base = (entry.url || "").replace(/\/+$/, "");
  const listUrl = ((entry.backend || {}).id && /^https?:/.test(entry.backend.id)) ? entry.backend.id : (base + "/events/all");
  const r = await getPage(entry.host, listUrl, BROWSER);
  if (!r.text) return null;
  const out = [];
  const cards = r.text.split(/(?=<div class="entry [^"]*clearfix)/i).slice(1);
  for (const c of cards) {
    const dt = c.match(/date-time-container">([\s\S]*?)<\/div>/i);
    if (!dt) continue;
    const seg = dt[1];
    const dm = seg.match(/class="date">([\s\S]*?)(?=<span class="time"|<\/div>|$)/i);
    const date = dm ? normDate(stripTags(dm[1])) : null;
    if (!date || !date.startsWith(month)) continue;
    const am = c.match(/carousel_item_title_small">\s*<a[^>]*>([\s\S]*?)<\/a>/i);
    const act = am ? decodeEntities(stripTags(am[1])) : null;
    if (!act) continue;
    const tm = seg.match(/class="time">([\s\S]*?)$/i);
    const timeTxt = tm ? stripTags(tm[1]).replace(/^show\s*/i, "") : null;
    const um = c.match(/href="(https:\/\/[^"]*\/events\/detail\/[0-9]+)"/i);
    const axs = c.match(/href="(https:\/\/www\.axs\.com\/events\/[^"]+)"/i);
    out.push({ date, act, genre: "", start: parseTime(timeTxt), end: null, url: (axs && axs[1]) || (um && um[1]) || entry.url });
  }
  return out;
}

// Tock (exploretock.com): keyless. Data is inline in window.$REDUX_STATE on the
// embeddable iframe page /<slug>/widget/experiences. The blob isn't clean JSON, so slice
// each GA_EVENT object by a balanced-brace scan. Dates come from eventDetails.schedule[]:
// explicit .date[] one-offs + WEEK/nthWeekday .repetition[] rules expanded across the month.
const _TOCK_WD = { SUNDAY: 0, MONDAY: 1, TUESDAY: 2, WEDNESDAY: 3, THURSDAY: 4, FRIDAY: 5, SATURDAY: 6 };
function _tockBalanced(str, open) {
  const oc = str[open], cc = oc === "{" ? "}" : "]";
  let d = 0, inStr = false, q = "", esc = false;
  for (let j = open; j < str.length; j++) {
    const c = str[j];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === q) inStr = false; continue; }
    if (c === '"' || c === "'") { inStr = true; q = c; continue; }
    if (c === oc) d++; else if (c === cc) { d--; if (d === 0) return j + 1; }
  }
  return -1;
}
function _tockEvents(html) {
  const out = [], seen = new Set(), re = /"type":"GA_EVENT"/g;
  let m;
  while ((m = re.exec(html))) {
    let depth = 0, i = m.index;
    for (; i >= 0; i--) { const c = html[i]; if (c === "}") depth++; else if (c === "{") { if (depth === 0) break; depth--; } }
    if (i < 0) continue;
    const end = _tockBalanced(html, i);
    if (end < 0) continue;
    const raw = html.slice(i, end).replace(/:\s*undefined\b/g, ":null");
    let o; try { o = JSON.parse(raw); } catch { continue; }
    if (!o || seen.has(o.id)) continue;
    seen.add(o.id); out.push(o);
  }
  return out;
}
function _tockDates(ev, month) {
  const [Y, Mo] = month.split("-").map(Number);
  const lastDay = new Date(Y, Mo, 0).getDate();
  const first = `${month}-01`, last = `${month}-${String(lastDay).padStart(2, "0")}`;
  const set = new Set();
  for (const s of (ev.eventDetails && ev.eventDetails.schedule) || []) {
    for (const d of s.date || []) if (d && d.date >= first && d.date <= last) set.add(d.date);
    for (const rep of s.repetition || []) {
      if (rep.repeatsEvery !== "WEEK") continue;
      const wds = ((rep.repeatsOn && rep.repeatsOn.nthWeekday) || []).map((w) => _TOCK_WD[w.weekday]).filter((x) => x != null);
      if (!wds.length) continue;
      const from = rep.repeatsFromDate || first, until = rep.repeatsUntilDate || last;
      for (let day = 1; day <= lastDay; day++) {
        const ds = `${month}-${String(day).padStart(2, "0")}`;
        if (ds < from || ds > until) continue;
        if (wds.includes(new Date(Y, Mo - 1, day).getDay())) set.add(ds);
      }
    }
  }
  if (!set.size) { const ed = ev.eventDetails || {}; if (ed.date && ed.date >= first && ed.date <= last) set.add(ed.date); }
  return [...set].sort();
}
async function hTock(entry, month) {
  const slug = (entry.backend || {}).id;
  if (!slug) return null;
  const url = `https://www.exploretock.com/${slug}/widget/experiences`;
  const r = await getPage(entry.host, url, BROWSER);
  if (!r.text || !r.text.includes("$REDUX_STATE")) return null;
  const events = _tockEvents(r.text);
  if (!events.length) return null;
  const rows = [];
  for (const ev of events) {
    const ed = ev.eventDetails || {};
    const start = parseTime(ed.startTime || ed.time);
    const end = parseTime(ed.endTime);
    let cents = ed.priceCents;
    if (cents == null && ev.ticketPriceInformation) cents = ev.ticketPriceInformation.amountCents;
    const price = cents != null ? (cents ? `$${(cents / 100).toFixed(2).replace(/\.00$/, "")}` : "Free") : undefined;
    const act = decodeEntities(ev.name || "");
    const evUrl = `https://www.exploretock.com/${slug}/event/${ev.id}/${ev.slug || ""}`;
    for (const date of _tockDates(ev, month))
      rows.push({ date, act, genre: "", start, end: end != null ? end : null, ...(price != null ? { price } : {}), url: evUrl });
  }
  rows.sort((a, b) => a.date.localeCompare(b.date) || (a.start || 0) - (b.start || 0));
  return rows.length ? rows : null;
}

// ShoWare (accesso ShoWare) box office: keyless performancelist.asp JSON returns every
// performance (multi-date runs expanded) with LOCAL date/time strings. backend.id is a
// bare key (-> <id>.showare.com) or a full host (used verbatim). ShoWare times are
// "H:MM:SS AM/PM" — collapse the :SS before parseTime (which would read it as minutes).
const swTime = (dt) => { const m = String(dt || "").match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*([AP]M)/i); return m ? parseTime(m[1] + ":" + m[2] + " " + m[3]) : null; };
async function hShoware(entry, month) {
  const b = entry.backend || {};
  const id = String(b.id || entry.host || "").trim();
  if (!id) return null;
  const host = /\./.test(id) ? id.replace(/^https?:\/\//, "").replace(/\/.*$/, "") : `${id}.showare.com`;
  const base = `https://${host}`;
  const headers = { ...BROWSER, Referer: base + "/", "X-Requested-With": "XMLHttpRequest" };
  const out = [];
  for (let page = 1; page <= 10; page++) {
    const url = `${base}/include/widgets/events/performancelist.asp?action=perf&page=${page}&listPageSize=300`;
    const r = await get(url, headers);
    if (!r.ok || !r.text) return page === 1 ? null : out;
    let j; try { j = JSON.parse(r.text); } catch { return page === 1 ? null : out; }
    const perfs = j.performance || [];
    for (const p of perfs) {
      const dt = p.PerformanceDateTime || p.PerformanceDate || "";
      const date = normDate(dt);
      if (!date || !date.startsWith(month)) continue;
      const act = decodeEntities(p.Event || p.PerformanceName || "");
      if (!act) continue;
      const ev = { date, act, genre: "", start: swTime(dt), end: swTime(p.PerformanceEndDateTime), url: `${base}/eventperformances.asp?evt=${p.EventID}` };
      const lo = Number(p.PerformanceMinPrice), hi = Number(p.PerformanceMaxPrice);
      if (lo > 0 || hi > 0) ev.price = lo && hi && hi > lo ? `$${lo}-$${hi}` : `$${lo || hi}`;
      out.push(ev);
    }
    if (!perfs.length || (j.settings && j.settings.endOfList)) break;
  }
  return out;
}

// OvationTix / AudienceView Campus. backend.id is the numeric clientId. The keyless
// Production JSON carries no dates and trs/cal/* is Cloudflare-challenged to a bare UA,
// but the full BROWSER header set (curl fallback) gets past it. Scrape the server-rendered
// calendar web.ovationtix.com/trs/cal/<id> (grid or list template); month nav via the
// <OPTION VALUE=epoch> list on the default page.
async function hOvationtix(entry, month) {
  const id = String((entry.backend || {}).id || "").trim();
  if (!/^\d+$/.test(id)) return null;
  const [Y, M] = month.split("-").map(Number);
  const MONNAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const wantLabel = `${MONNAMES[M - 1]} ${Y}`;
  const base = `https://web.ovationtix.com/trs/cal/${id}`;
  let r = await get(base, BROWSER);
  if (!r.ok || cfChallenged(r.status, r.text) || !/Buy Tickets/i.test(r.text || "")) return null;
  let html = r.text;
  const shown = (html.match(/<OPTION VALUE='\d+' *SELECTED *>([A-Za-z]+ \d{4})</) || [])[1];
  if (shown !== wantLabel) {
    const opts = [...html.matchAll(/<OPTION VALUE='(\d+)'[^>]*>([A-Za-z]+ \d{4})</g)];
    const hit = opts.find((o) => o[2] === wantLabel);
    if (!hit) { if (opts.length) return []; }
    else { r = await get(`${base}/${hit[1]}`, BROWSER); if (!r.ok || !/Buy Tickets/i.test(r.text || "")) return null; html = r.text; }
  }
  const monthStr = `${Y}-${String(M).padStart(2, "0")}`;
  const isGrid = /class='calendar'/.test(html) && /<span class='(?:number|numberPast|numberToday)'>/.test(html);
  const events = [];
  if (isGrid) {
    const parts = html.split(/(<td valign='top' class='(?:date|datePast|dateNextMonth)' ?>)/);
    const cells = [];
    for (let i = 1; i < parts.length; i += 2) {
      const body = parts[i + 1] || "";
      const dn = body.match(/<span class='(?:number|numberPast|numberToday)'>(\d+)<\/span>/);
      if (dn) cells.push({ day: Number(dn[1]), body });
    }
    let startIdx = -1, endIdx = cells.length, seen = 0;
    for (let i = 0; i < cells.length; i++) if (cells[i].day === 1) { if (++seen === 1) startIdx = i; else { endIdx = i; break; } }
    if (startIdx < 0) startIdx = 0;
    for (const { day, body } of cells.slice(startIdx, endIdx)) {
      const date = `${monthStr}-${String(day).padStart(2, "0")}`;
      for (const blk of body.split('<div class="calendarProd">').slice(1)) {
        const pn = blk.match(/<div class="prodName">\s*([\s\S]*?)<\/div>/);
        const act = pn ? decodeEntities(pn[1]) : "";
        if (!act) continue;
        for (const a of blk.matchAll(/<a href="([^"]*?performanceId=\d+)">([^<]*)<\/a>/g)) {
          const ttxt = decodeEntities(a[2]);
          const [t1, t2] = ttxt.split(/\s*[-–]\s*/);
          const st = parseTime(t1);
          events.push({ date, act, genre: "", start: st == null ? 19.5 : st, end: t2 != null ? (parseTime(t2) ?? null) : null, url: a[1] });
        }
      }
    }
    return events;
  }
  const MON3 = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  const rows = html.split('<td class="prod dates">').slice(1);
  for (const row of rows) {
    const dcell = (row.match(/^\s*([\s\S]*?)<\/td>/) || [])[1] || "";
    const dm = dcell.match(/([A-Za-z]{3,9}),?\s+([A-Za-z]{3,9})\s+(\d{1,2})/) || dcell.match(/([A-Za-z]{3,9})\s+(\d{1,2})/);
    if (!dm) continue;
    const monTok = (dm.length === 4 ? dm[2] : dm[1]).slice(0, 3).toLowerCase();
    const dayTok = Number(dm.length === 4 ? dm[3] : dm[2]);
    if (MON3[monTok] !== M) continue;
    const link = row.match(/<td class="prod series">[\s\S]*?<a href="([^"]*production\/\d+[^"]*)">([^<]*)<\/a>/);
    const act = link ? decodeEntities(link[2]) : "";
    if (!act) continue;
    events.push({ date: `${monthStr}-${String(dayTok).padStart(2, "0")}`, act, genre: "", start: 19.5, end: null, url: link[1] });
  }
  return events;
}

// ThunderTix: keyless. The org page https://<slug>.thundertix.com/ embeds an ld+json
// ItemList of schema.org Event objects (local startDate, offers pricing, ticket url).
// slug = backend.id. Multi-day runs carry a run-close endDate (not a show end).
async function hThundertix(entry, month) {
  const b = entry.backend || {};
  const slug = b.id || (entry.url || "").replace(/^https?:\/\//, "").split(/[./]/)[0];
  if (!slug) return null;
  const base = `https://${slug}.thundertix.com`;
  const r = await getPage(entry.host, base + "/", BROWSER);
  if (!r || !r.text) return null;
  const out = [], seen = new Set();
  for (const m of r.text.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    let j; try { j = JSON.parse(m[1]); } catch { continue; }
    const list = (j && j["@type"] === "ItemList" && Array.isArray(j.itemListElement)) ? j.itemListElement : [];
    for (const li of list) {
      const ev = (li && li.item) || (li && li["@type"] === "Event" ? li : null);
      if (!ev || !ev.startDate) continue;
      const s = String(ev.startDate), date = s.slice(0, 10);
      if (!date.startsWith(month)) continue;
      const act = typeof ev.name === "string" ? ev.name.trim() : (ev.name && ev.name.text) || "";
      if (!act) continue;
      const es = ev.endDate ? String(ev.endDate) : "";
      const end = es.slice(0, 10) === date ? parseTime(es) : null;
      const of = ev.offers || {}, lo = of.lowPrice, hi = of.highPrice;
      let price = "";
      if (lo != null && hi != null) price = (+lo === +hi) ? `$${Math.round(+lo)}` : `$${Math.round(+lo)}-${Math.round(+hi)}`;
      else if (of.price != null) price = `$${Math.round(+of.price)}`;
      const url = (typeof ev.url === "string" && ev.url) || of.url || base + "/";
      const key = date + "|" + act;
      if (seen.has(key)) continue; seen.add(key);
      const rec = { date, act: decodeEntities(act), genre: "", start: parseTime(s), end, url };
      if (price) rec.price = price;
      out.push(rec);
    }
  }
  return out;
}

// Tockify (embeddable calendar): keyless ngevent API. calname = backend.id. Times are
// tz-aware: millis (UTC) + offset (ms) -> add them and read UTC fields for the local wall
// clock (correct across DST). Price is embedded in the title text.
async function hTockify(entry, month) {
  const calname = entry.backend && entry.backend.id;
  if (!calname) return null;
  const [y, m] = month.split("-").map(Number);
  const startms = Date.UTC(y, m - 1, 1) - 86400000;
  const endms = Date.UTC(y, m, 1) + 86400000;
  const url = `https://tockify.com/api/ngevent?calname=${encodeURIComponent(calname)}&startms=${startms}&endms=${endms}&view=agenda`;
  const res = await get(url, { ...BROWSER, Accept: "application/json" });
  if (!res || !res.ok || !res.text) return null;
  let data; try { data = JSON.parse(res.text); } catch { return null; }
  const events = data && Array.isArray(data.events) ? data.events : null;
  if (!events) return null;
  const localParts = (pt) => {
    if (!pt || typeof pt.millis !== "number") return null;
    const off = typeof pt.offset === "number" ? pt.offset : 0;
    const d = new Date(pt.millis + off);
    return { date: d.toISOString().slice(0, 10), hour: d.getUTCHours() + d.getUTCMinutes() / 60 };
  };
  const out = [];
  for (const ev of events) {
    const when = ev.when || {};
    const s = localParts(when.start);
    if (!s || !s.date.startsWith(month)) continue;
    const e = localParts(when.end);
    const start = when.allDay ? 0 : s.hour;
    let end = (e && !when.allDay) ? e.hour : null;
    if (end !== null && e.date !== s.date) end = null;
    if (end !== null && Math.abs(end - start) < 0.001) end = null;
    const c = ev.content || {};
    const act = decodeEntities(((c.summary && c.summary.text) || "").trim());
    if (!act) continue;
    let price;
    const pm = act.match(/\$\s?(\d+(?:\.\d+)?)(?:\s*[-–]\s*\$?\d+(?:\.\d+)?)?/);
    if (pm) price = "$" + pm[1]; else if (/\bfree\b/i.test(act)) price = "Free";
    const uid = ev.eid && ev.eid.uid;
    const tid = (ev.eid && ev.eid.tid) || when.start.millis;
    const evUrl = uid != null ? `https://tockify.com/${calname}/detail/${uid}/${tid}` : entry.url;
    const rec = { date: s.date, act, genre: "", start, end, url: evUrl };
    if (price) rec.price = price;
    out.push(rec);
  }
  out.sort((a, b) => a.date.localeCompare(b.date) || a.start - b.start);
  return out.length ? out : null;
}

// Another Planet Entertainment (APE) template — shared by billgrahamcivic.com,
// thegreekberkeley.com, thefoxoakland.com, castrotheatre.com, apeconcerts.com. The
// venue's own calendar page server-renders each show as <article class="event">:
// h2.attraction_title (act), p.event__start-date ("Thu Aug 13", yearless),
// .event__start-time ("Show: 7:00 pm"), .event__doors-open ("6:00 pm"), and a ticket
// <a> (usually Ticketmaster/AXS). KEYLESS — the listing is on the venue's own page, so
// APE venues don't need the TM Discovery key. entry.url must point at the listing page
// (most use /calendar/; castrotheatre.com lists on the site root).
async function hApe(entry, month) {
  const r = await getPage(entry.host, entry.url, BROWSER);
  if (!r.text) return null;
  const year = month.slice(0, 4);
  const out = [];
  for (const a of r.text.split(/<article class="event\b/).slice(1)) {
    const tm = a.match(/attraction_title[^"]*"[^>]*>([\s\S]*?)<\/h2>/i);
    const act = tm ? decodeEntities(stripTags(tm[1])) : ""; if (!act) continue;
    const dm = a.match(/event__start-date[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
    let date = dm ? normDate(stripTags(dm[1])) : null;
    if (!date && dm) { const m2 = stripTags(dm[1]).match(/([A-Za-z]{3,9})\s+(\d{1,2})/); if (m2) { const mo = MONTHS[m2[1].slice(0, 3).toLowerCase()]; if (mo) date = `${year}-${mo}-${("0" + m2[2]).slice(-2)}`; } }
    if (!date || !date.startsWith(month)) continue;
    const st = a.match(/event__start-time[^"]*"[^>]*>([\s\S]*?)<\//i);
    const dr = a.match(/event__doors-open[^"]*"[^>]*>([\s\S]*?)<\//i);
    const href = a.match(/href="(https?:\/\/[^"]*(?:ticketmaster|axs)[^"]*)"/i);
    const ev = { date, act, genre: "", start: parseTime(st ? stripTags(st[1]).replace(/show:?/i, "") : ""), end: null, url: href ? href[1] : entry.url };
    if (dr) { const d = parseTime(stripTags(dr[1])); if (d != null) ev.doors = d; }
    out.push(ev);
  }
  return out;
}

// Generic iCalendar (.ics) feed. backend.api|feed|id = feed URL. Handles TZID local
// wall-time (use as-is) and UTC "...Z" (convert to America/Los_Angeles via Intl, which
// shifts the date across midnight). VALUE=DATE all-day entries are skipped (no showtime).
// Unfolds RFC5545 continuation lines first. Used by DNA Lounge (US/Pacific) + Bird &
// Beckett (Google Calendar public ICS, UTC).
const icalUnfold = (t) => String(t || "").replace(/\r?\n[ \t]/g, "");
const icalDecode = (s) => decodeEntities(String(s || "").replace(/\\n/gi, " ").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\"));
function laParts(d) {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  const p = {}; for (const x of fmt.formatToParts(d)) p[x.type] = x.value;
  let hh = Number(p.hour); if (hh === 24) hh = 0;
  return { date: `${p.year}-${p.month}-${p.day}`, hour: hh + Number(p.minute) / 60 };
}
function icalStart(after) {
  // `after` = text right after "DTSTART", e.g. ";TZID=US/Pacific:20260801T213000",
  // ":20260802T023000Z", or ";VALUE=DATE:20260801".
  const m = String(after).match(/:(\d{8})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?/);
  if (!m) return null;
  const [, ymd, hh, mm, ss, z] = m;
  const date0 = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
  if (hh == null) return { date: date0, start: null };
  if (z) { const d = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8), +hh, +mm, +(ss || 0))); const lp = laParts(d); return { date: lp.date, start: lp.hour }; }
  return { date: date0, start: Number(hh) + Number(mm) / 60 };
}
async function hIcal(entry, month) {
  const b = entry.backend || {};
  const url = b.api || b.feed || b.id;
  if (!url) return null;
  const r = await get(url, BROWSER);
  if (!r.text || !/BEGIN:VEVENT/.test(r.text)) return null;
  const text = icalUnfold(r.text), out = [];
  for (const blk of text.split("BEGIN:VEVENT").slice(1)) {
    const end = blk.indexOf("END:VEVENT"); const ve = end >= 0 ? blk.slice(0, end) : blk;
    const dm = ve.match(/[\r\n]DTSTART([^\r\n]*)/) || ve.match(/^DTSTART([^\r\n]*)/);
    if (!dm) continue;
    const st = icalStart(dm[1]); if (!st || st.start == null || !st.date.startsWith(month)) continue;
    const sm = ve.match(/[\r\n]SUMMARY:([^\r\n]*)/) || ve.match(/^SUMMARY:([^\r\n]*)/);
    const act = sm ? icalDecode(sm[1]) : ""; if (!act) continue;
    const um = ve.match(/[\r\n]URL:([^\r\n]*)/);
    const dsc = ve.match(/[\r\n]DESCRIPTION:([^\r\n]*)/);
    const ev = { date: st.date, act, genre: "", start: st.start, end: null, url: um ? um[1].trim() : entry.url };
    // End time (same night; past midnight reads as 24+), and the room for a
    // feed that covers several (Alibi: Truckee + Incline Public House).
    const em = ve.match(/[\r\n]DTEND([^\r\n]*)/);
    const en = em ? icalStart(em[1]) : null;
    if (en && en.start != null) ev.end = en.date === st.date ? en.start : (en.start < st.start ? en.start + 24 : null);
    const lm = ve.match(/[\r\n]LOCATION:([^\r\n]*)/);
    if (lm) { const loc = icalDecode(lm[1]).split(/,\s*\d/)[0].trim(); if (loc) ev.note = loc; }
    if (dsc) { const pm = icalDecode(dsc[1]).match(/\$\d[\d.]*/); if (pm) ev.price = pm[0]; }
    out.push(ev);
  }
  return out;
}

// WordPress "Simple Calendar" (simcal): each <li class="simcal-event"> carries a
// data-start="<unix seconds>" and a simcal-event-title span (title often ends "$NN").
// Google-Calendar-backed, rendered server-side. Used by The Deluxe.
async function hSimcal(entry, month) {
  const r = await getPage(entry.host, entry.url || ("https://" + entry.host + "/calendar/"), BROWSER);
  if (!r.text) return null;
  const out = [];
  // Match whole <li ... data-start=...>...</li> events; a class-based selectBlocks
  // over-segments because simcal-event-details / -title share the "simcal-event" stem.
  for (const m of r.text.matchAll(/<li[^>]*\bdata-start\s*=\s*['"](\d{9,})['"][^>]*>([\s\S]*?)<\/li>/gi)) {
    const li = m[2];
    const lp = laParts(new Date(Number(m[1]) * 1000)); if (!lp.date.startsWith(month)) continue;
    const tm = li.match(/simcal-event-title[^>]*>([\s\S]*?)<\/span>/i); if (!tm) continue;
    let title = decodeEntities(stripTags(tm[1])); if (!title) continue;
    let price = null; const pm = title.match(/\$\d[\d.]*(?:\s*-\s*\$\d[\d.]*)?\s*$/);
    if (pm) { price = pm[0].trim(); title = title.slice(0, pm.index).trim(); }
    const ev = { date: lp.date, act: title, genre: "", start: lp.hour, end: null, url: entry.url };
    if (price) ev.price = price;
    out.push(ev);
  }
  return out;
}

// Bottom of the Hill: hand-coded calendar.html, one block per date anchored by
// <a ... name="YYYYMMDD">. Bands in <big class="band">, showtime in class="time"
// ("music at 8:30PM"), advance/door price in class="cover". Dark Mondays.
async function hBotH(entry, month) {
  const r = await get(entry.url || "http://www.bottomofthehill.com/calendar.html", BROWSER);
  if (!r.text) return null;
  const parts = r.text.split(/name="(\d{8})"/), out = [];
  for (let i = 1; i < parts.length; i += 2) {
    const ymd = parts[i], block = parts[i + 1] || "";
    const date = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
    if (!date.startsWith(month)) continue;
    const bands = [...block.matchAll(/class="band">([\s\S]*?)<\/big>/gi)].map((m) => decodeEntities(stripTags(m[1]))).filter(Boolean);
    if (!bands.length) continue;
    const timeTxt = [...block.matchAll(/class="time">([\s\S]*?)<\/span>/gi)].map((m) => stripTags(m[1])).join(" ");
    const stm = timeTxt.match(/music at\s*([\d:]+\s*[AP]M)/i) || timeTxt.match(/(\d{1,2}(?::\d{2})?\s*[AP]M)/i);
    const coverTxt = [...block.matchAll(/class="cover">([\s\S]*?)<\/span>/gi)].map((m) => stripTags(m[1])).join("");
    const pm = coverTxt.match(/\$\s?\d+/);
    const ev = { date, act: bands.join(" / "), genre: "", start: stm ? parseTime(stm[1]) : null, end: null, url: `http://www.bottomofthehill.com/${ymd}.html` };
    if (pm) ev.price = pm[0].replace(/\s/g, "");
    out.push(ev);
  }
  return out;
}

// SFJAZZ ACE CMS: keyless JSON at /ace-api/events/?startDate=&endDate=, but Cloudflare
// requires cookies primed from a prior GET of /calendar/ with a macOS-Safari UA. Two
// curl calls share a cookie jar. Programmed runs (not nightly); often dark Mon.
async function hSfjazz(entry, month) {
  const jar = `${process.env.TMPDIR || "/tmp"}/sfjazz-cookies.txt`;
  const UA_SAF = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
  spawnSync("curl", ["-s", "-c", jar, "-A", UA_SAF, "--max-time", "25", "https://www.sfjazz.org/calendar/"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  const api = `https://www.sfjazz.org/ace-api/events/?startDate=${month}-01&endDate=${month}-31`;
  const r = spawnSync("curl", ["-s", "-b", jar, "-c", jar, "-A", UA_SAF, "--max-time", "25", "-H", "Referer: https://www.sfjazz.org/calendar/", "-H", "Accept: application/json", api], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  let j; try { j = JSON.parse(r.stdout); } catch { return null; }
  const arr = Array.isArray(j) ? j : (j.events || j.data || []);
  const out = [];
  for (const e of arr) {
    const iso = e.eventDate || ""; if (!iso.startsWith(month)) continue;
    const hh = iso.length >= 16 ? Number(iso.slice(11, 13)) + Number(iso.slice(14, 16)) / 60 : parseTime(e.eventTimeString);
    out.push({ date: iso.slice(0, 10), act: decodeEntities(String(e.name || "")), genre: "", start: hh, end: null,
      url: e.viewDetailCtaUrl ? "https://www.sfjazz.org" + e.viewDetailCtaUrl : entry.url });
  }
  return out;
}

const HANDLERS = {
  manual: hManual,
  humanitix: hHumanitix,
  eventbrite: hEventbrite, venuepilot: hVenuepilot, ticketmaster: hTicketmaster,
  squarespace: hSquarespace, "squarespace-events": hSquarespace,
  "the-events-calendar": hWpTribe, "tribe-events": hWpTribe, wordpress: hWpTribe, "wp-json": hWpTribe,
  "rhp-events": hRhpEvents,
  "starry-plough": hStarryPlough,
  "spotapps-calendar": hSpotappsCalendar,
  "simple-events-calendar": hSimpleEventsCalendar,
  "tupelo-calendar": hTupeloCalendar,
  "cornerstone-webflow": hCornerstoneWebflow, prekindle: hPrekindle, jazzschool: hJazzschool,
  "squarespace-calendar": hSquarespaceCalendar,
  "html-list": hHtmlList, "json-map": hJsonMap, "weebly-blog": hWeeblyBlog, "yoshis": hYoshis, "elementor-events": hElementorEvents,   // semi-universal, selector-configured
  etix: hEtix, seetickets: hSeetickets, ticketweb: hTicketweb,
  wix: hWix, "wix-events": hWix,
  axs: hAxs, aeg: hAxs,
  freight: hFreight, ludus: hLudus,
  ape: hApe, "another-planet": hApe,
  dice: hDice, "dice.fm": hDice,
  "eventim-whitelabel": hEventim, eventim: hEventim, "eventim-us": hEventim, "see-tickets-us": hEventim,
  "aeg-accord": hAegAccord,
  tock: hTock,
  showare: hShoware, "accesso-showare": hShoware,
  ovationtix: hOvationtix,
  thundertix: hThundertix,
  tockify: hTockify,
  ics: hIcal, ical: hIcal,
  simcal: hSimcal, "simple-calendar": hSimcal,
  "bottom-of-the-hill": hBotH, bottomofthehill: hBotH,
  sfjazz: hSfjazz,
  _direct: hDirectHtml,
};
const TODO = {
  eventbrite: "KEYLESS: scrape org page __SERVER_DATA__ or GET /api/v3/destination/events/?organizer.id=<id> (public web has JSON-LD, no OAuth needed)",
  ticketmaster: "bot-walled web (PerimeterX) -> use free Discovery API key: app.ticketmaster.com/discovery/v2/events?venueId=<id>&apikey=",
  tessitura: "TN Express Web API (site creds) or scrape calendar JSON",
  audienceview: "AV Ovation public REST /api/v1 per tenant",
  tixr: "GET tixr.com/api groups events JSON",
  seetickets: "scrape seetickets embed / wp-json feed",
  ticketweb: "no open API; scrape ticketweb org page JSON-LD",
  image: "AGENT VISION: `--image <host>` downloads the flyer; an agent Reads it and transcribes the month cache (no OCR API key — the agent is the OCR)",
  pdf: "download; sibling .jpg + agent vision, or pdftotext -layout then parse rows",
  auth: "login-gated; manual capture only",
  instagram: "IG-only booking; manual/graph API",
};
const GENERIC = /^(wordpress|wp-json|the-events-calendar|tribe-events)$/;
function handlerFor(entry) {
  const kind = (entry.backend || {}).kind;
  if (kind && HANDLERS[kind]) return [kind, HANDLERS[kind]];
  // Compound kind ("wordpress+etix", "wordpress+seetickets+eventbrite"): dispatch to
  // the most specific vendor handler present, preferring a real ticketing vendor over
  // the generic WordPress feed (which usually 404s for these).
  if (kind && /[+]/.test(kind)) {
    const toks = kind.split("+").map((s) => s.trim());
    const pick = toks.find((t) => HANDLERS[t] && !GENERIC.test(t)) || toks.find((t) => HANDLERS[t]);
    if (pick) return [pick, HANDLERS[pick]];
  }
  if (kind && kind in TODO) return [kind, null];
  if (entry.access === "direct") return ["_direct", HANDLERS._direct];
  if (["image", "pdf", "auth"].includes(entry.access)) return [entry.access, null];
  return [kind || entry.access || "unknown", null];
}
function writeCache(host, month, dated, weekly) {
  const dir = path.join(CACHE, host);
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, month + ".json");
  const prev = fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, "utf8")) : {};
  const out = { host, month, fetched: new Date().toISOString().slice(0, 10),
    tz: "America/Los_Angeles", weekly: weekly ?? prev.weekly ?? [], dated };
  fs.writeFileSync(fp, JSON.stringify(out, null, 2) + "\n");
}
function coverage(reg) {
  const have = {}, need = {};
  for (const e of Object.values(reg)) {
    if (e.active === false) continue;
    const [kind, fn] = handlerFor(e);
    const t = fn ? have : need;
    t[kind] = (t[kind] || 0) + 1;
  }
  const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
  const rows = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]);
  console.log(`# processor coverage — ${sum(have) + sum(need)} active venues\n`);
  console.log(`COVERED (${sum(have)}):`);
  for (const [k, n] of rows(have)) console.log(`  ${String(n).padStart(4)}  ${k}`);
  console.log(`\nNEEDS PROCESSOR (${sum(need)}):`);
  for (const [k, n] of rows(need)) console.log(`  ${String(n).padStart(4)}  ${k.padEnd(22)} ${(TODO[k] || "(add handler)").slice(0, 44)}`);
}

function existingDated(host, month) {
  const fp = path.join(CACHE, host, month + ".json");
  if (!fs.existsSync(fp)) return 0;
  try { return (JSON.parse(fs.readFileSync(fp, "utf8")).dated || []).length; } catch { return 0; }
}
function cacheFresh(host, month, staleDays) {
  const fp = path.join(CACHE, host, month + ".json");
  if (!fs.existsSync(fp)) return false;
  const c = JSON.parse(fs.readFileSync(fp, "utf8"));
  if (c.month !== month) return false;
  const age = c.fetched ? Math.round((Date.now() - Date.parse(c.fetched + "T00:00:00Z")) / 86400000) : 9999;
  return age <= staleDays;
}
// Sweep every covered venue that lacks a fresh month cache, fetch with a small
// concurrency pool. `--force` refetches even fresh ones; `--stale-days N` sets the
// freshness window (default 31). Zero-network day builds want this run once/month.
// Rebuild the L4 summary for a viewed date/combo from the current L3 caches, so a
// widget reading the summary sees the sweep fill in progressively. Reuses the
// sibling build-schedule-day script (single source of assembly + music-filter logic).
function rebuildSummary(date, combo) {
  const build = path.join(path.dirname(SELF), "build-schedule-day.mjs");
  const r = spawnSync("node", [build, date, "--combo", combo, "--write"], { encoding: "utf8" });
  return r.status === 0;
}
async function fill(reg, month, { conc = 6, staleDays = 31, force = false, rebuildDate = null, combo = null, publishMs = 4000 } = {}) {
  const jobs = [];
  for (const e of Object.values(reg)) {
    if (e.active === false) continue;
    const [kind, fn] = handlerFor(e);
    if (!fn) continue;
    if (!force && cacheFresh(e.host, month, staleDays)) continue;
    jobs.push([e, kind, fn]);
  }
  const total = jobs.length;
  console.log(`fill ${month}: ${total} venues to fetch (conc ${conc})` + (rebuildDate && combo ? ` -> live-rebuild ${rebuildDate}/${combo}` : "") + `\n`);
  let ok = 0, empty = 0, err = 0, events = 0, i = 0, done = 0, dirty = false;
  const regressed = [];
  const started = new Date().toISOString();
  const mark = (running) => writeProgress(month, { month, combo, date: rebuildDate, total, done, ok, empty, err, running, started, updated: new Date().toISOString() });
  mark(true);
  // Debounced publish: coalesce many per-venue L3 writes into a handful of L4
  // rebuilds so e-ink repaints a dozen times over the sweep, not once per venue.
  const timer = setInterval(() => {
    mark(true);
    if (dirty && rebuildDate && combo) { dirty = false; rebuildSummary(rebuildDate, combo); }
  }, publishMs);
  async function worker() {
    while (i < jobs.length) {
      const [e, kind, fn] = jobs[i++];
      try {
        const dated = await fn(e, month);
        if (dated == null || dated.length === 0) {
          // A venue that produced events in earlier months and now yields nothing is
          // almost always a broken feed, not a dark month (Madrone/eventbrite, Nov 2026).
          const past = pastDated(e.host, month);
          if (past > 0) regressed.push(`${e.host} (${kind}, ${past} past)`);
        }
        if (dated == null) { empty++; console.log(`  ~ ${e.host.padEnd(30)} ${kind} -> nothing`); }
        // An empty result must NOT wipe an existing non-empty cache — curated/agent
        // data would be lost when a handler simply can't read this venue's feed. Only
        // write empty as dark-provenance when there's nothing to protect.
        else if (dated.length === 0 && existingDated(e.host, month) > 0) { empty++; console.log(`  = ${e.host.padEnd(30)} ${kind} -> 0 (kept existing)`); }
        else {
          const normalized = Array.isArray(dated) ? { dated } : (dated || { dated: [] });
          writeCache(e.host, month, normalized.dated || [], normalized.weekly);
          ok++; events += (normalized.dated || []).length + (normalized.weekly || []).length;
          dirty = true; console.log(`  + ${e.host.padEnd(30)} ${kind} -> ${(normalized.dated || []).length} dated, ${(normalized.weekly || []).length} weekly`);
        }
      } catch (err2) { err++; console.log(`  ! ${e.host.padEnd(30)} ${kind} -> ERR ${String(err2.message || err2).slice(0, 40)}`); }
      done++;
    }
  }
  await Promise.all(Array.from({ length: conc }, worker));
  clearInterval(timer);
  if (rebuildDate && combo) rebuildSummary(rebuildDate, combo);   // final catch-up
  mark(false);
  console.log(`\ndone: ${ok} cached (${events} events), ${empty} empty, ${err} errored`);
  if (regressed.length) {
    console.log(`\nREGRESSED (had events before, nothing now - fix the handler or registry):\n  ${regressed.sort().join("\n  ")}`);
    writeProgress(month, { month, combo, date: rebuildDate, total, done, ok, empty, err, running: false, started, updated: new Date().toISOString(), regressed });
  }
}
// Dated events cached for this host in months other than `month`.
function pastDated(host, month) {
  const dir = path.join(CACHE, host);
  let n = 0;
  for (const f of (fs.existsSync(dir) ? fs.readdirSync(dir) : [])) {
    const m = f.match(/^(\d{4}-\d{2})\.json$/);
    if (m && m[1] !== month) n += existingDated(host, m[1]);
  }
  return n;
}

// Aggregators with a tribe (The Events Calendar) REST feed carry venue name, website
// and geo per event, which is enough to match them to registry hosts.
const AGG_TRIBE = { "offbeatsf.com": "https://offbeatsf.com", "visitlaketahoe.com": "https://visitlaketahoe.com", "moonshineink.com": "https://www.moonshineink.com" };
// DoStuff network (dothebay.com): /events/music/YYYY/M/D page 1 holds that day's
// whole music list as schema.org microdata cards (name, venue, locality, geo, startDate).
const AGG_DOSTUFF = { "dothebay.com": "https://dothebay.com" };
async function fetchDoStuff(base, month, days) {
  const [y, m] = month.split("-").map(Number), last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const out = [];
  for (let d = 1; d <= last; d++) {
    const date = `${month}-${String(d).padStart(2, "0")}`;
    if (days && !days.includes(date)) continue;
    // A busy day spills onto ?page=2.. (25 cards per page): keep paging while a page
    // still holds this day's cards.
    for (let page = 1, hit = 1; hit && page <= 6; page++) {
    hit = 0;
    const r = await get(`${base}/events/music/${y}/${m}/${d}` + (page > 1 ? `?page=${page}` : ""), BROWSER);
    for (const card of (r.text || "").split(/<div class="ds-listing event-card/).slice(1)) {
      const link = (card.match(/data-permalink="(\/events\/(\d{4})\/(\d{1,2})\/(\d{1,2})\/[^"]+)"/) || []);
      if (!link[1] || `${link[2]}-${link[3].padStart(2, "0")}-${link[4].padStart(2, "0")}` !== date) continue;
      if (out.some((e) => e.url === base + link[1])) continue;
      hit++;
      const pick = (re) => { const x = card.match(re); return x ? decodeEntities(x[1]) : ""; };
      const start = pick(/itemprop="startDate"[^>]*content="([^"]+)"/);
      out.push({ date, act: pick(/ds-listing-event-title-text"[^>]*>([^<]+)/).slice(0, 120), start: parseTime(start.slice(11, 16)), end: null,
        venue: pick(/ds-venue-name[\s\S]*?itemprop="name">([^<]+)/), address: pick(/itemprop="streetAddress" content="([^"]*)"/),
        city: pick(/itemprop="addressLocality" content="([^"]*)"/), lat: Number(pick(/itemprop="latitude" content="([^"]*)"/)) || null,
        lon: Number(pick(/itemprop="longitude" content="([^"]*)"/)) || null, website: "", price: "", cats: ["music"], url: base + link[1] });
    }
    }
  }
  return out;
}
// tahoemusic.live (keeptahoe.live redirects here): Drupal view of local gigs,
// 20 per ?page=N in date order. Each li.TMRowClass holds "7:00PM - 10:30PM",
// "Fri. November 27", the act and "@Venue". Rows carry no town; the venue
// name says it (Palisades / Northstar), otherwise South Shore.
async function fetchTahoeMusic(month) {
  const out = [], y0 = Number(month.slice(0, 4));
  const cityOf = (v) => /palisades|olympic/i.test(v) ? "Olympic Valley" : /northstar/i.test(v) ? "Truckee"
    : /noel|tessie|caesars|harrah|harvey|nugget|bally|stateline/i.test(v) ? "Stateline" : "South Lake Tahoe";
  for (let page = 0; page < 15; page++) {
    const r = await get(`https://tahoemusic.live/?page=${page}`, BROWSER);
    const rows = (r.text || "").split(/<li class="TMRowClass">/).slice(1);
    if (!rows.length) break;
    let past = false;
    for (const row of rows) {
      const pick = (cls) => stripTags(decodeEntities((row.match(new RegExp('class="[^"]*' + cls + '[^"]*">([\\s\\S]*?)</div>\\s*(?:</div>)?')) || [])[1] || ""));
      const day = pick("TMStartTime").match(/([A-Za-z]{3,9})\s+(\d{1,2})/);
      if (!day) continue;
      const mo = MONTHS[day[1].slice(0, 3).toLowerCase()]; if (!mo) continue;
      const yr = (Number(mo) < Number(month.slice(5, 7)) - 6) ? y0 + 1 : y0;
      const date = `${yr}-${mo}-${day[2].padStart(2, "0")}`;
      if (date.slice(0, 7) > month) { past = true; break; }
      if (!date.startsWith(month)) continue;
      const [a, b] = pick("TMTimeDescription").split(/\s+-\s+/);
      const venue = pick("TMGigVenueNameClass").replace(/^@\s*/, "");
      // No address or geo in the feed: scripts/venue-geo.mjs points these rooms.
      out.push({ date, act: pick("TMGigBandNameClass").slice(0, 120), start: parseTime(a), end: parseTime(b), venue, address: "",
        city: cityOf(venue), lat: null, lon: null, website: "", price: "", cats: ["Live Music"], url: "https://tahoemusic.live/" });
    }
    if (past) break;
  }
  return out;
}

async function fetchAggregator(entry, month) {
  const dir = path.join(ROOT, "vibe/data/sources/aggregator", entry.host), file = path.join(dir, month + ".json");
  if (entry.host === "tahoemusic.live") {
    const ev = await fetchTahoeMusic(month);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ host: entry.host, month, fetched: new Date().toISOString().slice(0, 10), events: ev }, null, 1) + "\n");
    return ev.length;
  }
  if (AGG_DOSTUFF[entry.host]) {
    // --date YYYY-MM-DD[,..] refreshes only those days, keeping the rest of the month's cache.
    const days = opt("--date", null) ? String(opt("--date", null)).split(",") : null;
    const fresh = await fetchDoStuff(AGG_DOSTUFF[entry.host], month, days);
    const old = days && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).events.filter((e) => !days.includes(e.date)) : [];
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ host: entry.host, month, fetched: new Date().toISOString().slice(0, 10), events: [...old, ...fresh] }, null, 1) + "\n");
    return fresh.length;
  }
  const base = AGG_TRIBE[entry.host]; if (!base) return null;
  const [y, m] = month.split("-").map(Number), last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const out = [];
  let url = `${base}/wp-json/tribe/events/v1/events?start_date=${month}-01&end_date=${month}-${last}%2023:59&per_page=100`;
  for (let page = 0; url && page < 30; page++) {
    const r = await get(url, BROWSER);
    let j; try { j = JSON.parse(r.text || ""); } catch { break; }
    for (const e of j.events || []) {
      const v = e.venue || {};
      out.push({ date: e.start_date.slice(0, 10), act: decodeEntities(e.title).slice(0, 120), start: parseTime(String(e.start_date).slice(11, 16)), end: parseTime(String(e.end_date || "").slice(11, 16)),
        venue: decodeEntities(v.venue || ""), address: v.address || "", city: v.city || "", lat: v.geo_lat ?? null, lon: v.geo_lng ?? null,
        website: v.website || "", price: decodeEntities(e.cost || ""), cats: (e.categories || []).map((c) => c.name), url: e.url });
    }
    url = j.next_rest_url || null;
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, month + ".json"), JSON.stringify({ host: entry.host, month, fetched: new Date().toISOString().slice(0, 10), events: out }, null, 1) + "\n");
  return out.length;
}

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? (args[i + 1] ?? true) : d; };
const reg = loadRegistry();

if (opt("--aggregator", null)) {
  // Aggregator leads cache: vibe/data/sources/aggregator/<host>/<YYYY-MM>.json.
  // Not merged into venue caches (aggregators misdate small shows); build-schedule-day
  // diffs it against the venue feeds and prints/flags what they missed.
  const host = opt("--aggregator", null);
  const month = args.find((a) => /^\d{4}-\d{2}$/.test(a)) || new Date().toISOString().slice(0, 7);
  const n = await fetchAggregator(reg[host] || { host }, month);
  console.log(n == null ? `${host}: no aggregator processor` : `${host}: ${n} events cached for ${month}`);
} else if (args.includes("--coverage")) {
  coverage(reg);
} else if (args.includes("--fill")) {
  // --rebuild <YYYY-MM-DD> --combo <c> turns the sweep into a live progressive fill:
  // it republishes that summary every --publish ms and writes a progress marker
  // (vibe/data/sources/_refresh/<month>.json) the widget polls for "updating N/M".
  const rebuildDate = opt("--rebuild", null);
  const month = args.find((a) => /^\d{4}-\d{2}$/.test(a)) || (rebuildDate ? rebuildDate.slice(0, 7) : new Date().toISOString().slice(0, 7));
  await fill(reg, month, { conc: Number(opt("--conc", 6)), staleDays: Number(opt("--stale-days", 31)), force: args.includes("--force"),
    rebuildDate: rebuildDate === true ? null : rebuildDate, combo: opt("--combo", null), publishMs: Number(opt("--publish", 4000)) });
} else if (opt("--image", null)) {
  // Download an image-calendar venue's flyer for an agent to read (vision path).
  const host = opt("--image", null);
  const entry = reg[host] || { host, url: "https://" + host };
  const p = await fetchCalendarImage(entry);
  console.log(p ? `${host}: calendar image -> ${p}\n  (Read this path, transcribe events, write the month cache)` : `${host}: no calendar image found on ${entry.url}`);
} else if (opt("--suggest", null)) {
  // Heuristic: detect an html-list backend.parser (item/act/date/start selectors) for a
  // server-rendered venue, so the config sweep is review-and-apply, not manual digging.
  const host = opt("--suggest", null);
  const entry = reg[host] || { host, url: "https://" + host };
  const r = await getPage(host, entry.url, BROWSER);
  const t = r.text || "";
  const DATE = /\d{4}-\d{2}-\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}/i;
  const hasDate = (b) => /(?:content|datetime)="20\d\d-\d\d-\d\d/i.test(b) || /itemprop=["']startDate["']/i.test(b) || DATE.test(stripTags(b));
  // Consider ANY repeated class as a candidate item container (plugins name them
  // mec-event / tribe / eventlist / elementor-post / entry / …, not just "event") —
  // rank by how many of its blocks carry a date, favoring granular (non-page) blocks.
  const count = {};
  for (const m of t.matchAll(/class="([^"]+)"/g)) for (const c of m[1].split(/\s+/)) if (c && !/^(container|row|col|wrapper|grid|flex|clearfix|hidden|sr-only|visually|icon|btn|button|social|share|nav|menu|footer|header|sidebar|pagination|search|filter|modal|cookie|widget|block-)/i.test(c)) count[c] = (count[c] || 0) + 1;
  const cands = Object.entries(count).filter(([, n]) => n >= 3 && n <= 80).sort((a, b) => b[1] - a[1]).map(([c]) => c);
  const fieldSel = (block, wantDate) => {
    if (wantDate) {
      const cm = block.match(/class="([^"]*)"[^>]*\b(content|datetime)="20\d\d-\d\d-\d\d/i) || block.match(/\b(content|datetime)="20\d\d-\d\d-\d\d[^>]*class="([^"]*)"/i);
      if (cm) { const attr = /datetime/i.test(cm[0]) ? "@datetime" : "@content"; const cls = (cm[1] && !/^(content|datetime)$/i.test(cm[1]) ? cm[1] : cm[2] || "").split(/\s+/)[0]; if (cls) return "." + cls + attr; }
      const tm = block.match(/<time[^>]*class="([^"]+)"[^>]*datetime="20\d\d/i); if (tm) return "." + tm[1].split(/\s+/)[0] + "@datetime";
      for (const m of block.matchAll(/<([a-z0-9]+)[^>]*class="([^"]+)"[^>]*>([\s\S]*?)<\/\1>/gi)) { const cls = m[2].split(/\s+/)[0], txt = stripTags(m[3]); if (cls && txt && DATE.test(txt) && txt.length < 44) return "." + cls; }
      return null;
    }
    const im = block.match(/<[a-z0-9]+[^>]*itemprop="name"[^>]*class="([^"]+)"|<[a-z0-9]+[^>]*class="([^"]+)"[^>]*itemprop="name"/i);
    if (im) return "." + (im[1] || im[2]).split(/\s+/)[0];
    for (const m of block.matchAll(/<([a-z0-9]+)[^>]*class="([^"]+)"[^>]*>([\s\S]*?)<\/\1>/gi)) { const cls = m[2].split(/\s+/)[0], txt = stripTags(m[3]); if (cls && /title|name|headliner|attraction|artist|event-?title|summary|heading|performer/i.test(cls) && !DATE.test(txt) && txt.length > 2 && txt.length < 90) return "." + cls; }
    const hm = block.match(/<(h[1-4])[^>]*class="([^"]+)"[^>]*>([\s\S]*?)<\/\1>/i); if (hm && stripTags(hm[3]).length > 2) return "." + hm[2].split(/\s+/)[0];
    return null;
  };
  let best = null;
  for (const c of cands) {
    const blocks = selectBlocks(t, "." + c);
    if (blocks.length < 2) continue;
    const dated = blocks.filter(hasDate);
    if (dated.length < 2 || dated.length / blocks.length < 0.4) continue;
    const med = dated.map((b) => b.length).sort((a, b) => a - b)[dated.length >> 1];
    if (med > 12000) continue;   // whole-page wrapper, not a per-event item
    const dateSel = fieldSel(dated[0], true), actSel = fieldSel(dated[0], false);
    if (!dateSel || !actSel) continue;
    if (!best || dated.length > best._n) best = { item: "." + c, act: actSel, date: dateSel.includes("@") ? [dateSel, ""] : dateSel, _n: dated.length };
  }
  if (!best) console.log(`${host}: no server-rendered event list detected`);
  else console.log(`${host}: suggested html-list config (${best._n} event blocks):\n` + JSON.stringify({ url: entry.url, access: "js-api", backend: { kind: "html-list", parser: { item: best.item, act: best.act, date: best.date } } }, null, 2));
} else if (opt("--host", null)) {
  const host = opt("--host", null);
  const month = args.find((a) => /^\d{4}-\d{2}$/.test(a));
  const entry = reg[host] || { host, url: "https://" + host, access: "direct" };
  const [kind, fn] = handlerFor(entry);
  if (!fn) console.log(`${host}: no processor for '${kind}'. ${TODO[kind] || ""}`);
  else {
    const dated = await fn(entry, month);
    if (dated == null) console.log(`${host}: ${kind} handler returned nothing (JS/blocked?). ${TODO[kind] || ""}`);
    else {
      const normalized = Array.isArray(dated) ? { dated } : (dated || { dated: [] });
      // Same guard as --fill: an empty result never wipes a non-empty cache.
      if (!(normalized.dated || []).length && !(normalized.weekly || []).length && existingDated(host, month) > 0 && !args.includes("--force"))
        console.log(`${host}: ${kind} -> 0 (kept existing ${existingDated(host, month)}; --force to overwrite)`);
      else writeCache(host, month, normalized.dated || [], normalized.weekly);
      if (normalized.dated?.length || normalized.weekly?.length || !(existingDated(host, month) > 0)) console.log(`${host}: ${kind} -> ${(normalized.dated || []).length} dated, ${(normalized.weekly || []).length} weekly events cached for ${month}`);
    }
  }
} else {
  console.log("usage: venue-fetch.mjs --coverage | --host <host> <YYYY-MM>");
}
