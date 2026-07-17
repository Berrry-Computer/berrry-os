# Data Organization: queries, sources, summaries

How research/plan data for the map and schedule widgets is laid out under
`vibe/data/`. Two tiers with different keys: rigid `sources/` (raw captures,
fanned out so nothing collides) and query-shaped `summary/` (the human-facing
answer for a day/topic).

The widgets themselves take a `path` param to the JSON file — see the resolution
contract in the widget source, don't re-document it here:

- `vibe/android/eink/minimal_phone/apps/internet/schedule@full/index.js`
- `vibe/android/eink/minimal_phone/apps/internet/map@full/index.js`

For **where to look** (the source catalog — which venues/sites/APIs to sweep, and how
to hit each), see the registry at `docs/source-registry/` — a folder tree keyed
`type/city/hood/host`, i.e. the `sources/` spine below modulo the date.

## Tiers

```
vibe/data/
  sources/   date / city / hood / <full-domain> / <query>.json
  summary/   <query-shaped slug> / { meta, schedule, map, ... }.json
```

## Local Query Workflow

For local, location-aware requests such as "live music today", nearby food,
weather, maps, transit, or venue plans, use the same provider and data path the
widgets use. Do not answer only from chat memory when the result is likely to be
reused by `app.food@full`, `app.schedule@full`, or `app.map@full`. The normal
end state is: refreshed summary files, provider verification, an optional
testbed render, a concise prose answer, and a modal widget launcher for the
updated data.

1. Get the device location first:

   ```bash
   python3 scripts/vibe-data location get
   python3 scripts/vibe-data location get --src gps
   python3 scripts/vibe-data location get --src network
   ```

   The script calls the running app's `claude_bridge` service, which dispatches
   to `vibe/android/eink/minimal_phone/data/providers/location/index.js`. The
   provider returns `{lat,lng,acc,time,age,provider,src}` from Android
   LocationManager. In widgets, use `require('location').get(env)` for the best
   last-known fix and `getFresh(env)` when the UI can accept a live upgrade.

2. Resolve the query dimensions:

   - local date in the location's timezone, city, hood or radius inferred from
     the location
   - topic (`live-music`, `food-now`, `weather`, etc.)
   - audience or constraints if the user gave any
   - source registry entries under `docs/source-registry/` when applicable

   For "today", "tonight", or "tomorrow", convert from the device/location
   timezone before choosing the `summary/<date>/` folder. Do not use UTC as the
   local event date. Example: `2026-07-13T02:43Z` in San Francisco is still
   Sunday `2026-07-12` local time.

   For venue/event queries, check the per-venue descriptor first:

   ```text
   docs/source-registry/venue/<city>/<hood>/<host>/source.json
   ```

   That file is the reusable parsing config (`access`, `backend.kind`,
   selectors/API IDs, recipes, dark days). Prefer the configured deterministic
   parser or month cache over ad-hoc web reading. Aggregators are confirmation or
   discovery unless the venue source is unavailable.

3. Capture source evidence under `vibe/data/sources/`:

   ```text
   vibe/data/sources/<date>/<city>/<hood>/<full-domain>/<query>.json
   ```

   Use the full host name (`www.ticketmaster.com`, `gamh.com`,
   `overpass-api.de`), not a shorthand label. Raw captures can be scraped page
   facts, API responses, search-result snippets, or a small normalized record of
   the verified event. Never overwrite unrelated captures.

   For venue/event queries, also check or update the month cache:

   ```text
   vibe/data/sources/venue/<host>/<YYYY-MM>.json
   ```

   If a verified date-specific event is missing from an existing month cache,
   backfill it in `dated[]` with `url`, `src`, and a note. Otherwise a later
   `build-schedule-day.mjs` run can rebuild the day and silently drop the event.

4. Publish the curated answer under `vibe/data/summary/`:

   ```text
   vibe/data/summary/<date>/<place>__<topic>/meta.json
   vibe/data/summary/<date>/<place>__<topic>/food.json
   vibe/data/summary/<date>/<place>__<topic>/schedule.json
   vibe/data/summary/<date>/<place>__<topic>/map.json
   ```

   For day-bound local questions, lead the slug with the date directory. Use
   `food.json` for food recommendations, `schedule.json` for time-based
   answers, and `map.json` for pins. Add other files only when the query needs
   them.

   For recommendation widgets, curate the summary before showing it. Discovery
   sources such as OSM/Overpass can find candidates and rough open hints, but
   they are not final ranking. Promote the actually recommended places to the
   top, set only those `star: true`, remove filler chains when they are not
   useful, and keep raw discovery provenance in `src`/`meta.sources`.

5. Record provenance:

   - `meta.origin` with lat/lon, source/provider, accuracy, timestamp, and age
   - `meta.sources[]` pointing to source capture files or source URLs
   - each food/schedule/map item has `src`, `url` when available, and `verified`

6. Verify through the widget provider or file contract:

   ```bash
   python3 scripts/vibe-data food list --date YYYY-MM-DD
   python3 scripts/vibe-data food day --date YYYY-MM-DD --slug place__food-now
   python3 scripts/vibe-data food map --date YYYY-MM-DD --slug place__food-now
   ```

   Use the equivalent provider methods for other widget types when available.
   If there is no provider, read the summary file the widget will load. When
   practical, render the target widget with `bash scripts/build-testbed.sh --run
   'app.food@full()'` or the relevant spec.

7. Answer from the curated summary and show the updated widget. Full-screen
   widgets must be shown through the terminal modal box DSL, not a bare
   `berrry://...&_rows=full` URL. In a live agent response, put a blank line
   between every row so the terminal scanner sees raw column-0 rows:

   ```text
   +- berrry modal ----------------+
   | @ app.food@full               |
   | ? date=2026-07-17             |
   | ? slug=union-square__food-now |
   +-------------------------------+
   ```

   If you cannot write the data files or show the widget, say why and include
   enough source provenance in the response for the next agent to persist it.

### sources/ — raw captures (intermediate)

Rigid hierarchy so the same provider hit for different places/dates never
overwrites, and provenance is traceable back to the host it came from.

```
sources/
  2026-06-30/                       date (local)
    brooklyn/                       city
      brighton-beach/               hood
        overpass-api.de/
          amenity-restaurant.json
        www.yelp.com/
          skovorodka-hours.json
        api.weather.gov/
          gridpoints-OKX.json
        www.timeout.com/
          brooklyn-events.json
      coney-island/
        overpass-api.de/
          amenity-all.json
  2026-06-29/
    san-francisco/
      fidi/
        www.yelp.com/
          late-food.json
```

Rule: the source directory is the **full host name** — `www.yelp.com`,
`overpass-api.de`, `api.weather.gov`, `nominatim.openstreetmap.org`. Never the
lossy short label (`yelp`, `overpass`, `nws`).

### summary/ — curated widget data (query-shaped)

What goes here depends on the **query and how it's formulated**. The slug is
derived from whichever dimensions the query actually fixes; `meta.json` is the
source of truth and records the real query.

```
query -> summary slug

"what to do in Brooklyn Tue/Wed"        date + place
  2026-06-30/brighton-beach+coney-island/

"family day, adult night, Brooklyn"     date + place + audience
  2026-06-30/brooklyn__day-family_night-adult/

"Ukrainian food near Brighton Beach"    place + topic (evergreen)
  brighton-beach__ukrainian-food/

"best jazz Mon night"                   date + topic
  2026-06-29/__jazz-night/
```

Slug rules (a convention, not a fixed schema):

- Lead with the **date** when the query is day-bound; omit it when evergreen.
- Join multiple **places** with `+` (`brighton-beach+coney-island`).
- Append **topic/audience** dims with `__k-v` (`__jazz-night`,
  `__day-family_night-adult`).
- The slug is just a human-readable key; `meta.json` is authoritative.

Folder contents:

```
summary/<slug>/
  meta.json      { query, formulated, dims:{date, city, hoods[],
                   topic, audience}, sources:[...], ts }
  schedule.json  schedule@full data
  map.json       map@full pins
  food.json      only if the query asks for it
```

`meta.dims.date` lets a widget find "today's" query; `meta.sources[]` lists the
`sources/` files (or `<domain>/<query>` refs) the summary was built from.

For location-aware answers, record the origin explicitly:

```json
{
  "origin": {
    "lat": 37.7749,
    "lon": -122.4194,
    "src": "location-provider",
    "time": "2026-07-08T20:05:52-07:00",
    "accuracy": 38,
    "note": "fresh network fix"
  }
}
```

From shell, use `python3 scripts/vibe-data location get` to ask the running app's
provider bridge for the same location data. Inside a widget, prefer
`require('location').get(env)` for the best last-known fix and `getFresh(env)` for
a live upgrade. If a shell run falls back to an older cached coordinate,
`meta.origin.src` must say so.

## Provenance

Every summary item carries a `src` tag pointing back to where it came from, so a
pin or event can be re-verified:

```json
{ "name": "Skovorodka", "lat": 40.577, "lon": -73.961,
  "star": true, "verified": true,
  "src": "www.yelp.com/skovorodka-hours" }
```

## Widget resolution (summary)

```
path = summary/2026-06-30/brighton-beach+coney-island/schedule.json
  - no param: default to today's date (device clock); use the single
    place-combo folder if there's exactly one, else require an explicit path
  - schedule derives its sibling map.json from its own path's directory
  - legacy flat files (schedule.json, map-pins.json) remain a fallback
```
