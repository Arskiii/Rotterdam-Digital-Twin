import { sampleAis } from "./ais.mjs";
import { readFileSync } from "node:fs";
import { pbFields, realtimeTime, stopTimeEvent } from "../scripts/fetch-live.mjs";
import { px, py, BBOX } from "../scripts/lib/city.mjs";

const stops = JSON.parse(readFileSync(new URL("../data/rail-stops.json", import.meta.url)));
const inArea = (lat, lon) =>
  Number.isFinite(lat) &&
  Number.isFinite(lon) &&
  lat >= BBOX.s &&
  lat <= BBOX.n &&
  lon >= BBOX.w &&
  lon <= BBOX.e;
const coords = (lat, lon) => ({ x: Math.round(px(lon)), y: Math.round(py(lat)) });
const current = (t, now, ttl) => Number.isFinite(t) && t <= now + 30000 && now - t <= ttl;
function fresh(t, now, ttl) {
  if (!current(t, now, ttl)) throw Error("Missing or expired source timestamp");
  return t;
}

// trainUpdates contains stop predictions, not GPS fixes. Preserve arrival and
// departure separately so a train waits at the platform during its dwell.
export function trains(buf, now = Date.now(), lookup = stops) {
  const t = Date.parse(realtimeTime(buf, now)),
    rows = [];
  const fields = (p) => pbFields(buf, p.off, p.off + p.len);
  const text = (p) => buf.toString("utf8", p.off, p.off + p.len);
  for (const entity of pbFields(buf)) {
    if (entity.field !== 2 || entity.wt !== 2) continue;
    for (const update of fields(entity)) {
      if (update.field !== 3 || update.wt !== 2) continue;
      let id = "",
        name = "",
        cancel = false,
        delay = null;
      const calls = [];
      for (const field of fields(update)) {
        if (field.wt !== 2) continue;
        if (field.field === 1) {
          for (const d of fields(field)) {
            if (d.field === 1) id = text(d);
            if (d.field === 4 && d.varint === 3n) cancel = true;
            if (d.field === 1003) for (const ext of fields(d)) if (ext.field === 1) name = text(ext);
          }
        }
        if (field.field === 2) {
          let point,
            code,
            arr,
            dep,
            skip = false;
          for (const c of fields(field)) {
            if (c.field === 4) point = lookup[text(c)];
            if (c.field === 5 && c.varint === 1n) skip = true;
            if (c.field === 1003) for (const x of fields(c)) if (x.field === 4) code = text(x);
            if (c.field === 2) arr = stopTimeEvent(buf, c.off, c.len);
            if (c.field === 3) dep = stopTimeEvent(buf, c.off, c.len);
          }
          if (skip) continue;
          point ??= lookup[code];
          const sec = dep?.time ?? arr?.time;
          if (!Array.isArray(point) || !sec) continue;
          if (arr?.time && arr.time < sec) calls.push([...point, arr.time]);
          calls.push([...point, sec]);
          if (sec * 1000 <= now + 60000) delay = dep?.delay ?? arr?.delay ?? delay;
        }
      }
      if (cancel || !id || !/^IFF:(IC|ICD|SPR):/.test(name)) continue;
      const k = calls.findIndex((c) => c[2] * 1000 > now);
      if (k < 1 || calls[k][2] - calls[k - 1][2] > 3600) continue;
      const plan = calls.slice(k - 1, k + 3);
      if (!plan.slice(0, 2).some(([x, y]) => Math.abs(x) < 16000 && Math.abs(y) < 16000)) continue;
      rows.push({ id, line: name.split(":").slice(1).join(" "), delay, plan });
    }
  }
  return { t, rows };
}

export function aircraft(data, now = Date.now()) {
  const t = fresh(data.now, now, 90000),
    rows = [];
  for (const a of data.ac) {
    const seen = t - 1000 * a.seen_pos;
    if (!inArea(a.lat, a.lon) || !current(seen, now, 90000) || !a.hex) continue;
    const h = a.alt_baro === "ground" ? 0 : (a.alt_geom ?? a.alt_baro);
    if (!Number.isFinite(h) || h > 42000) continue;
    rows.push({
      id: a.hex,
      label: a.flight?.trim() || a.t || "Aircraft",
      ...coords(a.lat, a.lon),
      altitude: Math.max(1, h * 0.3048),
      course: a.track ?? null,
      speed: (a.gs ?? 0) * 0.514444,
      t: seen,
    });
  }
  return { t, rows };
}

export function shared(data, operator, now = Date.now()) {
  const t = fresh(Date.parse(data.last_updated), now, 1200000),
    rows = [];
  for (const bike of data.data.vehicles) {
    if (!inArea(bike.lat, bike.lon) || bike.is_reserved || bike.is_disabled) continue;
    const kind = /moped|scooter/.test(bike.vehicle_type_id) ? "scooter" : "bike";
    rows.push({ ...coords(bike.lat, bike.lon), kind, operator });
  }
  return { t, rows };
}

// Optional server-side AIS bridge. Only expose position, course and speed.
// Accept a FeatureCollection of WGS84 points or normalized AISStream reports.
export function ships(data, now = Date.now()) {
  const rows = [];
  for (const f of data.features) {
    const [lon, lat] = f.geometry?.coordinates ?? [],
      a = f.properties;
    if (!a || !inArea(lat, lon) || f.geometry.type !== "Point") continue;
    const t = Date.parse(a.timestamp);
    if (!current(t, now, 300000) || !a.mmsi) continue;
    rows.push({
      id: String(a.mmsi),
      label: String(a.name || "Vessel").slice(0, 48),
      ...coords(lat, lon),
      t,
      course: Number.isFinite(a.cog) && a.cog >= 0 && a.cog < 360 ? a.cog : null,
      speed: Number.isFinite(a.sog) && a.sog >= 0 && a.sog < 80 ? a.sog * 0.514444 : 0,
      altitude: 0,
    });
  }
  return {
    t: rows.length ? Math.max(...rows.map((r) => r.t)) : fresh(Date.parse(data.timestamp), now, 300000),
    rows,
  };
}

const sources = {
  trains: ["https://gtfs.ovapi.nl/nl/trainUpdates.pb", trains, 60000],
  aircraft: ["https://api.adsb.lol/v2/lat/51.92/lon/4.48/dist/10", aircraft, 12000],
  check: ["https://api.ridecheck.app/gbfs/v3/rotterdam/vehicle_status.json", (d) => shared(d, "Check"), 300000],
  donkey: [
    "https://stables.donkey.bike/api/public/gbfs/3.0/donkey_rt/vehicle_status.json",
    (d) => shared(d, "Donkey Republic"),
    60000,
  ],
  ships: [process.env.AIS_GEOJSON_URL || (process.env.AISSTREAM_API_KEY ? "stream" : null), ships, 30000],
};

async function read(key, url, parse) {
  if (key === "ships" && url === "stream") return parse(await sampleAis(process.env.AISSTREAM_API_KEY));
  const headers =
    key === "ships" && process.env.AIS_BEARER_TOKEN
      ? { Authorization: "Bearer " + process.env.AIS_BEARER_TOKEN }
      : {};
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(7200), redirect: "error" });
  if (!res.ok) throw Error("Upstream HTTP " + res.status);
  const parts = [];
  let length = 0;
  for await (const chunk of res.body) {
    if ((length += chunk.length) > 12_000_000) throw Error("Response too large");
    parts.push(chunk);
  }
  const bytes = Buffer.concat(parts);
  return parse(key === "trains" ? bytes : JSON.parse(bytes.toString()));
}
export function createMobilityHandler(load = read) {
  const cache = new Map();
  const vessels = new Map();
  return async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    const key = new URL(req.url, "http://localhost").searchParams.get("source");
    if (req.method !== "GET" || !Object.hasOwn(sources, key)) {
      res.statusCode = 400;
      res.end("{}");
      return;
    }
    const [url, parse, ttl] = sources[key];
    if (!url) {
      res.end('{"status":"unconfigured"}');
      return;
    }
    const now = Date.now();
    let hit = cache.get(key);
    if (!hit || hit.until <= now) {
      const pending = load(key, url, parse)
        .then((batch) => {
          if (key !== "ships" || url !== "stream") return batch;
          for (const row of batch.rows) if ((vessels.get(row.id)?.t ?? 0) < row.t) vessels.set(row.id, row);
          for (const [id, row] of vessels) if (!current(row.t, Date.now(), 300000)) vessels.delete(id);
          return { ...batch, rows: [...vessels.values()] };
        })
        .catch(() => null);
      hit = { until: now + ttl, pending };
      cache.set(key, hit);
    }
    const value = await hit.pending;
    if (!value) {
      res.statusCode = 503;
      res.end('{"status":"unavailable"}');
      return;
    }
    res.setHeader(
      "Cache-Control",
      "public, max-age=0, s-maxage=" + Math.max(1, Math.floor((hit.until - Date.now()) / 1000)),
    );
    res.end(JSON.stringify(value));
  };
}
