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

## Using it in a run

1. Pick the region (city/hood folders under `venue/`) + relevant `places/`.
2. For each source, fetch per its `access`/`recipe`.
3. Write captures to `vibe/data/sources/<date>/<city>/<hood>/<host>/…json`, then the
   curated answer to `vibe/data/summary/<slug>/`.
