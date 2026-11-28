# Source Registry

The catalog of **where to look** for local "what's on / what to do" queries, as a
folder tree that mirrors the `sources/` capture tier **modulo the date**:

```
sources/   <date>/<city>/<hood>/<host>/<query>.json     # raw captures (per run)
registry/  <type>/<city>/<hood>/<host>/source.json      # how to hit each source
```

So a leaf here is the reusable descriptor for one source; a leaf in
`vibe/data/sources/` is what you actually pulled on a given night. Same
`city/hood/host` spine, date dropped, `type` added on top.

Companion: `docs/data-organization.md` (storage layout). Region: SF Bay Area.

## Layout

```
docs/source-registry/
  venue/<city>/<hood>/<host>/source.json     # check own site FIRST
  aggregator/_/<host>/source.json            # confirmation only (cross-region -> _)
  editorial/<city>/_/<host>/source.json      # discovery + small-room lineups
  places/_/<host>/source.json                # keyless geo (nearby discovery)
```

`_` = dimension not applicable (a cross-region aggregator has no city/hood).

## descriptor schema (source.json)

```json
{
  "host": "ivyroom.com", "type": "venue", "name": "Ivy Room",
  "city": "albany", "hood": "san-pablo",
  "url": "https://www.ivyroom.com/shows",
  "access": "js-api",              // direct | js-api | js-aggregator | image | pdf | auth
  "backend": { "kind": "venuepilot", "accountId": 992,
               "graphql": "https://www.venuepilot.co/graphql" },
  "recipe": "…how to get the data…",
  "genre": "ska/punk/roots",
  "notes": "gotchas"
}
```

access values:
- `direct` — own site renders event data to a plain fetch
- `js-api` — SPA, but hit its underlying JSON/ticketing API directly (authoritative)
- `js-aggregator` — SPA with no exposed API found → confirm via an aggregator
- `image` / `pdf` — schedule is a picture / PDF (vision read)
- `auth` — behind login (e.g. Facebook) → cannot fetch headless

## Parser architecture — every data source needs a proper parser

The whole point of `backend.kind` is that **each data-source type maps to a
deterministic (non-LLM) parser**. An agent reading a page is the slow fallback, not
the design. The pipeline is: classify the source once → parse with the matching
handler → cache the month. The LLM/vision path is reserved for sources that are
*genuinely visual* and cannot be parsed:

```
data type                     -> parser
--------------------------------------------------------------
venuepilot/eventbrite/tm/dice/  non-LLM: vendor JSON API handler
 seetickets/tixr/axs/etix/…      in scripts/venue-fetch.mjs (hXxx)
squarespace / wp-tribe          non-LLM: documented JSON endpoint
direct (schema.org ld+json)     non-LLM: parseLdEvents()
image / pdf calendar            AGENT VISION: `--image <host>` downloads the
                                flyer; the agent Reads it + transcribes the
                                month cache (no OCR key — the agent is the OCR)
auth (facebook/insta only)      manual / phone — unfetchable headless
unknown (JS SPA, bot-walled)    escalate: browser/manual research, then parse
```

Rule: **do not fake a parser with an agent when a deterministic one is possible.**
If a `kind` has no handler yet, that's a TODO in `venue-fetch.mjs`, not a reason to
loop an LLM over the page every day. Only `image`/`pdf` legitimately need vision.

### Semi-universal parsers (selector-parametrized)

Most `direct`/HTML and generic-JSON sources don't need a bespoke handler — they need
one **configurable** parser driven by per-venue selectors in the descriptor. Two
generic handlers cover the long tail:

- **`html-list`** — CSS selectors over server-rendered HTML:
  ```json
  "backend": { "kind": "html-list",
    "parser": { "item": ".eventlist-event", "act": ".eventlist-title",
                "date": ".event-date@datetime", "start": ".event-time-localized-start",
                "url": "a@href" } }
  ```
- **`json-map`** — a JSON path + field map over any JSON endpoint:
  ```json
  "backend": { "kind": "json-map", "api": "https://…/events.json",
    "parser": { "root": "data.events", "act": "name.text", "date": "start.local",
                "end": "end.local" } }
  ```

Selector syntax: `sel` = text of first match; `sel@attr` = an attribute; dotted path
for JSON. A field can be a `[sel, /regex/]` pair to post-extract (e.g. pull a time
out of a label). This turns "write a parser per venue" into "add a selector block per
venue" — the code is written once, the config is per-source. Bespoke `hXxx` handlers
stay only for vendors with quirky pagination/auth (venuepilot GraphQL, TM
`__NEXT_DATA__`).

### Classifier (`scripts/detect-backend.mjs`)

One-time (per-venue) data-type classification so the registry's `backend.kind` is
accurate — a wrong kind puts a fast venue on the slow agent path (this is how
Ashkenaz sat mislabeled `squarespace` when it was `venuepilot`). Fetches each
venue's event page once (parallel pool, fail-fast), matches ticketing/CMS
signatures, extracts an account/venue id when exposed:

```
detect-backend.mjs                # classify all, print table + type summary
detect-backend.mjs --changed      # only rows whose kind would change
detect-backend.mjs --write        # apply HIGH-confidence (id-extracted) changes only
detect-backend.mjs --write --force-med   # also apply medium (domain/keyword) guesses
```

Confidence matters: **high** = an id was extracted (venuepilot 1228, eventbrite org,
dice slug) → safe to write. **medium** = a domain/keyword matched with no id → a
guess (a footer link to a vendor doesn't prove events flow through it); review
`--changed` before `--force-med`. Generic WordPress/`.jpg`/footer-Facebook are
*hosting hints, not feeds* and are deliberately NOT auto-classified as parseable.

## Global fetch recipes

- **js site → find the API FIRST.** `curl` the page, grep for the backend
  (`venuepilot`, `seetickets`, `dice.fm`, `eventbrite`, `etix`, `wp-json`,
  `__NEXT_DATA__`, `…/api/…`), pull the account/venue id from inline config
  (e.g. `window.venuepilotSettings`), call that API for the date range. Aggregator
  is the last resort (`method:"secondary"` + `confirmed_via`).
- **VenuePilot** (proven — Ivy Room `accountId:992`; introspection disabled, so learn
  field/arg names from the error messages):
  ```
  POST https://www.venuepilot.co/graphql   Content-Type: application/json
  { paginatedEvents(arguments:{accountIds:[992],
      startDate:"2026-07-03", endDate:"2026-07-06"}){
      collection{ date name doorTime startTime minimumAge artists{ name } } } }
  ```
- **image calendar (wsimg/isteam)** — append `/:/rs=w:1400,h:1400,cg:true` to the
  isteam URL for a <2000px copy, then vision-read the day cell.
- **pdf calendar** — try the sibling `.jpg` first (wsimg exposes both); photographed
  PDFs have no text layer → treat as `image`.
- **auth (Facebook-only)** — cannot fetch headless; note unverified or use the phone.
- **dark-day** — "checked, nothing on" is still provenance; record it so the next run
  doesn't re-verify.
- **split official calendars** — if one venue publishes different authoritative
  sections for ticketed cards and recurring free programs, add a deterministic
  wrapper handler instead of relying on stale manual backfill. Example:
  Starry Plough uses RHP Events for ticketed shows, while Thu Funk Glory Jams,
  Sunday Irish sessions, and Sunday daytime jams/matinees live on separate
  official weekly/monthly pages; `backend.kind:"starry-plough"` merges both.
- **Webflow event lists** — Webflow cards often mix rendered fields with embedded
  schema.org JSON-LD in each CMS item. If generic `html-list` selectors cannot
  separate starts/doors/price/ticket URLs cleanly, add a venue-specific Webflow
  handler. Example: `backend.kind:"cornerstone-webflow"` reads Cornerstone's
  `.w-dyn-item` cards plus per-card JSON-LD price.

## Using it in a run

1. Pick the region (city/hood folders under `venue/`) + relevant `places/`.
2. For each source, fetch per its `access`/`recipe`.
3. Write captures to `vibe/data/sources/<date>/<city>/<hood>/<host>/…json`, then the
   curated answer to `vibe/data/summary/<slug>/`.

## Scheduling fields (prioritize fetches, don't skip)

Optional per-venue fields that make a daily build cheap:

- `dark_days`: `["sun","mon"]` — weekdays the venue has no music. A **priority
  hint only** — the builder de-prioritizes these, never hard-skips (special shows
  land on dark days). Lowercase 3-letter weekdays.
- `music_days`: `["thu","fri","sat"]` — known-active weekdays; boosts fetch priority.
- `active: false` — permanently closed; dropped from candidates.

## Month cache (fetch once per month)

Per-venue fetched schedules live at
`vibe/data/sources/venue/<host>/<YYYY-MM>.json` (gitignored, on-device):

```json
{ "host":"thesaloonsf.com", "month":"2026-07", "fetched":"2026-07-05",
  "tz":"America/Los_Angeles",
  "weekly":[ {"days":["mon"],"act":"Peter Lindman","genre":"blues","start":16,"end":20,"note":"matinee"} ],
  "dated": [ {"date":"2026-07-06","act":"Mitch Polzak","genre":"blues","start":21.5,"end":25.5} ] }
```

`weekly` = residencies (expand per weekday, no per-date fetch); `dated` = one
monthly calendar pull. A day is assembled by expanding `weekly` for the target
weekday and merging `dated` on that date — zero network once cached.

**Dark = empty month cache.** A cache that was fetched (has `fetched`) but has no
`weekly` and no `dated` means "checked the venue's July calendar, no events all
month" → the venue is dark for every day that month and stays out of the FETCH
QUEUE. Dark is tracked per-month, not per-date: if we checked July and July is
empty, it's dark. (A venue with a stale/absent cache is *unknown*, not dark, and
is still queued.)

**But own-site/cache can miss events.** When a live check or secondary aggregator
(for example a venue page, LocalGroove, Eventbrite, TicketWeb, JamBase) finds a
date-specific event that the month cache missed, do both:

1. Put the curated event in the `summary/<date>/<combo>/` answer with `src` /
   `meta.sources` provenance.
2. Backfill the same event into `vibe/data/sources/venue/<host>/<YYYY-MM>.json`
   (`dated[]`, with `url`, `src`, and a note) so the next
   `build-schedule-day.mjs` rebuild does not silently drop it.

Preserve rich fields from the original venue/event page when available:
`doors`, `price`, `age`, `desc`, and `url`. The schedule builder carries these
from the month cache into `summary/<date>/<combo>/schedule.json`, where
`app.schedule@full` can show them in the event detail widget. If an event only
appears in an aggregator, use the aggregator as a lead and verify details against
the venue page before backfilling.

If an aggregator's "tonight" page is stale or internally inconsistent, do not treat
it as authoritative; use it only to discover candidate venues/events, then verify
against the venue/event page where possible.

## Tools (Node, `scripts/`)

- `venue-fetch.mjs --coverage` — matrix of which `backend.kind`/`access` types have
  a working processor vs still need one (frequency-ranked worklist). Currently
  **198 / 313** active venues processable.
- `venue-fetch.mjs --host <host> <YYYY-MM>` — dispatch to the type's handler and
  write the month cache (preserves an existing `weekly`).
- `venue-fetch.mjs --fill <YYYY-MM> [--conc N --force --stale-days N]` — sweep
  **every** covered venue lacking a fresh cache and fetch it (concurrency pool).
  Real-API backends (venuepilot/eventbrite/ticketmaster/squarespace/wp-tribe) fill
  cleanly; bare `direct`/ld+json venues are mostly JS SPAs and return nothing — the
  "COVERED 198/313" count means "a handler runs", NOT "data comes back". A batch
  `--fill` cached ~2 of 105 `direct` venues; those still need browser/manual
  per-venue agent research (own-site-first) to confirm dark/playing.
- `build-schedule-day.mjs <YYYY-MM-DD> [--combo <c> --write]` — assemble a day from
  month caches, ordered by `dark_days`, and print a FETCH QUEUE of candidates whose
  cache is missing/stale (probable-active first).
- `venue-fetch.mjs --aggregator offbeatsf.com|dothebay.com <YYYY-MM> [--date D,..]` —
  cache an aggregator's month to `sources/aggregator/<host>/<YYYY-MM>.json`; never
  merged into venue caches. OffbeatSF (tribe REST, SF small rooms, no-cover jazz/blues)
  and DoTheBay (`/events/music/Y/M/D` microdata, Bay-wide ticketed shows incl. East
  Bay) catch different misses; run both. `--date` refreshes only those days.
  Lake Tahoe: `visitlaketahoe.com` + `moonshineink.com` (tribe REST) and
  `tahoemusic.live` (the small South Shore rooms); `build-schedule-day --preset lake-tahoe`.
- `build-schedule-day ... --now` keeps only sets that haven't ended yet (Pacific
  clock; asked after midnight for yesterday's date, the night runs on). Write it
  to its own combo, e.g. `<place>__live-music__time-now`.
- **Tonight's run, in order:** `--fill <month> --stale-days 1` → read its REGRESSED
  list (handlers that broke; check those rooms on their own sites) →
  `--aggregator offbeatsf.com <month>` + `--aggregator dothebay.com <month> --date <day>` → `build-schedule-day ... --write`. The
  builder diffs the aggregator against the venue feeds: a show at a slot the feeds
  missed joins the schedule labelled `via OffbeatSF` and is printed under
  AGGREGATOR LEADS (`UNREGIST` = venue not in the registry: add it). A placeholder
  slot ("act varies") takes the aggregator's act name. Verify leads on the venue's
  own site, then backfill or register; list what stays unverified in `meta.json`.
- `--host` and `--fill` never overwrite a non-empty month cache with an empty
  result (`--force` to override), so a broken handler can't erase curated data.
- `food-nearby.mjs [--lat N --lon N] [--radius M] [--write]` — discover nearby
  food/drink candidates with keyless Overpass, write the raw capture to
  `sources/<date>/<city>/<hood>/overpass-api.de/amenity-food-nearby.json`, and
  publish `summary/<date>/<hood>__food-now/{meta,food,map}.json`.

### Food Nearby

Food is location/radius/time sensitive, so it does **not** use the venue month-cache
model. Use the places registry (`places/_/overpass-api.de` and, when needed,
`places/_/nominatim.openstreetmap.org`) for discovery, then write the same
source/summary tiers as every other local plan:

```
node scripts/food-nearby.mjs --write
node scripts/food-nearby.mjs --lat 37.7879 --lon -122.4054 --hood union-square --write
node scripts/food-nearby.mjs --radius 1200 --city san-francisco --hood soma --slug soma__late-food --write
```

Default location comes from:

```
node scripts/vibe-data location get
```

Output contract:

```
vibe/data/sources/<date>/<city>/<hood>/overpass-api.de/amenity-food-nearby.json
vibe/data/summary/<date>/<slug>/meta.json
vibe/data/summary/<date>/<slug>/food.json
vibe/data/summary/<date>/<slug>/map.json
```

`food.json` is the recommendation list; `map.json` is immediately consumable by
`app.map@full`; `meta.json` records the origin fix and raw source path. Items are
marked `verified:false` because OSM `opening_hours` can be stale. Treat Overpass as
candidate discovery, not final hours proof. Before telling a user a place is open
until a specific time, verify the shortlist against the restaurant's own site,
Google/Apple listing, or a phone call, then update `verified`, `hours`, `website`,
and `meta.sources`.

`data/providers/food/` mirrors the venues provider as a cached read surface:

```
vibe-data food list    --date 2026-07-10
vibe-data food day     --date 2026-07-10 --slug union-square__food-now
vibe-data food map     --date 2026-07-10 --slug union-square__food-now
vibe-data food refresh --date 2026-07-10 --city san-francisco --hood union-square --radius 900
```

`refresh` only enqueues `sources/_refresh/_food-request.json`; an external runner
should call `node scripts/food-nearby.mjs ... --write`, same as the venues refresh
loop delegates actual network work outside the JS engine.

### Read provider (stale-while-revalidate)

`data/providers/venues/` is the unified READ surface over this pipeline (via the
`vibe-data` bridge or any widget). Read returns cache immediately + freshness meta;
refresh enqueues a background sweep:

```
vibe-data venues list   --date 2026-07-08                 # combos for a day
vibe-data venues day    --date 2026-07-08 --combo <c>      # {data, meta:{stale,refreshing,progress}}
vibe-data venues status --date 2026-07-08                  # live sweep marker or null
vibe-data venues refresh --date 2026-07-08 --combo <c>     # enqueue -> sources/_refresh/_request.json
```

`day` never blocks on the network — it reads the built summary and reports whether a
sweep is running (so a caller can show "updating N/M"). `refresh` only *enqueues*: the JS engine
can't spawn processes, so it writes `sources/_refresh/_request.json`; an external
runner (cron/loop, or a shell one-liner) picks it up and runs the actual fill:

```
# minimal runner: service one queued refresh request
req=vibe/data/sources/_refresh/_request.json
[ -f "$req" ] && node scripts/venue-fetch.mjs --fill "$(jq -r .month $req)" \
  --rebuild "$(jq -r .date $req)" --combo "$(jq -r .combo $req)" && rm -f "$req"
```

The schedule widget already consumes this loop: it renders the cached summary, and
while `--fill --rebuild` runs it repaints "updating N/M" off the progress marker.

### Puppeteer (JS-rendered tail)

The ~20-30 venues whose event list is client-rendered and beats a plain `fetch`
(tock, wix, ovationtix's Cloudflare-walled API, salesforce, some js-api). The trick:
Puppeteer is **not a parser** — it just renders the page to HTML and drops it into the
same L1 page cache (`sources/_pages/<host>.html`) the pipeline already reads. Then the
normal `venue-fetch` selectors parse it — no new parsing code.

```
# on the Ascii Box (has real Chrome; NOT on-device):
npm i puppeteer            # or puppeteer-core + PUPPETEER_EXECUTABLE_PATH=/path/to/chrome
node scripts/puppeteer-render.mjs --kinds tock,wix,ovationtix   # or --hosts a.com,b.com
# sync rendered HTML back to the device page cache (sources/ is gitignored):
adb push …/_pages/<host>.html /sdcard/berry-os/vibe/data/sources/_pages/
# then on-device, parse the rendered page like any other:
venue-fetch.mjs --suggest <host>          # detect selectors
venue-fetch.mjs --host <host> 2026-07      # cache the month
```

So a JS venue becomes a config venue once rendered — same `backend.parser` block,
same cache, same build. Puppeteer only supplies the HTML the plain fetch couldn't.

### Implemented processors (all keyless)

| kind / access | how |
| --- | --- |
| `eventbrite` | `eventbrite.com/org/<id>/showmore/?type=future` JSON, paginated |
| `ticketmaster` | scrape venue page `__NEXT_DATA__` → `pageProps.eventsJsonLD` (schema.org MusicEvent, **local** startDate). Needs **browser-shaped headers** — a plain UA hits the PerimeterX header wall; the JS "challenge" is a red herring, the data still ships. No Discovery API key. |
| `venuepilot` | POST `venuepilot.co/graphql` with `accountIds:[<id>]` (see recipe above) |
| `squarespace` | `<events-url>?format=json` |
| `wordpress` / `the-events-calendar` / `tribe-events` | `<origin>/wp-json/tribe/events/v1/events` |
| `direct` (`access`) | extract schema.org `ld+json` Event objects (name + startDate); date-only stubs if no markup |
| `json-map` | **semi-universal**: any JSON endpoint, `backend.parser` = `{root, act, date, start?, end?, genre?, doors?, price?, age?, desc?, note?, url?}` where each is a dotted path (`data.events`, `name.text`) or `[path, "regex"]`. No bespoke code per venue. |
| `html-list` | **semi-universal**: server-rendered HTML, `backend.parser` = `{item, act, date, start?, doors?, price?, age?, desc?, …}` CSS-ish selectors (`.class`, `tag`, `.class@attr`, `[sel,"regex"]`) over cached L1 page. DOM-free; author picks cleanly-isolating selectors. |

### Not keyless (need another path — see the `TODO` table in `venue-fetch.mjs`)

- **Cloudflare-walled** (`tock`, `seetickets`, `tixr`): 403 to `fetch`; need the
  browser/manual workflow.
- **`ticketweb`** (TM-owned): venue page `ld+json` is org metadata only; events
  come from a keyed angular API.
- **Per-tenant token / keyed** (`wix`, `showare`, `ovationtix`, `axs`, `tessitura`).
- **Image/PDF calendar** (`image`, `pdf`): agent vision. `venue-fetch --image <host>`
  finds + downloads the flyer at a legible size (isteam `rs=w:1400`); the agent Reads
  it and transcribes the whole month (matinee + night) into the cache. Proven on The
  Saloon SF — one hand-drawn calendar image → 62 dated events, no API key.
- **Not a feed** (`auth`, `instagram`): login/social-gated → manual or phone.
