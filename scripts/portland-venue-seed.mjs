#!/usr/bin/env node
// One-shot seeder for the Portland live-music venue registry. Writes a
// data/source-registry/venue/portland/<hood>/<host>/source.json for each venue
// below IF it does not already exist (never clobbers hand-verified entries).
// backend.kind is left unset so detect-backend.mjs classifies from the OWN page.
import fs from "node:fs";
import path from "node:path";
const ROOT = "/storage/emulated/0/berry-os";
const REG = path.join(ROOT, "data/source-registry/venue/portland");

// host | name | hood | address | genre
const V = [
  ["dougfirlounge.com","Doug Fir Lounge","buckman","830 E Burnside St, Portland, OR","indie / rock / touring"],
  ["bunksandwiches.com","Bunk Bar","central-eastside","1028 SE Water Ave, Portland, OR","indie / punk / local"],
  ["whiteowlsocialclub.com","White Owl Social Club","central-eastside","1305 SE 8th Ave, Portland, OR","rock / metal / dj / patio"],
  ["aladdin-theater.com","Aladdin Theater","brooklyn","3017 SE Milwaukie Ave, Portland, OR","folk / roots / seated / touring"],
  ["turnturnturnpdx.com","Turn! Turn! Turn!","king","8 NE Killingsworth St, Portland, OR","indie / eclectic / all-ages"],
  ["wonderballroom.com","Wonder Ballroom","eliot","128 NE Russell St, Portland, OR","indie / rock / touring"],
  ["mississippistudios.com","Mississippi Studios","boise","3939 N Mississippi Ave, Portland, OR","indie / singer-songwriter"],
  ["the1905jazz.club","The 1905","boise","830 N Shaver St, Portland, OR","jazz"],
  ["polarishall.com","Polaris Hall","kenton","635 N Killingsworth Ct, Portland, OR","eclectic / indie / roots"],
  ["roselandpdx.com","Roseland Theater","old-town","8 NW 6th Ave, Portland, OR","rock / hip-hop / touring"],
  ["jacklondonrevue.com","Jack London Revue","downtown","529 SW 4th Ave, Portland, OR","jazz / soul / funk"],
  ["kellysolympian.com","Kelly's Olympian","downtown","426 SW Washington St, Portland, OR","rock / punk / local"],
  ["hawthornetheatre.com","Hawthorne Theatre","sunnyside","1507 SE Cesar E Chavez Blvd, Portland, OR","metal / punk / rock"],
  ["albertarosetheatre.com","Alberta Rose Theatre","vernon","3000 NE Alberta St, Portland, OR","roots / acoustic / variety / seated"],
  ["albertastreetpub.com","Alberta Street Pub","vernon","1036 NE Alberta St, Portland, OR","folk / acoustic / local"],
  ["secretsociety.net","The Secret Society","eliot","116 NE Russell St, Portland, OR","jazz / swing / soul"],
  ["bossanovaballroom.com","Bossanova Ballroom","buckman","722 E Burnside St, Portland, OR","dance / latin / eclectic"],
  ["thelovecraftbar.com","The Lovecraft Bar","buckman","421 SE Grand Ave, Portland, OR","goth / darkwave / dj"],
  ["rontoms.net","Rontoms","buckman","600 E Burnside St, Portland, OR","bar / indie (patio)"],
  ["theoldchurch.org","The Old Church Concert Hall","downtown","1422 SW 11th Ave, Portland, OR","acoustic / classical / folk / seated"],
  ["twilightcafebar.com","Twilight Cafe & Bar","south-tabor","1420 SE Powell Blvd, Portland, OR","punk / metal / local"],
  ["duffsgarage.com","Duff's Garage","montavilla","2530 NE 82nd Ave, Portland, OR","blues / roots / rockabilly"],
  ["thefixinto.com","The Fixin' To","st-johns","8218 N Lombard St, Portland, OR","punk / rock / local"],
  ["kentonclub.com","Kenton Club","kenton","2025 N Kilpatrick St, Portland, OR","rock / dive / local"],
  ["clintonsttheater.com","Clinton Street Theater","hosford-abernethy","2522 SE Clinton St, Portland, OR","film / occasional live music"],
  ["thegetdownpdx.com","The Get Down","montavilla","615 SE Alder St, Portland, OR","hip-hop / dj / all-ages"],
  ["analogpdx.com","Analog Cafe & Theater","buckman","720 SE Hawthorne Blvd, Portland, OR","punk / metal / local"],
  ["thegoodwillsociety.com","No Fun Bar","central-eastside","1709 SE Hawthorne Blvd, Portland, OR","dj / dance / dive"],
];

let created = 0, skipped = 0;
for (const [host, name, hood, address, genre] of V) {
  const dir = path.join(REG, hood, host);
  const file = path.join(dir, "source.json");
  if (fs.existsSync(file)) { skipped++; continue; }
  fs.mkdirSync(dir, { recursive: true });
  const entry = {
    host, type: "venue", name, city: "portland", hood, address,
    url: `https://${host}/`, access: "unknown", genre, active: true,
    notes: "Seeded into Portland registry; backend classified from own page by detect-backend.",
  };
  fs.writeFileSync(file, JSON.stringify(entry, null, 2) + "\n");
  created++;
  console.log("created", host, "->", hood);
}
console.log(`\ndone: ${created} created, ${skipped} already existed`);
