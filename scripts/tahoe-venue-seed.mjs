#!/usr/bin/env node
// One-shot seeder for the Lake Tahoe live-music venue registry (same shape as
// portland-venue-seed.mjs). Writes docs/source-registry/venue/<city>/<hood>/<host>/source.json
// for each venue below IF it does not already exist (never clobbers hand-verified entries).
// backend.kind is left unset so detect-backend.mjs classifies from the OWN page.
//
// Coverage plan: the South Shore casino rooms and bars are well listed by the
// visitlaketahoe.com tribe feed and the North Shore / Truckee by moonshineink.com
// (both `venue-fetch --aggregator`), so this list is the rooms whose own calendar
// is the better source. Domains were checked for a live page with the venue's own
// <title> (Nov 2026); parked or JS-only shells were left out.
//   preset: build-schedule-day --preset lake-tahoe
import fs from "node:fs";
import path from "node:path";
const ROOT = "/storage/emulated/0/berry-os";
const REG = path.join(ROOT, "docs/source-registry/venue");

// host | name | city | hood | address | genre | url
const V = [
  ["crystalbaycasino.com", "Crystal Bay Casino (Crown Room / Red Room)", "crystal-bay", "north-shore", "14 NV-28, Crystal Bay, NV", "rock / jam / touring", "https://www.crystalbaycasino.com/"],
  ["moodysbistro.com", "Moody's Bistro Bar & Beats", "truckee", "downtown", "10007 Bridge St, Truckee, CA", "jazz / blues / funk", "https://www.moodysbistro.com/"],
  ["barofamerica.com", "Bar of America", "truckee", "downtown", "10040 Donner Pass Rd, Truckee, CA", "rock / cover / dance", "https://www.barofamerica.com/"],
  ["truckeetavern.com", "Truckee Tavern & Grill", "truckee", "downtown", "10009 Bridge St, Truckee, CA", "acoustic / local", "https://www.truckeetavern.com/"],
  ["alibialeworks.com", "Alibi Ale Works", "truckee", "downtown", "10069 Bridge St, Truckee, CA", "local / acoustic / bluegrass", "https://alibialeworks.com/"],
  ["cottonwoodrestaurant.com", "Cottonwood Restaurant", "truckee", "hilltop", "10142 Rue Hilltop, Truckee, CA", "jazz / acoustic / dinner", "https://www.cottonwoodrestaurant.com/"],
  ["riverranchlodge.com", "River Ranch Lodge", "tahoe-city", "alpine-meadows", "2285 River Rd, Tahoe City, CA", "local / patio", "https://www.riverranchlodge.com/"],
  ["garwoods.com", "Gar Woods Grill & Pier", "carnelian-bay", "north-shore", "5000 N Lake Blvd, Carnelian Bay, CA", "local / dj / apres", "https://www.garwoods.com/"],
  ["palisadestahoe.com", "Palisades Tahoe", "olympic-valley", "village", "1960 Olympic Valley Rd, Olympic Valley, CA", "apres / festival", "https://www.palisadestahoe.com/"],
  ["laketahoealeworx.com", "Lake Tahoe AleWorX", "south-lake-tahoe", "the-y", "2050 Lake Tahoe Blvd, South Lake Tahoe, CA", "local / free nightly", "https://laketahoealeworx.com/"],
  ["mcpstaphousetahoe.com", "McP's Taphouse Grill", "south-lake-tahoe", "stateline-area", "4125 Lake Tahoe Blvd, South Lake Tahoe, CA", "rock / blues / nightly", "https://mcpstaphousetahoe.com/"],
  ["goldennugget.com", "Golden Nugget Lake Tahoe", "stateline", "casino-core", "50 US-50, Stateline, NV", "touring / casino", "https://www.goldennugget.com/lake-tahoe/"],
  ["tahoeblueeventcenter.com", "Tahoe Blue Event Center", "stateline", "casino-core", "Stateline, NV", "arena / touring", "https://www.tahoeblueeventcenter.com/"],
];

let wrote = 0;
for (const [host, name, city, hood, address, genre, url] of V) {
  const dir = path.join(REG, city, hood, host), f = path.join(dir, "source.json");
  if (fs.existsSync(f)) continue;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ host, type: "venue", name, city, hood, address, url, access: "direct", genre, active: true,
    notes: "Seeded Nov 2026 (tahoe-venue-seed.mjs); backend from detect-backend." }, null, 2) + "\n");
  wrote++;
}
console.log(`tahoe seed: ${wrote} new of ${V.length}`);
