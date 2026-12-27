# Explore Rotterdam

Run `npm ci` and `npm run dev` with Node 22 or later. Open **Unit map → Explore**. The production build uses the same server adapters as the Vite dev and preview servers. On static GitHub Pages, the client uses the public Vercel endpoint. Set `VITE_MOBILITY_API_URL` at build time to use another deployment.

## Ride and Scene

- **Ride** lists services in the current mode. Follow a service, choose a departure on a station board, or click a vehicle. The tracking control offers Map, Chase and Driver’s eye. Release or press Esc to return. The five camera shortcuts cover Centraal, Erasmusbrug, Beurs, Waalhaven and Rotterdam The Hague Airport.
- **Ride metro** follows the nearest suitable D or E service around the Maas. A service can travel away from the crossing. If none is available, the button explicitly offers a simulation on devices with the worker or a tunnel view on other devices.
- **Scene** switches between tactical and realistic rendering, available daylight presets, cloud cover, rain, delay colours and a cutaway. Buienradar station rain and wind drive the local view. Cloud cover is inferred from the station description. Visual overrides leave the traffic model and observations unchanged. Reduced motion suppresses moving rain and clouds.
- Street-scale articulated vehicles use local track tangents. Models, liveries, consist lengths, windows, street lighting, tunnel bores and depths are illustrative. OSM identifies covered alignments. The renderer ramps to a maximum schematic depth of 14 m. A driver view inside a mapped bore shows a schematic interior. Chase mode cuts through obstructing building geometry.

## Reading the map

The main snapshot still comes from `/api/live`. OVapi GTFS-RT supplies positions, service identity and reported delays. Times between calls use distance along a directed stop pair. OSM tram and metro routes take precedence, with local GTFS shapes for missing routes, buses, ferries and rail. A service without a matching shape retains the straight timetable estimate, labelled **Timetable est.** Without a plan it stays at the latest reported position. Delays with no report stay grey.

`GET /api/mobility?source=…` serves independent layers. Only named sources are accepted. Each source has its own request cache, deadline and expiry. A provider outage leaves other layers active. The server and service worker never treat retrieval time as a new position report.

| Source | Interpretation | Refresh | Expires |
| --- | --- | --- | --- |
| `trains` | [OVapi trainUpdates](https://gtfs.ovapi.nl/nl/trainUpdates.pb) arrival and departure predictions for NS IC, ICD and SPR. Active legs require a compatible railway. Station dwell can appear without a connecting path. | 60 s | 5 min |
| `aircraft` | [adsb.lol](https://www.adsb.lol/) positions. Altitude in metres and speed in m/s after conversion. Extrapolation limited to 15 seconds. | 15 s | 90 s |
| `ships` | Authorized AIS reports with up to 30 seconds of extrapolation. Requires server configuration. | 30 s | 5 min |
| `check` | [Check Rotterdam](https://api.ridecheck.app/gbfs/v3/rotterdam/gbfs.json) GBFS bicycle and moped availability. | 5 min | 20 min |
| `donkey` | [Donkey Republic Rotterdam](https://stables.donkey.bike/api/public/gbfs/3.0/donkey_rt/gbfs.json) GBFS bicycle availability. | 2 min | 20 min |

Rentals are opt-in. The dots show availability in the provider’s inventory at its publication time. Individual devices can report less frequently. The API omits vehicle IDs and rental links. Air and maritime coverage varies with receiver visibility. An empty map does not establish an absence of traffic.

### AIS setup

Configure **one** of the following options as a server environment variable with appropriate display rights. Keep credentials outside all `VITE_*` variables. For local Vite, export the server variables before starting the process.

- `AIS_GEOJSON_URL` points to a trusted HTTPS GeoJSON FeatureCollection endpoint. An optional `AIS_BEARER_TOKEN` is sent in the Authorization header. Each Point uses WGS84 longitude then latitude. Properties need `mmsi` and an ISO 8601 `timestamp`. Optional `name`, `cog` in degrees clockwise from north and `sog` in knots are supported. Include a collection-level `timestamp` for fresh empty results.
- `AISSTREAM_API_KEY` enables [AISStream](https://aisstream.io/documentation) when no GeoJSON URL is set. Each cache refresh samples position reports for up to 5.5 seconds inside the configured city bounds. A warm function retains fresh vessels between samples. A cold start can give partial coverage. Use a continuously refreshed GeoJSON feed for sustained coverage.

No configured source returns `unconfigured`. The client shows **Feed required**. The AIS layer does not generate substitute vessels. Waterbus services use OVapi independently.

## Roads and bridge comparisons

NDW labels compare a measured station mean with the **mapped** road limit in km/h. They do not represent regulatory matrix signs. A ratio under 75% marks a slow segment, under 45% marks a severe slowdown. Speed zero in this feed indicates missing speed. The nearest eight separated signs appear at local scales.

In Live mode the worker bounds the desired speed of cars and trucks on the matched physical edge, with a 1 m/s floor. Station directions can be ambiguous. Slow, busy edges receive a bounded share of local motor trip origins, capped at 18%. Volumes can combine counters and vehicle classes. These weights are a visual model and cannot estimate actual queue lengths. Expired readings remove the constraints. The phone preview only adjusts motion. Controlled experiments exclude the live speed and spawn overrides.

**Roads** can locate the slowest measured segment or review the closest reporting station within 2 km of a bridge. The six previous complete five-minute slots use the existing RTAF v2 fine archive. Missing or incompatible samples appear as gaps. Nearby speeds alone cannot establish a bridge’s effect.

**Test closure** opens Intelligence. It carries the selected opening by name, or uses a clearly labelled hypothetical Erasmusbrug case. The default experiment compares a dry, open network with the selected closure, rain and flood assumptions. To isolate the closure, set rain to zero and clear flood exposure. The optional fixed or coordinated comparison uses the same closure, weather, warmup, clock and paired seeds as the actuated reference. Changes within the baseline spread are marked within noise. All scenario results are illustrative.

## Rebuilding route data

The committed data uses the national OVapi GTFS extract and OpenStreetMap tunnel geometry. Keep the GTFS and OSM inputs outside version control. The route snapshot is independent of the collector’s daily timetable. Refresh it when alignments, station IDs or operators change.

```sh
npm run fetch-data
npm run build-data
curl -fL https://gtfs.ovapi.nl/nl/gtfs-nl.zip -o /tmp/gtfs-nl.zip
python3 scripts/build-mobility.py /tmp/gtfs-nl.zip data/raw/rail.json
npm run build
```

The Python step uses the standard library. It writes `public/data/service-paths.json` and `data/rail-stops.json`. The checked-in snapshot has 644 shapes and 1,275 rail stop references. The optional fifth field of a route is a list of tunnel segment indices. Supply an OSM rail extract that includes tagged tunnel ways and geometry to preserve these profiles.

To retrofit tunnel flags in an existing Rotterdam `transit.bin`, use `node scripts/refresh-transit-tunnels.mjs path/to/tunnels.json`. This additive repair marks matching segment midpoints within 3 m of a tagged track. Use the full OSM build to clear obsolete flags. The extract used for the checked-in geometry was retrieved on 27 December 2026 with this Overpass query.

```text
[out:json][timeout:60];
way["railway"~"^(rail|subway|light_rail|tram)$"]["tunnel"](51.84,4.34,52.00,4.62);
out geom;
```

Sources include [OVapi GTFS](https://gtfs.ovapi.nl/nl/), [© OpenStreetMap contributors](https://www.openstreetmap.org/copyright) for shapes and route geometry under ODbL, [NDW](https://opendata.ndw.nu/), Buienradar, adsb.lol under ODbL and the named GBFS providers. Check current provider terms before redistributing observations.
