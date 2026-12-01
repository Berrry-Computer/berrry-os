# Safer routing: risk inside the router

Status: **design, later work** (November 2026). The first version is in
the app: a risk layer plus re-ranking Valhalla's alternate routes on the
phone. This doc is about the next step, making the routing server weigh
risk itself. Overview deck: `vibe/data/ui/safe-map/pages.json`.

## What counts as risk

Only incidents, scored per ~150 m cell, separately for walking and driving
and for day and night. Never income, housing or who lives in an area.

```
walk   violent crime: assault, robbery,
       homicide, rape, weapons
       open-air drug use: 311 needle and
       drug-activity reports, public drug
       incidents (not arrest counts alone)
drive  carjacking, robbery at stops and
       lights, car break-ins, road rage
both   a spike: a cell well above its own
       normal level counts more for a while
```

Every score carries its reason ("3 carjackings / 90 days, mostly at
night"), and the map shows it when you tap a cell.

## The problem with re-ranking

Re-ranking only picks among routes the server already found. Public
Valhalla returns at most 3, and all three often go through the same
hot block because it sits on the only fast street.

```
 A ●━━━━━━━━━━━━━━━━━┓      route 1
   ┃       ▓▓▓▓      ┃      route 2
   ┗━━━━━━━▓▓▓▓━━━━━━● B    route 3
           ▓▓▓▓
   all three cross ▓; a safe route one
   block north is never offered
```

To get that route, risk has to be part of the cost while the server
searches, not applied after.

## Options

### A. Keep public Valhalla, re-rank on the phone (shipped)

```
phone ── alternates:2 ──► valhalla1.osm.de
      ◄── up to 3 routes
score each: time + k * sum(risk * meters)
```

- Pro: nothing to host; works today, every city.
- Pro: `exclude_polygons` gives hard avoidance for the worst cells.
- Con: can only choose among what Valhalla found (picture above).
- Con: exclude is all or nothing. Too many polygons and there is no
  route at all, or a huge detour.
- Con: public server, fair-use limits, can go down.

### B. Public Valhalla + detour waypoints

When every alternate crosses a hot cell, the phone adds a waypoint
beside the cell and asks again.

```
           w (waypoint, one cell north)
 A ●━━━━━━━┏━━━━━┓━━━━━━● B
           ┃▓▓▓▓▓┃
           ▓▓▓▓▓▓▓
 ask A → w → B, score it with the others
```

- Pro: still nothing to host; a few lines in `lib/_route.js`.
- Pro: finds the "one block over" route in most grid cities.
- Con: 2-4 extra requests per route, slow on a phone network.
- Con: guessing where to put the waypoint; bad guesses make loops.
- Con: still a workaround, not a real cost.

### C. Self-hosted GraphHopper with custom models

GraphHopper takes a custom model with each request, and the model can
name GeoJSON areas sent in the same request:

```json
"custom_model": {
  "priority": [
    {"if": "in_avoid",   "multiply_by": "0.1"},
    {"if": "in_caution", "multiply_by": "0.5"}
  ],
  "areas": {"type": "FeatureCollection", "features": [
    {"id": "avoid",   "type": "Feature", "geometry": {...}},
    {"id": "caution", "type": "Feature", "geometry": {...}}
  ]}
}
```

```
phone: risk.json → merge cells into 2
       multipolygons (avoid, caution)
       for this mode + day/night
   │
   ▼ POST /route {points, profile, custom_model}
GraphHopper (Bay Area graph, flexible mode)
   │
   ▼ one route, already routed around risk
```

- Pro: risk is a real cost during the search. Finds the block-over
  route, and trades risk against time smoothly.
- Pro: per request, so walk/drive and day/night are just different
  areas. Risk data can change hourly with no rebuild.
- Pro: Apache-2.0, a well-known server, foot/bike/car profiles.
- Con: we have to host it: a Java server with a few GB of RAM for a
  Bay Area extract, imports when OSM changes.
- Con: per-request models need flexible mode (no contraction
  hierarchies), so routes take longer to compute. Fine for city
  distances, slow for long drives.
- Con: many small polygons slow it down; the phone must merge cells
  into a few shapes first.
- Con: turn instructions differ from Valhalla's;
  `_directions.js` needs a second parser.
- Note: the hosted GraphHopper API also takes custom models; check
  which plan allows it before counting on it.

### D. Self-hosted Valhalla with risk as speeds

Valhalla has no per-request cost for areas, but it reads traffic
speeds per road segment, and live traffic can be updated while it
runs. Writing a slower speed on risky segments makes it avoid them.

```
risk.json ──► map cells to edge ids ──► traffic.tar
                                         │ (updated live)
phone ── same request as today ──► our Valhalla
```

- Pro: the phone code stays the same (same API, same instructions).
- Pro: traffic data can be updated without a rebuild.
- Con: traffic speeds only affect driving. Walking ignores them, and
  walking is where risk matters most.
- Con: one speed for everyone: no day/night or user setting per
  request without several servers.
- Con: mapping cells to edges is our own tool to write and keep up.

### E. OSRM with risk in segment speeds

Bake risk into segment speeds and re-run OSRM's `customize` step,
which takes minutes for a region.

- Pro: the fastest routing of all; foot profile uses speeds too.
- Con: fixed weights: one dataset per mode x day/night (4 servers or
  restarts), and risk only changes at the next customize run.
- Con: different API and instructions again.

### F. Route on the phone

Our own A* over a city graph, cost = time + risk.

- Pro: offline, works on the Kindle, total control.
- Con: a city graph is tens of MB, and routing in QuickJS on the
  phone is slow; driving across a region is out of reach.
- Con: turn instructions, ramps and exits would all be ours to write.

## Comparison

```
            risk in   per      walk  host  phone
            search    request              work
A re-rank   no        yes      yes   no    small
B waypoint  partly    yes      yes   no    small
C GH model  yes       yes      yes   yes   medium
D V speeds  yes       no       no    yes   none
E OSRM      yes       no       yes   yes   medium
F on-phone  yes       yes      yes   no    large
```

## Recommendation

1. Skip B (decided November 29, 2026): the next step is a different
   routing server, so waypoint tricks on the public one aren't worth it.
2. C for walking in the Bay Area: GraphHopper on a small VM, the
   phone sends merged areas. Valhalla stays the fallback when our
   server is down, and stays the router for long drives.
3. Skip D and E: D can't do walking, E can't do per-request settings.
4. F only if offline routing becomes a goal on its own (Kindle).

## Open questions

- Where to host C: an Ascii Box, or a small always-on VM. Needs a
  public HTTPS endpoint and a key so it isn't an open router.
- How many polygons C takes before it gets slow, measured on a real
  Bay Area graph.
- Whether to send risk areas from the phone, or keep `risk.json` on
  the server and send only mode + time. The second sends less data,
  but the user's own avoid marks must still come from the phone.

## Status (November 29, 2026)

Option A is built and on the phone:

```
scripts/build-risk.mjs   DataSF incidents + 311 needles
  -> data/summary/sf__risk/risk.json  (1,377 cells)
lib/_risk.js             score, why, routeScore,
                         excludes, marks
lib/_route.js routeSafe  fastest vs alternates,
                         worst cells excluded
map@full                 hatched = avoid, dotted =
                         caution, Risk on/off, tap a
                         cell: why + Avoid / OK
_directions.js           "Safer: 3 hotspots · fastest
                         37 min (9)", "⚠ Busy area
                         ahead · stay on X"
```

Checked in test renders: Union Square to 16th & Mission on foot takes
43 min across 3 hotspots instead of 37 min across 9; driving at night
from Union Square to Civic Center goes around both hot cells. Not yet
checked on a real walk with GPS, or at night on the phone.

## Remaining work

Routing
- At 20:00 and 06:00 the day/night switch changes the route's cache
  key, so a trip in progress re-routes. Keep the route a trip started
  with until it ends.
- When no alternate is safer, the line says "⚠ N hotspots on route"
  but offers nothing else; C is the answer there.
- Self-hosted GraphHopper (option C), per the recommendation above.

Data
- Rebuild daily. `build-risk.mjs` is a one-shot script; it needs a
  background job (`docs/background-jobs.md`) or a Box cron, plus
  `risk.reload()` in the app when risk.json changes.
- More cities. SF, Oakland and Berkeley are built (below). Walnut
  Creek and the rest of Contra Costa publish no incident feed found so
  far. Each new city needs its own category mapping in the builder.
- Car break-ins are undercounted: many vehicle-larceny reports have no
  coordinates and are dropped.
- 311 has no drug-activity request type, only needle reports, and its
  time is when the report was filed.
- No road-rage field exists; road rage is not counted.

East Bay (built November 29, 2026)
- Oakland: data.oaklandca.gov CrimeWatch, 90 days (Socrata ppgh-7dqv),
  points included. Classified by description, not crimetype: HOMICIDE
  holds ~140 "SC UNEXPLAINED DEATH" a quarter (where a body is found),
  which made a hospital block look like a murder scene. No 311 needle
  data; about 1 in 6 rows has no location and is dropped.
- Berkeley: BPD Transparency Hub, Berkeley_PD_Cases_2016_to_Current
  (ArcGIS). One row per charge (deduped per case + type), block
  addresses only, geocoded with the US Census batch geocoder (cached in
  data/sources/geocode/census.json; intersections match too). The
  "BPD_*" services on services1.arcgis.com/WHM6qC35aMtyAAlN are Boise,
  not Berkeley.
- One 0-9 scale for every city built in the same run, so Berkeley's
  worst blocks reach 6-7 (caution) where SF's Tenderloin is 9. Build
  the cities together: `node scripts/build-risk.mjs` (all three).

Map
- Hatching is drawn over the street labels; drawing it between the
  tile fills and the labels needs a hook in lib/_maprender.js.
- Marks are per cell and stay on this phone (data/risk/marks.json).
  No drawn shapes yet, and no sharing.
- The overview fits the whole route, at zoom 13-14 the hatching is
  light; fine for now, worth a look on the panel.
