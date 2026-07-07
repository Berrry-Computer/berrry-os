#!/usr/bin/env node
// Box-side renderer for JS-rendered venues (the ~20-30 the plain fetch can't read:
// tock/wix/ovationtix-API/salesforce/etc). It does ONE thing: load each URL in real
// Chrome, wait for the client-rendered event list, and write the post-JS HTML into the
// SAME L1 page cache the rest of the pipeline reads (sources/_pages/<host>.html). Then
// `venue-fetch --host <host>` / `--suggest` parse it with the normal html-list/vendor
// selectors — no new parsing code, Puppeteer is just a fetch replacement.
//
// Runs on the Ascii Box (has real Chrome), NOT on-device. Setup + flow: see
// docs/source-registry/README.md "Puppeteer (JS-rendered tail)".
//
//   node scripts/puppeteer-render.mjs --hosts a.com,b.com [--wait 4000] [--sel ".event"]
//   node scripts/puppeteer-render.mjs --kinds tock,wix,ovationtix        # from registry
//   node scripts/puppeteer-render.mjs --list render.json                 # [{host,url,sel?}]
//
// After rendering on the Box, sync the HTML to the device page cache (sources/ is
// gitignored), e.g.:  adb push .../_pages/<host>.html /sdcard/berry-os/vibe/data/sources/_pages/
import fs from "node:fs";
import path from "node:path";

const ROOT = process.env.VIBE_ROOT || "/storage/emulated/0/berry-os";
const REG = path.join(ROOT, "docs/source-registry/venue");
// Output dir is overridable (VIBE_PAGES) so this can run on the Box, which has no
// device paths — render there, then sync the HTML back to the device page cache.
const PAGES = process.env.VIBE_PAGES || path.join(ROOT, "vibe/data/sources/_pages");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

function walk(dir, hit) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); e.isDirectory() ? walk(p, hit) : hit(p); } }
function loadRegistry() { const out = []; walk(REG, (p) => { if (path.basename(p) === "source.json") out.push(JSON.parse(fs.readFileSync(p, "utf8"))); }); return out; }

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? (args[i + 1] ?? true) : d; };
const waitMs = Number(opt("--wait", 4500));
const selWait = opt("--sel", null);

// Resolve the target list from --hosts / --kinds / --list.
let targets = [];
if (opt("--list", null)) targets = JSON.parse(fs.readFileSync(opt("--list", null), "utf8"));
else if (opt("--hosts", null)) targets = String(opt("--hosts", null)).split(",").map((h) => ({ host: h.trim(), url: "https://" + h.trim() }));
else if (opt("--kinds", null)) {
  const kinds = new Set(String(opt("--kinds", null)).split(","));
  targets = loadRegistry().filter((e) => e.active !== false && kinds.has((e.backend || {}).kind)).map((e) => ({ host: e.host, url: e.url || "https://" + e.host }));
}
else {
  // Default: every venue flagged `backend.render:true` — the curated set that needs a
  // browser (JS-rendered event list). Grows as venues are confirmed render-only.
  targets = loadRegistry().filter((e) => e.active !== false && (e.backend || {}).render).map((e) => ({ host: e.host, url: e.url || "https://" + e.host }));
}
if (!targets.length) { console.error("no targets — set backend.render:true on venues, or use --hosts a.com,b.com | --kinds tock,wix | --list f.json"); process.exit(1); }

// puppeteer (bundled Chromium) or puppeteer-core + a system Chrome via
// PUPPETEER_EXECUTABLE_PATH — whichever the Box has.
let puppeteer, launchOpts = { headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"] };
try { puppeteer = (await import("puppeteer")).default; }
catch { try { puppeteer = (await import("puppeteer-core")).default; if (process.env.PUPPETEER_EXECUTABLE_PATH) launchOpts.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH; } catch { console.error("install: npm i puppeteer  (or puppeteer-core + PUPPETEER_EXECUTABLE_PATH=/path/to/chrome)"); process.exit(1); } }

fs.mkdirSync(PAGES, { recursive: true });
const browser = await puppeteer.launch(launchOpts);
let ok = 0, fail = 0;
for (const t of targets) {
  const page = await browser.newPage();
  try {
    await page.setUserAgent(UA);
    await page.setViewport({ width: 1280, height: 2000 });
    await page.goto(t.url, { waitUntil: "networkidle2", timeout: 45000 });
    if (t.sel || selWait) { try { await page.waitForSelector(t.sel || selWait, { timeout: 12000 }); } catch {} }
    await new Promise((r) => setTimeout(r, waitMs));   // let late XHR event lists settle
    const html = await page.content();
    const safe = String(t.host).replace(/[^a-z0-9.-]/gi, "_");
    fs.writeFileSync(path.join(PAGES, safe + ".html"), html);
    fs.writeFileSync(path.join(PAGES, safe + ".json"), JSON.stringify({ url: t.url, status: 200, fetched: new Date().toISOString(), rendered: true }) + "\n");
    ok++; console.log(`  + ${t.host.padEnd(30)} ${html.length} bytes rendered`);
  } catch (e) { fail++; console.log(`  ! ${t.host.padEnd(30)} ${String(e.message || e).slice(0, 50)}`); }
  finally { await page.close(); }
}
await browser.close();
console.log(`\nrendered ${ok} pages, ${fail} failed -> ${PAGES}`);
console.log("next: venue-fetch --suggest <host> to detect selectors, then --host <host> <YYYY-MM> to cache");
