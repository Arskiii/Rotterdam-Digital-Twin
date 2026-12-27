#!/usr/bin/env node
// Live city state, one compact snapshot: real traffic flows (NDW), open
// bascule bridges (NDW situation feed), public-transport vehicle positions
// (OVapi GTFS-RT), Maas water level (Rijkswaterstaat), weather (Buienradar)
// and air quality (Luchtmeetnet).
//
//   node scripts/fetch-live.mjs [--out path]     (npm run fetch-live)
//
// Writes public/data/live/live.json by default. Designed to run every few
// minutes from .github/workflows/deploy.yml (which publishes to the `live`
// branch for the deployed app) and on demand locally. Each feed fails soft:
// a broken source drops its section, everything else still updates.
//
// Behind an HTTPS proxy run with NODE_USE_ENV_PROXY=1 (the npm script sets it).

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { dutchStationTime } from "./lib/station-time.mjs";
import { BBOX, ORIGIN, M_PER_LAT, M_PER_LON } from "./lib/city.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = process.argv.includes("--out")
  ? process.argv[process.argv.indexOf("--out") + 1]
  : join(ROOT, "public", "data", "live", "live.json");

const px = (lon) => +(((lon - ORIGIN.lon) * M_PER_LON).toFixed(1));
const py = (lat) => +(((lat - ORIGIN.lat) * M_PER_LAT).toFixed(1));
const inBbox = (lat, lon) => lat > BBOX.s && lat < BBOX.n && lon > BBOX.w && lon < BBOX.e;

const UA = { "User-Agent": "rotterdam-intelligence-platform/1.0 (research; contact via github)" };
const getBuf = async (url, signal) => {
  const res = await fetch(url, { headers: UA, signal: signal ?? AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
};
const getJson = async (url, signal) => {
  const res = await fetch(url, { headers: UA, signal: signal ?? AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
};
const rx = (s, re) => s.match(re)?.[1] ?? null;

function sourceTime(value, now = Date.now()) {
  const time = Date.parse(value ?? "");
  if (!Number.isFinite(time) || time > now + 60_000) throw new Error("Missing or invalid source timestamp");
  return new Date(time).toISOString();
}

/** Iterate <tag …>…</tag> blocks in an XML string. */
function* blocks(xml, tag) {
  const close = `</${tag}>`;
  let from = 0;
  for (;;) {
    const start = xml.indexOf(`<${tag}`, from);
    if (start === -1) return;
    const end = xml.indexOf(close, start);
    if (end === -1) return;
    yield xml.slice(start, end + close.length);
    from = end + close.length;
  }
}

// ---------------- NL time-of-day minutes for a Date ----------------
function todMinNL(date) {
  const parts = new Intl.DateTimeFormat("nl-NL", {
    timeZone: "Europe/Amsterdam", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(date);
  return +parts.find((p) => p.type === "hour").value * 60 + +parts.find((p) => p.type === "minute").value;
}

// ---------------- 1. live traffic flows (NDW trafficspeed) ----------------
async function fetchTraffic(signal) {
  const ndw = JSON.parse(readFileSync(join(ROOT, "public", "data", "ndw.json"), "utf8"));
  const xml = gunzipSync(await getBuf("https://opendata.ndw.nu/trafficspeed.xml.gz", signal)).toString("utf8");
  return parseTraffic(xml, ndw.stations);
}

export function parseTraffic(xml, stations, now = Date.now()) {
  const siteToStation = new Map();
  stations.forEach((st, i) => {
    for (const id of st.ids ?? []) siteToStation.set(id, i);
  });
  if (!siteToStation.size) throw new Error("ndw.json has no station ids — rerun: npm run fetch-ndw");

  const pubTime = sourceTime(rx(xml, /<publicationTime>([^<]+)</), now);
  const flow = new Float64Array(stations.length);
  const measured = new Uint8Array(stations.length);
  const speedSum = new Float64Array(stations.length);
  const speedN = new Float64Array(stations.length);
  let oldest = Infinity;
  for (const rec of blocks(xml, "siteMeasurements")) {
    const id = rx(rec, /measurementSiteReference id="([^"]+)"/);
    const si = id ? siteToStation.get(id) : undefined;
    if (si === undefined) continue;
    const measuredAt = Date.parse(rx(rec, /<measurementTimeDefault>([^<]+)</) ?? "");
    if (!Number.isFinite(measuredAt) || measuredAt > now + 60_000 || now - measuredAt > 5 * 60_000) continue;
    let valid = false;
    for (const m of rec.matchAll(/<vehicleFlowRate>([\d.\-]+)<\/vehicleFlowRate>/g)) {
      const v = parseFloat(m[1]);
      if (v >= 0) { flow[si] += v; measured[si] = 1; valid = true; }
    }
    for (const m of rec.matchAll(/<speed>([\d.\-]+)<\/speed>/g)) {
      const v = parseFloat(m[1]);
      if (v > 0 && v < 200) { speedSum[si] += v; speedN[si]++; valid = true; }
    }
    if (valid) oldest = Math.min(oldest, measuredAt);
  }
  const s = [];
  for (let i = 0; i < stations.length; i++) {
    if (measured[i]) s.push([i, Math.round(flow[i]), speedN[i] ? +(speedSum[i] / speedN[i]).toFixed(1) : 0]);
  }
  const t = Number.isFinite(oldest) ? new Date(oldest).toISOString() : pubTime;
  return { t, todMin: todMinNL(new Date(t)), s };
}

// ---------------- 2. open bascule bridges (NDW actueel_beeld) ----------------
function loadGraphForBridges() {
  const buf = readFileSync(join(ROOT, "public", "data", "graph.bin"));
  let pos = 0;
  const u8 = () => buf.readUInt8(pos++);
  const u16 = () => { const v = buf.readUInt16LE(pos); pos += 2; return v; };
  const u32 = () => { const v = buf.readUInt32LE(pos); pos += 4; return v; };
  const f32 = () => { const v = buf.readFloatLE(pos); pos += 4; return v; };
  if (u32() !== 0x474d5452 || u32() !== 4) throw new Error("graph.bin v4 expected");
  const nodeCount = u32();
  pos += nodeCount * 9;
  // note: u32() advances pos, so read counts BEFORE compounding into pos
  const sigCount = u32();
  pos += sigCount * 8;
  const auxCount = u32();
  pos += auxCount * 12;
  const clCount = u32();
  pos += clCount * 12;
  const eCount = u32();
  const edges = [];
  for (let i = 0; i < eCount; i++) {
    pos += 8;
    const cls = u8();
    const flags = u8();
    pos += 2 + 4;
    const geoOff = u32();
    const geoN = u16();
    pos += 1; // district
    const modeMask = u8();
    const nameIdx = u16();
    edges.push({ cls, flags, geoOff, geoN, modeMask, nameIdx });
  }
  const nameCount = u16();
  const names = [];
  for (let i = 0; i < nameCount; i++) {
    const len = u8();
    names.push(buf.toString("utf8", pos, pos + len));
    pos += len;
  }
  const geoCount = u32();
  const geo = new Float32Array(geoCount * 2);
  for (let i = 0; i < geoCount * 2; i++) geo[i] = f32();
  return { edges, names, geo };
}

/** Car edges near a projected point: [{e, d, bridge, nameIdx}] sorted by distance. */
function edgesNear(g, x, y, radius) {
  const hits = [];
  for (let e = 0; e < g.edges.length; e++) {
    const ed = g.edges[e];
    if (!(ed.modeMask & 1)) continue; // car edges only
    let best = Infinity;
    for (let k = 0; k < ed.geoN; k++) {
      const d = Math.hypot(g.geo[(ed.geoOff + k) * 2] - x, g.geo[(ed.geoOff + k) * 2 + 1] - y);
      if (d < best) best = d;
    }
    if (best > radius) continue;
    hits.push({ e, d: best, bridge: (ed.flags & 4) !== 0, nameIdx: ed.nameIdx });
  }
  return hits.sort((a, b) => a.d - b.d);
}

// situationRecord type → incident kind:
// 0 accident, 1 obstruction, 2 jam, 3 road closure, 4 roadworks / lane closure
function recordKind(rec) {
  if (rec.includes('xsi:type="sit:Accident"')) return 0;
  if (rec.includes('xsi:type="sit:VehicleObstruction"') || rec.includes('xsi:type="sit:GeneralObstruction"')) return 1;
  if (rec.includes('xsi:type="sit:AbnormalTraffic"')) return 2;
  if (rec.includes("<sit:roadOrCarriagewayOrLaneManagementType>roadClosed<")) return 3;
  if (
    rec.includes('xsi:type="sit:MaintenanceWorks"') ||
    rec.includes('xsi:type="sit:ConstructionWorks"') ||
    rec.includes("<sit:roadOrCarriagewayOrLaneManagementType>laneClosures<") ||
    rec.includes("<sit:roadOrCarriagewayOrLaneManagementType>carriagewayClosures<") ||
    rec.includes("<sit:roadOrCarriagewayOrLaneManagementType>narrowLanes<")
  ) {
    return 4;
  }
  return -1;
}

async function fetchSituations(signal) {
  const xml = gunzipSync(await getBuf("https://opendata.ndw.nu/actueel_beeld.xml.gz", signal)).toString("utf8");
  const now = Date.now();
  const situationsAt = sourceTime(rx(xml, /<(?:\w+:)?publicationTime>([^<]+)</), now);
  const openBridges = [];
  const rawIncidents = [];
  for (const rec of blocks(xml, "sit:situationRecord")) {
    const isBridge = rec.includes("<sit:generalNetworkManagementType>bridgeSwingInOperation<");
    const kind = recordKind(rec);
    if (!isBridge && kind < 0) continue;
    const lat = parseFloat(rx(rec, /<loc:latitude>([\d.\-]+)</) ?? "NaN");
    const lon = parseFloat(rx(rec, /<loc:longitude>([\d.\-]+)</) ?? "NaN");
    if (!inBbox(lat, lon)) continue;
    if (rec.includes("<sit:probabilityOfOccurrence>riskOf<")) continue; // planned, not happening
    const start = Date.parse(rx(rec, /<com:overallStartTime>([^<]+)</) ?? "");
    const endRaw = rx(rec, /<com:overallEndTime>([^<]+)</);
    const end = endRaw ? Date.parse(endRaw) : now + 10 * 60_000;
    if (!(start <= now + 60_000 && end >= now - 60_000)) continue; // active window only
    if (isBridge) openBridges.push({ lat, lon, until: new Date(end).toISOString() });
    else rawIncidents.push({ lat, lon, kind, until: new Date(end).toISOString() });
  }
  if (!openBridges.length && !rawIncidents.length) return { situationsAt, bridges: [], incidents: [] };

  const g = loadGraphForBridges();
  const bridges = [];
  for (const b of openBridges) {
    const x = px(b.lon), y = py(b.lat);
    // bascule spans are bridge-flagged; fall back to nearest edges when tagging is missing
    let use = edgesNear(g, x, y, 130).filter((h) => h.bridge);
    if (!use.length) use = edgesNear(g, x, y, 60);
    if (!use.length) continue;
    use = use.slice(0, 10);
    const nameVotes = new Map();
    for (const h of use) nameVotes.set(h.nameIdx, (nameVotes.get(h.nameIdx) ?? 0) + 1);
    const topName = [...nameVotes.entries()].sort((a, b) => b[1] - a[1])[0][0];
    bridges.push({
      name: g.names[topName] ?? "BASCULE BRIDGE",
      x, y,
      edges: use.map((h) => h.e),
      until: b.until,
    });
  }
  const incidents = [];
  for (const inc of rawIncidents.slice(0, 90)) {
    const x = px(inc.lon), y = py(inc.lat);
    const near = edgesNear(g, x, y, 60);
    incidents.push({
      x, y,
      kind: inc.kind,
      edge: near.length ? near[0].e : -1,
      name: near.length ? g.names[near[0].nameIdx] ?? "" : "",
      until: inc.until,
    });
  }
  return { situationsAt, bridges, incidents };
}

// ---------------- 3. transit vehicle positions (OVapi GTFS-RT) ----------------
export function* pbFields(b, start = 0, end = b.length) {
  let p = start;
  while (p < end) {
    let shift = 0n, key = 0n;
    for (;;) { const byte = b[p++]; key |= BigInt(byte & 0x7f) << shift; if (!(byte & 0x80)) break; shift += 7n; }
    const field = Number(key >> 3n), wt = Number(key & 7n);
    if (wt === 0) { let v = 0n; shift = 0n; for (;;) { const byte = b[p++]; v |= BigInt(byte & 0x7f) << shift; if (!(byte & 0x80)) break; shift += 7n; } yield { field, wt, varint: v }; }
    else if (wt === 1) { yield { field, wt, off: p }; p += 8; }
    else if (wt === 2) { let len = 0n; shift = 0n; for (;;) { const byte = b[p++]; len |= BigInt(byte & 0x7f) << shift; if (!(byte & 0x80)) break; shift += 7n; } yield { field, wt, off: p, len: Number(len) }; p += Number(len); }
    else if (wt === 5) { yield { field, wt, off: p }; p += 4; }
    else throw new Error(`protobuf wire type ${wt}`);
  }
}

// GTFS route_type → our kind: 0 tram, 1 metro, 2 bus, 3 train, 4 ferry.
// Ferries matter here in a way they would not in most cities: route_type 4 in
// this bbox is the Waterbus, genuine vessel traffic on the Maas. It is the
// only live shipping the open feeds carry — Dutch AIS is not published openly,
// so cargo movements in the port remain out of reach.
const KIND = { 0: 0, 1: 1, 3: 2, 2: 3, 4: 4 };

// GTFS-RT VehiclePosition.current_status
const STOPPED_AT = 1;

/** VehicleDescriptor → its id (the RET fleet number for metros and trams). */
function vehicleId(buf, off, len) {
  for (const d of pbFields(buf, off, off + len)) {
    if (d.field === 1 && d.wt === 2) return buf.toString("utf8", d.off, d.off + d.len);
  }
  return "";
}

/** StopTimeEvent → { delay, time } (both optional in the spec). */
export function stopTimeEvent(buf, off, len) {
  let delay = null;
  let time = null;
  for (const a of pbFields(buf, off, off + len)) {
    if (a.field === 1 && a.wt === 0) delay = Number(BigInt.asIntN(64, a.varint));
    if (a.field === 2 && a.wt === 0) time = Number(BigInt.asIntN(64, a.varint));
  }
  return { delay, time };
}

/**
 * Where every tram, metro, bus and train in the coverage area actually is,
 * carrying the identity that makes a vehicle answerable: which line, which
 * trip, which stop it is working toward, and whether it is berthed or moving.
 *
 * OVapi does not populate bearing or speed for rail vehicles (verified: 0 of
 * 24 metros carry either), so neither is read — a synthesised heading would be
 * a fabricated measurement. Direction of travel comes from the stop sequence
 * instead, which is real.
 */
async function fetchVehicles(routes, signal) {
  const buf = await getBuf("https://gtfs.ovapi.nl/nl/vehiclePositions.pb", signal);
  return parseVehiclePositions(buf, routes);
}

/** GTFS-RT publication time must be present and recent, even for an empty feed. */
export function realtimeTime(buf, now = Date.now()) {
  let seconds = 0;
  for (const field of pbFields(buf)) {
    if (field.field !== 1 || field.wt !== 2) continue;
    for (const header of pbFields(buf, field.off, field.off + field.len)) {
      if (header.field === 3 && header.wt === 0) seconds = Number(header.varint);
    }
  }
  if (!seconds || now - seconds * 1000 > 5 * 60_000) throw new Error("GTFS-RT publication is missing or stale");
  return sourceTime(new Date(seconds * 1000).toISOString(), now);
}

export function parseVehiclePositions(buf, routes, now = Date.now()) {
  const publication = realtimeTime(buf, now);
  const nowSec = now / 1000;
  const v = [];
  let oldest = Infinity;
  for (const ent of pbFields(buf)) {
    if (ent.field !== 2 || ent.wt !== 2) continue;
    for (const e of pbFields(buf, ent.off, ent.off + ent.len)) {
      if (e.field !== 4 || e.wt !== 2) continue; // VehiclePosition
      let lat = null, lon = null, routeId = "", tripId = "", ts = 0;
      let seq = -1, status = -1, stopId = "", vid = "";
      for (const f of pbFields(buf, e.off, e.off + e.len)) {
        if (f.field === 1 && f.wt === 2) {
          for (const t of pbFields(buf, f.off, f.off + f.len)) {
            if (t.field === 1 && t.wt === 2) tripId = buf.toString("utf8", t.off, t.off + t.len);
            if (t.field === 5 && t.wt === 2) routeId = buf.toString("utf8", t.off, t.off + t.len);
          }
        }
        if (f.field === 2 && f.wt === 2) {
          for (const p of pbFields(buf, f.off, f.off + f.len)) {
            if (p.field === 1 && p.wt === 5) lat = buf.readFloatLE(p.off);
            if (p.field === 2 && p.wt === 5) lon = buf.readFloatLE(p.off);
          }
        }
        if (f.field === 3 && f.wt === 0) seq = Number(f.varint);
        if (f.field === 4 && f.wt === 0) status = Number(f.varint);
        if (f.field === 5 && f.wt === 0) ts = Number(f.varint);
        if (f.field === 7 && f.wt === 2) stopId = buf.toString("utf8", f.off, f.off + f.len);
        if (f.field === 8 && f.wt === 2) vid = vehicleId(buf, f.off, f.len);
      }
      if (lat === null || !inBbox(lat, lon)) continue;
      if (!ts || nowSec - ts > 240 || ts > nowSec + 60) continue;
      const r = routes[routeId];
      const kind = r ? KIND[r[2]] : undefined;
      if (kind === undefined) continue;
      oldest = Math.min(oldest, ts * 1000);
      // [x, y, kind, line, tripId, stopSeq, berthed, vehicleId, fixAgeSec]
      v.push([
        px(lon), py(lat), kind, r[1] ?? "", tripId, seq,
        status === STOPPED_AT ? 1 : 0, vid,
        ts ? Math.round(nowSec - ts) : -1,
      ]);
    }
  }
  return { t: new Date(now).toISOString(), observedAt: Number.isFinite(oldest) ? new Date(oldest).toISOString() : publication, v };
}

// ---------------- the Rotterdam timetable (data/ret-timetable.bin) ----------------

let timetableCache = null;

/** Parse the packed timetable once per process. */
function loadTimetable() {
  if (timetableCache) return timetableCache;
  timetableCache = parseTimetable(readFileSync(join(ROOT, "data", "ret-timetable.bin")));
  return timetableCache;
}

export function parseTimetable(buf) {
  let pos = 0;
  const u8 = () => buf.readUInt8(pos++);
  const u16 = () => { const v = buf.readUInt16LE(pos); pos += 2; return v; };
  const u32 = () => { const v = buf.readUInt32LE(pos); pos += 4; return v; };
  const str = () => { const n = u16(); const s = buf.toString("utf8", pos, pos + n); pos += n; return s; };
  const strList = () => { const n = u32(); const a = new Array(n); for (let i = 0; i < n; i++) a[i] = str(); return a; };

  if (buf.toString("ascii", 0, 4) !== "RTTT") throw new Error("ret-timetable.bin: bad magic");
  pos = 4;
  if (u16() !== 1) throw new Error("ret-timetable.bin: unsupported version");
  const lines = strList();
  const stops = strList();
  const headsigns = strList();
  const dateSetCount = u32();
  const dateSets = new Array(dateSetCount);
  for (let i = 0; i < dateSetCount; i++) {
    const n = u32();
    const s = new Set();
    for (let k = 0; k < n; k++) s.add(u32());
    dateSets[i] = s;
  }
  const tripCount = u32();
  const trips = new Array(tripCount);
  for (let i = 0; i < tripCount; i++) {
    const id = str();
    const line = u16();
    const kind = u8();
    const head = u16();
    const dates = u16();
    const n = u16();
    const callStop = new Uint16Array(n);
    const callSec = new Uint16Array(n);
    for (let k = 0; k < n; k++) { callStop[k] = u16(); callSec[k] = u16(); }
    trips[i] = { id, line, kind, head, dates, callStop, callSec };
  }
  return { lines, stops, headsigns, dateSets, trips };
}

/** Offset of a timezone from UTC, in ms, at a given instant. */
function tzOffsetMs(date, tz) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hour12: false,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    })
      .formatToParts(date)
      .map((x) => [x.type, x.value])
  );
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - date.getTime();
}

/** Unix seconds at 00:00 Europe/Amsterdam on a YYYYMMDD service date. */
function serviceMidnight(yyyymmdd) {
  const y = Math.floor(yyyymmdd / 10000);
  const m = Math.floor(yyyymmdd / 100) % 100;
  const d = yyyymmdd % 100;
  const guess = Date.UTC(y, m - 1, d, 0, 0, 0);
  // one correction pass settles it except exactly at a DST boundary, where
  // the timetable's own local clock is ambiguous anyway
  const off = tzOffsetMs(new Date(guess), "Europe/Amsterdam");
  return (guess - off) / 1000;
}

/** YYYYMMDD (as a number) for a date, in Amsterdam local terms. */
function serviceDateNum(date) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam", year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(date)
      .map((x) => [x.type, x.value])
  );
  return +`${p.year}${p.month}${p.day}`;
}

/**
 * Live running delay per trip, from GTFS-RT tripUpdates.
 *
 * OVapi publishes stop updates for calls a trip has ALREADY made, so the last
 * row is the freshest read on how late the vehicle is running. That delay is
 * what gets carried forward onto its remaining scheduled calls — the same
 * arithmetic a platform display does.
 */
async function fetchTripDelays(signal) {
  const buf = await getBuf("https://gtfs.ovapi.nl/nl/tripUpdates.pb", signal);
  return parseTripDelays(buf);
}

export function parseTripDelays(buf, now = Date.now()) {
  const publication = Date.parse(realtimeTime(buf, now));
  const delays = new Map(); // tripId → { delay, cancelled }
  for (const ent of pbFields(buf)) {
    if (ent.field !== 2 || ent.wt !== 2) continue;
    for (const e of pbFields(buf, ent.off, ent.off + ent.len)) {
      if (e.field !== 3 || e.wt !== 2) continue; // TripUpdate
      let tripId = "";
      let cancelled = false;
      let delay = null;
      let measuredAt = publication;
      for (const f of pbFields(buf, e.off, e.off + e.len)) {
        if (f.field === 4 && f.wt === 0) measuredAt = Number(f.varint) * 1000;
        if (f.field === 1 && f.wt === 2) {
          for (const t of pbFields(buf, f.off, f.off + f.len)) {
            if (t.field === 1 && t.wt === 2) tripId = buf.toString("utf8", t.off, t.off + t.len);
            if (t.field === 6 && t.wt === 0) cancelled = Number(t.varint) === 3; // CANCELED
          }
        }
        if (f.field === 2 && f.wt === 2) {
          let arr = null, dep = null;
          for (const s of pbFields(buf, f.off, f.off + f.len)) {
            if (s.field === 2 && s.wt === 2) arr = stopTimeEvent(buf, s.off, s.len);
            if (s.field === 3 && s.wt === 2) dep = stopTimeEvent(buf, s.off, s.len);
          }
          const d = dep?.delay ?? arr?.delay;
          if (d !== null && d !== undefined) delay = d; // keep the last one seen
        }
      }
      if (tripId && now - measuredAt <= 5 * 60_000 && measuredAt <= now + 60_000) {
        delays.set(tripId, { delay: delay ?? 0, live: delay !== null, cancelled });
      }
    }
  }
  return delays;
}

/**
 * The departure board: for every RET metro and tram station, the next few
 * services with a predicted time.
 *
 * scheduled call (timetable) + running delay (GTFS-RT) = when it actually
 * turns up. Trips with no RT row fall back to the schedule and are flagged so
 * the UI can say so rather than implying a measurement it does not have.
 *
 * Buses are left out on purpose: they would multiply the snapshot several
 * times over for a fleet the platform does not model.
 */
async function fetchDepartures(atSec = Math.floor(Date.now() / 1000), onlyTrips = null, signal, transit) {
  const tt = transit?.timetable ?? loadTimetable();
  const stopTable = transit?.stops ?? JSON.parse(readFileSync(join(ROOT, "data", "gtfs-stops.json"), "utf8"));
  // A realtime outage leaves explicitly scheduled services, never old delays.
  const delays = await fetchTripDelays(signal).catch(() => new Map());
  const nowSec = atSec;
  const HORIZON = 45 * 60;
  const PER_STOP = 6;
  // Waypoints per vehicle for the client to move along between position fixes.
  // A path has to outlast the delivery path: the CDN in front of the live
  // branch caps freshness at five minutes, so anything shorter than about
  // seven runs out before the next snapshot arrives. Bus stops are a few
  // hundred metres apart, which is roughly ten calls.
  //
  // There is no separate time horizon on a path: a count is the honest bound,
  // and a time limit only cost coverage. A vehicle reported on a trip that
  // departs in half an hour is sitting at its origin waiting to start, and
  // capping paths at twenty minutes left seven such vehicles a night with no
  // path at all — frozen on the map for want of a first waypoint to wait at.
  const PLAN_STOPS = 10;
  // How far ahead a trip can start and still be worth a path. The board keeps
  // its own tighter window per row; this only decides which trips are walked.
  const PLAN_LOOKAHEAD = 90 * 60;

  // A service day runs past midnight, so yesterday's late trips are still
  // arriving; both dates are scanned against their own local midnight.
  const now = new Date(nowSec * 1000);
  const days = [
    serviceDateNum(new Date(now.getTime() - 86_400_000)),
    serviceDateNum(now),
  ].map((d) => ({ date: d, base: serviceMidnight(d) }));

  /** stationKey → { name, x, y, rows } */
  const stations = new Map();
  /** tripId → [[x, y, secondsFromSnapshot], …] — where this trip is due next */
  const plans = {};
  const details = {};
  const stationOf = (gtfsStopId) => {
    const s = stopTable[gtfsStopId];
    if (!s) return null;
    const parent = s.p && stopTable[s.p] ? s.p : null;
    const key = parent ?? gtfsStopId;
    let st = stations.get(key);
    if (!st) {
      const src = parent ? stopTable[parent] : s;
      stations.set(key, (st = { name: src.n || s.n, x: src.x, y: src.y, rows: [] }));
    }
    return st;
  };

  let liveTrips = 0;
  for (const trip of tt.trips) {
    const rt = delays.get(trip.id);
    if (rt?.cancelled) continue;
    const set = tt.dateSets[trip.dates];
    const shift = rt?.delay ?? 0;
    // A vehicle reported on this trip right now is itself evidence that it is
    // running, whatever the calendar in the timetable extract says. Calendars
    // and the position feed drift apart — seven vehicles a snapshot were on
    // trips the extract only lists for yesterday — and a service the operator
    // is actively reporting is not one to leave frozen for a stale date set.
    // The board is not given this benefit: a row there is a promise about a
    // service, and only the published calendar can make that promise.
    const reported = onlyTrips?.has(trip.id) ?? false;
    for (const day of days) {
      const onCalendar = set.has(day.date);
      if (!onCalendar && !(reported && day === days[days.length - 1])) continue;
      // whole-trip window check before touching individual calls
      const n = trip.callSec.length;
      if (!n) continue;
      const firstAt = day.base + trip.callSec[0] * 2 + shift;
      const lastAt = day.base + trip.callSec[n - 1] * 2 + shift;
      if (lastAt < nowSec - 60 || firstAt > nowSec + PLAN_LOOKAHEAD) continue;
      if (rt?.live) liveTrips++;
      const dest = tt.headsigns[trip.head] || "";

      // The path this trip is scheduled to run, shifted by the delay the
      // operator reports for it — and by nothing else. A trip nobody reports
      // as late drives its published timetable exactly.
      //
      // It starts at the call the trip has ALREADY made, so the leg it is on
      // right now is bounded by the timetable at both ends. Anchoring that leg
      // to the last position fix instead would make an on-time service crawl
      // or sprint to reconcile a measurement that is already two minutes old
      // and reported at stop granularity — lateness the operator never
      // reported and the schedule does not support.
      // A path is only ever used to move a vehicle that exists. Building one
      // for every trip in the window cost 254 KB a snapshot to describe
      // thousands of services nobody could see; restricting it to the trips
      // the position feed actually reports leaves the same coverage at a
      // fraction of the weight.
      const wp = onlyTrips && !onlyTrips.has(trip.id) ? null : [];
      let prevCall = null;
      if (wp) {
        for (let k = 0; k < n; k++) {
          const at = Math.round(day.base + trip.callSec[k] * 2 + shift - nowSec);
          const stop = stopTable[tt.stops[trip.callStop[k]]];
          if (!stop) continue;
          // only the most recent past call is kept: it is where this leg began,
          // and whole metres, because sub-metre precision on a projected
          // position is noise repeated a few thousand times per snapshot
          const call = [Math.round(stop.x), Math.round(stop.y), at];
          if (at < 0) { prevCall = call; continue; }
          if (wp.length >= PLAN_STOPS) break;
          wp.push(call);
        }
        if (wp.length) {
          plans[trip.id] = prevCall ? [prevCall, ...wp] : wp;
          details[trip.id] = { destination: dest, delay: rt?.live ? shift : null };
        }
      }

      // Buses get a path but never a board row: RET runs 80 bus routes to 17
      // rail ones, and putting every bus stop on the departure boards would
      // multiply the station list — and the snapshot — several times over for
      // a question the platform is not trying to answer. Metro, tram and the
      // Waterbus piers do get boards; twelve piers is a rounding error next to
      // 215 stations, and "when is the next sailing" is the same question.
      for (let k = 0; k < n && trip.kind !== 2 && onCalendar; k++) {
        if (k === n - 1) continue; // nobody boards at the terminus
        const at = day.base + trip.callSec[k] * 2 + shift;
        if (at < nowSec - 60 || at > nowSec + HORIZON) continue;
        const st = stationOf(tt.stops[trip.callStop[k]]);
        if (!st) continue;
        // [line, kind, destination, secondsUntil, delaySec, isLive, tripId]
        st.rows.push([
          tt.lines[trip.line], trip.kind, dest,
          at - nowSec, shift, rt?.live ? 1 : 0, trip.id,
        ]);
      }
      break; // a trip only runs once across the two candidate days
    }
  }

  // A board belongs to a platform you can see. Filtering trips by geography
  // brings in whole networks that merely touch Rotterdam — HTM's Scheveningen
  // trams, the Waterbus down to Dordrecht — and their stops were being
  // published as clickable markers up to 15 km beyond the edge of the drawn
  // city, floating over nothing. The stop table stays wide on purpose, because
  // a metro running out to Hoek van Holland still needs those coordinates for
  // its path; it is only the boards that are clipped.
  const extent = JSON.parse(readFileSync(join(ROOT, "public", "data", "meta.json"), "utf8")).extent;
  const onMap = (x, y) => x >= extent.minX && x <= extent.maxX && y >= extent.minY && y <= extent.maxY;
  const stops = {};
  const dep = {};
  let offMap = 0;
  for (const [key, st] of stations) {
    if (!st.rows.length) continue;
    if (!onMap(st.x, st.y)) { offMap++; continue; }
    st.rows.sort((a, b) => a[3] - b[3]);
    stops[key] = [st.name, st.x, st.y];
    dep[key] = st.rows.slice(0, PER_STOP);
  }
  if (offMap) console.log(`    ${offMap} board stations dropped as outside the drawn map`);
  // planT, not t: the waypoint offsets are counted from the instant the
  // timetable was walked, and the walk itself takes a second or two
  return { t: new Date().toISOString(), planT: nowSec, stops, dep, liveTrips, plans, details };
}

// ---------------- 4. Maas water level (Rijkswaterstaat, Boerengat gauge) ----------------
async function fetchWater(signal) {
  const end = new Date();
  const begin = new Date(end.getTime() - 90 * 60_000);
  const iso = (d) => d.toISOString().replace(/\.\d+Z$/, ".000+00:00");
  const res = await fetch("https://ddapi20-waterwebservices.rijkswaterstaat.nl/ONLINEWAARNEMINGENSERVICES/OphalenWaarnemingen", {
    method: "POST",
    headers: { ...UA, "Content-Type": "application/json", "X-API-KEY": "rotterdam-digital-twin" },
    body: JSON.stringify({
      AquoPlusWaarnemingMetadata: { AquoMetadata: { Compartiment: { Code: "OW" }, Grootheid: { Code: "WATHTE" }, ProcesType: "meting", Eenheid: { Code: "cm" }, Hoedanigheid: { Code: "NAP" } } },
      Locatie: { Code: "rotterdam.nieuwemaas.boerengat" },
      Periode: { Begindatumtijd: iso(begin), Einddatumtijd: iso(end) },
    }),
    signal: signal ?? AbortSignal.timeout(60_000),
  });
  if (res.status === 204) throw new Error("RWS: no data in window");
  if (!res.ok) throw new Error(`RWS: HTTP ${res.status}`);
  return parseWater(await res.json(), end.getTime());
}

export function parseWater(j, now = Date.now()) {
  const m = (j.WaarnemingenLijst ?? [])
    .filter((series) => series.AquoMetadata?.ProcesType === "meting" &&
      series.AquoMetadata?.Eenheid?.Code === "cm" && series.AquoMetadata?.Hoedanigheid?.Code === "NAP")
    .flatMap((series) => series.MetingenLijst ?? [])
    .map((x) => ({ t: Date.parse(x.Tijdstip), cm: x.Meetwaarde?.Waarde_Numeriek }))
    .filter((x) => Number.isFinite(x.t) && x.t <= now + 60_000 && x.t >= now - 90 * 60_000 && Number.isFinite(x.cm) && Math.abs(x.cm) < 600)
    .sort((a, b) => a.t - b.t);
  if (!m.length) throw new Error("RWS: empty series");
  const last = m[m.length - 1];
  const first = m[0];
  const hours = (last.t - first.t) / 3_600_000;
  return {
    station: "Boerengat",
    cm: Math.round(last.cm),
    trend: hours > 0.2 ? +((last.cm - first.cm) / hours).toFixed(1) : 0, // cm/h
    t: new Date(last.t).toISOString(),
  };
}

// ---------------- 5. weather (Buienradar, Meetstation Rotterdam) ----------------
async function fetchWeather(signal) {
  const j = await getJson("https://data.buienradar.nl/2.0/feed/json", signal);
  const st =
    j.actual?.stationmeasurements?.find((s) => s.stationid === 6344) ??
    j.actual?.stationmeasurements?.find((s) => /rotterdam/i.test(s.stationname ?? ""));
  if (!st) throw new Error("Buienradar: Rotterdam station missing");
  return {
    t: dutchStationTime(st.timestamp),
    temp: st.temperature ?? null,
    wind: st.windspeed ?? null, // m/s
    dir: st.winddirectiondegrees ?? null,
    gust: st.windgusts ?? null,
    rain: st.precipitation ?? 0, // mm/h
    desc: String(st.weatherdescription ?? "").slice(0, 40),
  };
}

// ---------------- 6. air quality (Luchtmeetnet) ----------------
async function airStations(signal) {
  const cacheFile = join(ROOT, "data", "luchtmeetnet-stations.json");
  if (existsSync(cacheFile)) return JSON.parse(readFileSync(cacheFile, "utf8"));
  if (signal) throw new Error("Luchtmeetnet: station cache missing");
  const list = [];
  for (let page = 1; page <= 8; page++) {
    const j = await getJson(`https://api.luchtmeetnet.nl/open_api/stations?page=${page}&order_by=number`, signal);
    for (const s of j.data ?? []) list.push(s.number);
    if (page >= (j.pagination?.last_page ?? 1)) break;
  }
  const out = [];
  for (const number of list) {
    try {
      const d = (await getJson(`https://api.luchtmeetnet.nl/open_api/stations/${number}`, signal)).data;
      const [lon, lat] = d?.geometry?.coordinates ?? [];
      if (inBbox(lat, lon)) out.push({ number, name: String(d.location ?? number).slice(0, 40), x: px(lon), y: py(lat) });
    } catch {
      /* skip broken station */
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  writeFileSync(cacheFile, JSON.stringify(out));
  return out;
}

export async function fetchAir(signal) {
  const stations = await airStations(signal);
  const s = [];
  let oldestMeasuredAt = Infinity;
  let failure = "no recent measurements";
  const now = Date.now();
  await Promise.all(stations.map(async (st) => {
    try {
      const j = await getJson(`https://api.luchtmeetnet.nl/open_api/measurements?station_number=${st.number}&order_by=timestamp_measured&order_direction=desc&page=1`, signal);
      const latest = {};
      for (const m of j.data ?? []) {
        const measuredAt = Date.parse(m.timestamp_measured);
        if (latest[m.formula] === undefined && Number.isFinite(measuredAt) &&
            measuredAt <= now + 60_000 && now - measuredAt < 4 * 3_600_000 &&
            m.value !== null && m.value !== "" && Number.isFinite(+m.value)) {
          latest[m.formula] = { value: +(+m.value).toFixed(1), measuredAt };
        }
      }
      if (latest.NO2 !== undefined || latest.PM25 !== undefined) {
        s.push([st.x, st.y, latest.NO2?.value ?? null, latest.PM25?.value ?? null, st.name]);
        for (const item of [latest.NO2, latest.PM25]) if (item) oldestMeasuredAt = Math.min(oldestMeasuredAt, item.measuredAt);
      }
    } catch (error) {
      failure = error.message ?? "station offline";
    }
  }));
  if (!s.length) throw new Error(`Luchtmeetnet: ${failure}`);
  return { t: new Date(oldestMeasuredAt).toISOString(), s };
}

/** Avoid polling nine hourly air monitors on every city request. */
export function cachedSource(load, ttl, now = Date.now) {
  let cached, expires = 0, pending;
  return (signal) => {
    if (cached && now() < expires) return Promise.resolve(cached);
    pending ??= Promise.resolve().then(() => load(signal)).then((value) => {
      cached = value; expires = now() + ttl; return value;
    }).finally(() => { pending = null; });
    return pending;
  };
}
const cachedAir = cachedSource(fetchAir, 5 * 60_000);

// Independent feeds run together. The optional shared deadline keeps the public
// endpoint bounded; a slow water/air provider cannot hold transit indefinitely.
// Tests inject sources so failures never require a live upstream to reproduce.
export async function collectLiveSnapshot({ signal, sources, transit, log = console } = {}) {
  if (!sources) {
    const references = transit ?? Promise.resolve({
      routes: JSON.parse(readFileSync(join(ROOT, "data", "gtfs-routes.json"), "utf8")),
    });
    sources = {
      traffic: () => fetchTraffic(signal), situations: () => fetchSituations(signal),
      vehicles: async () => fetchVehicles((await references).routes, signal),
      departures: async (running) => fetchDepartures(undefined, running, signal, await references),
      water: () => fetchWater(signal), weather: () => fetchWeather(signal), air: () => cachedAir(signal),
    };
  }
  const out = { v: 3, t: new Date().toISOString() };
  let ok = 0;
  const read = async (key, fn) => {
    try {
      const value = await fn();
      if (key === "situations") Object.assign(out, value);
      else if (key === "departures") {
        const { plans, planT, details, ...rest } = value;
        out.departures = rest;
        if (out.vehicles) {
          const shift = planT - Math.round(Date.parse(out.vehicles.t) / 1000);
          if (shift) for (const points of Object.values(plans)) for (const point of points) point[2] += shift;
          out.vehicles.plan = plans;
          if (details) out.vehicles.details = details;
        }
      } else out[key] = value;
      ok++;
      log.log(`  + ${key}`);
    } catch (err) {
      log.warn(`  ! ${key}: ${err.message ?? err}`);
    }
  };
  const vehicles = read("vehicles", sources.vehicles);
  await Promise.all([
    vehicles,
    vehicles.then(() => read("departures", () => sources.departures(
      new Set((out.vehicles?.v ?? []).map((v) => v[4]).filter(Boolean))
    ))),
    ...["traffic", "situations", "water", "weather", "air"].map((key) => read(key, sources[key])),
  ]);
  if (!ok) throw new Error("every live feed failed — not publishing snapshot");
  return out;
}

async function main() {
  const out = await collectLiveSnapshot();
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(out));
  console.log(`live snapshot → ${OUT}`);
}

// Run when invoked directly; stay importable so the departure/plan builder can
// be exercised at a chosen hour. Rotterdam runs one tram at 01:40, which is a
// poor time to find out whether the timetable projection is right.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

export { fetchDepartures, loadTimetable, serviceMidnight, serviceDateNum };
