# Aggregator coverage by venue-registry city

Use venue/own-site sources first. Aggregators are extra discovery and backfill
sources, especially for free music, civic outdoor series, and door-only rooms.
When an aggregator finds a date-specific event, verify against the venue/city
event page where possible, then backfill the venue month cache with `src` and
`note` provenance.

## Source groups

`baywide`: DoTheBay, Funcheap, Eventbrite city/category search, Bandsintown,
Songkick, LocalGroove.

`sf`: Downtown SF Events, OffbeatSF, DoTheBay, Funcheap.

`east-bay`: East Bay Express, Visit Oakland, Funcheap East Bay, Ronnie's Awesome
List East Bay, DoTheBay.

`north-bay`: North Bay Live Music, North Bay Bohemian, Happenings Sonoma County,
Sonoma County Tourism, Ronnie's Awesome List North Bay.

`peninsula`: The San Francisco Peninsula events, Ronnie's Awesome List Peninsula,
Funcheap, Eventbrite.

`south-bay`: SanJose.org, San Jose Downtown Association, Ronnie's Awesome List
South Bay, Funcheap South Bay, Eventbrite, Bandsintown.

`tri-valley`: Tri-Valley Music Scene, The Vibe Tri-Valley, Visit Tri-Valley,
Eventbrite.

`municipal/free`: city parks/recreation and downtown association calendars;
use these for seasonal free concert series when a city has few nightlife venues.

## City mapping

All cities inherit `baywide`. Add the listed group(s) below.

| City | Extra aggregator groups |
| --- | --- |
| alameda | east-bay |
| albany | east-bay |
| antioch | east-bay, municipal/free |
| belmont | peninsula, municipal/free |
| benicia | north-bay, municipal/free |
| berkeley | east-bay, Berkeleyside |
| bolinas | north-bay |
| brisbane | peninsula, municipal/free |
| burlingame | peninsula |
| calistoga | north-bay, Sonoma/Napa tourism |
| campbell | south-bay, municipal/free |
| concord | east-bay, municipal/free |
| corte-madera | north-bay, municipal/free |
| cotati | north-bay |
| cupertino | south-bay, municipal/free |
| danville | tri-valley |
| dublin | tri-valley, municipal/free |
| duncans-mills | north-bay |
| el-cerrito | east-bay |
| emeryville | east-bay |
| fairfax | north-bay |
| fairfield | north-bay, municipal/free |
| forest-knolls | north-bay |
| forestville | north-bay |
| foster-city | peninsula, municipal/free |
| fremont | south-bay, east-bay, municipal/free |
| gilroy | south-bay, municipal/free |
| glen-ellen | north-bay, Sonoma/Napa tourism |
| guerneville | north-bay |
| half-moon-bay | peninsula, coastside, municipal/free |
| hayward | east-bay, municipal/free |
| healdsburg | north-bay, Sonoma/Napa tourism |
| larkspur | north-bay |
| livermore | tri-valley |
| los-altos-hills | south-bay, municipal/free |
| los-gatos | south-bay |
| martinez | east-bay, municipal/free |
| menlo-park | peninsula, south-bay |
| mill-valley | north-bay |
| millbrae | peninsula, municipal/free |
| milpitas | south-bay, municipal/free |
| monte-rio | north-bay |
| morgan-hill | south-bay, municipal/free |
| mountain-view | south-bay, peninsula, municipal/free |
| napa | north-bay, Sonoma/Napa tourism |
| nicasio | north-bay |
| novato | north-bay |
| oakland | east-bay, Visit Oakland |
| occidental | north-bay |
| pacifica | peninsula, coastside, municipal/free |
| palo-alto | south-bay, peninsula, municipal/free |
| penngrove | north-bay |
| petaluma | north-bay |
| pleasant-hill | east-bay, municipal/free |
| pleasanton | tri-valley |
| point-reyes-station | north-bay |
| redwood-city | peninsula, municipal/free |
| richmond | east-bay, municipal/free |
| rio-nido | north-bay |
| rohnert-park | north-bay |
| san-carlos | peninsula, municipal/free |
| san-francisco | sf, Downtown SF Events, OffbeatSF |
| san-geronimo | north-bay |
| san-jose | south-bay, SanJose.org, San Jose Downtown Association |
| san-leandro | east-bay, municipal/free |
| san-martin | south-bay |
| san-mateo | peninsula, municipal/free |
| san-rafael | north-bay |
| santa-clara | south-bay, municipal/free |
| santa-rosa | north-bay, Sonoma County Tourism |
| saratoga | south-bay |
| sausalito | north-bay |
| sebastopol | north-bay |
| sonoma | north-bay, Sonoma/Napa tourism |
| south-san-francisco | peninsula, municipal/free |
| st-helena | north-bay, Sonoma/Napa tourism |
| stanford | south-bay, peninsula |
| sunnyvale | south-bay, municipal/free |
| union-city | east-bay, south-bay, municipal/free |
| vacaville | north-bay, municipal/free |
| vallejo | north-bay, municipal/free |
| walnut-creek | east-bay, municipal/free |
| windsor | north-bay, Sonoma County Tourism |
| yountville | north-bay, Sonoma/Napa tourism |

## Parser priorities

1. Prefer a venue's own `source.json` and month cache.
2. Use focused regional aggregators before generic global sources:
   - North Bay: `northbaylivemusic.com`
   - Tri-Valley: `trivalleymusicscene.com`
   - Peninsula: `thesanfranciscopeninsula.com`
   - South Bay: `sanjose.org`, `sjdowntown.com`, Ronnie's South Bay page
   - East Bay: `eastbayexpress.com`, `visitoakland.com`
3. Use Funcheap/Ronnie's for free civic and seasonal concert series.
4. Use Eventbrite/Bandsintown/Songkick as confirmation or ticket-source
   discovery, not as authoritative for no-cover rooms.
