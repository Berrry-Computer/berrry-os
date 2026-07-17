# East Bay parser audit

Last checked: 2026-07-16 local PDT, using July 2026 month caches.

Scope: Alameda and Contra Costa venue-registry cities used by the
`east-bay` schedule preset.

## Summary

- Active East Bay venue entries: 82
- Covered by a configured fetch path: 60
- Uncovered backend kinds: 22
- Venues with July cache events after refresh: 34
- Covered but empty/dark or parser-empty caches: 24
- Sources with some untimed cached events: 2

## Recently fixed

- `cornerstoneberkeley.com`: now uses `cornerstone-webflow`, which parses
  Webflow CMS cards plus per-card schema.org price. This captures date, title,
  doors, start, ticket URL, price, and age.
- `thestarryplough.com`: now uses `starry-plough`, which merges RHP ticketed
  shows with official recurring weekly/monthly pages for Thursday funk jams,
  Sunday Irish sessions, and Sunday daytime jams/matinees.
- `crybaby.live`: generic TicketWeb WordPress config now captures visible
  door/start times when the list page exposes `.tw-event-door-time`, plus the
  TicketWeb buy URL.

## Uncovered parser kinds

These venues are present in the registry, but do not yet have a deterministic
processor for their backend kind. Some have older manual caches, but a fresh
automated fetch will not fully work until a handler or source-specific config is
added.

| City | Host | Kind | Notes |
| --- | --- | --- | --- |
| antioch | elcampaniltheatre.com | patronbase | Needs PatronBase parser |
| berkeley | 924gilman.org | showslinger | Needs Showslinger parser |
| berkeley | backroommusic.com | humanitix | Needs Humanitix parser |
| berkeley | calperformances.org | tessitura | Needs Tessitura/TN Express parser |
| berkeley | jupiterbeer.com | js-aggregator | Needs source/API discovery |
| berkeley | missouriloungebar.com | js-aggregator | Needs source/API discovery |
| berkeley | spatsberkeley.com | js-aggregator | Needs source/API discovery |
| berkeley | themarsh.org | ludus | Needs Ludus parser |
| concord | epidemicales.com | js-api | Needs source/API discovery |
| concord | vinniesbar.com | js-aggregator | Needs source/API discovery |
| danville | canyonclub.works | js-api | Needs source/API discovery |
| danville | danville.ca.gov | ovationtix | Needs OvationTix parser |
| dublin | inc82.com | js-api | Needs source/API discovery |
| el-cerrito | littlehillelcerrito.com | image | Vision/manual calendar path |
| hayward | dmtarts.org | thundertix | Needs ThunderTix parser |
| oakland | elboroomjacklondon.com | js-api | Needs source/API discovery |
| oakland | elismilehighclub.com | wix | Needs Wix Events parser |
| oakland | instagram.com | instagram | Login/manual/graph API only |
| oakland | staygolddeli.com | auth | Login/manual only |
| oakland | thealleyoakland.com | js-api | Has manual weekly backfill; needs Wix/source parser |
| pleasant-hill | wisegirlph.com | image | Vision/manual calendar path |
| walnut-creek | lesherartscenter.org | showare | Needs ShoWare parser |

## Covered but empty or parser-empty

These have a handler path, but the current July cache is empty. Some may be
legitimately dark for July; others need parser refinement because the generic
handler returned no events from a live page.

`rhythmix.org`, `berkeleyartcenter.org`, `theuctheatre.org`,
`cityofconcord.org`, `dublin.ca.gov`, `publicmarketemeryville.com`,
`missionpizza.com`, `ohlone.edu`, `laspositasvineyards.com`,
`mcgrailvineyards.com`, `wentevineyards.com`, `goldenbullbar.com`,
`legionnairesaloon.com`, `piedmontpiano.com`, `soundroom.org`,
`starlinesocialclub.com`, `theoaklandarena.com`, `phillca.gov`,
`pleasantondowntown.net`, `eastbrotherbeer.com`, `ragtagshows.com`,
`thecranewaypavilion.com`, `windchaserwine.com`, `baltheatre.com`.

## Remaining weak parsed fields

- `crybaby.live`: several cards expose no visible time on the list page; times
  are captured where `.tw-event-door-time` is present.
- `yoshis.com`: current Etix parser derives title/date from Etix slugs but not
  set times. Improve by fetching detail pages or an Etix event feed.
