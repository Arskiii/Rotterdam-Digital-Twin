import test from "node:test";
import assert from "node:assert/strict";
import { aircraft, createMobilityHandler, shared, ships } from "../server/mobility.mjs";
import { positionFeature, sampleAis } from "../server/ais.mjs";

const now = Date.parse("2026-10-23T12:00:00Z");
const at = new Date(now).toISOString();
const here = { lat: 51.92, lon: 4.48 };

test("aircraft use source age, not download time, and convert feet and knots", () => {
  const flight = { ...here, hex: "a", flight: " RTM1 ", gs: 120, track: 91, alt_geom: 1000, seen_pos: 20 };
  const rows = aircraft(
    { now, ac: [flight, { ...flight, lat: 52.33 }, { ...flight, seen_pos: 95 }] },
    now,
  ).rows;
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    id: "a",
    label: "RTM1",
    x: 0,
    y: 0,
    t: now - 20000,
    altitude: 304.8,
    speed: 120 * 0.514444,
    course: 91,
  });
  assert.throws(() => aircraft({ now: now - 100000, ac: [] }, now), /expired/);
});

test("only available local shared vehicles are exposed, with no rental IDs", () => {
  const bike = { ...here, vehicle_type_id: "ebike", vehicle_id: "private" };
  const data = {
    last_updated: at,
    data: {
      vehicles: [
        bike,
        { ...bike, vehicle_type_id: "check_moped_rotterdam_75" },
        { ...bike, is_reserved: true },
        { ...bike, is_disabled: true },
        { ...bike, lon: 6 },
      ],
    },
  };
  assert.deepEqual(shared(data, "operator", now).rows, [
    { x: 0, y: 0, kind: "bike", operator: "operator" },
    { x: 0, y: 0, kind: "scooter", operator: "operator" },
  ]);
  assert.throws(() => shared(data, "operator", now + 1201000), /expired/);
});

test("AIS accepts recent WGS84 positions with bounded SOG and COG only", () => {
  const point = {
    geometry: { type: "Point", coordinates: [4.48, 51.92] },
    properties: { mmsi: "123", name: "Barge", timestamp: at, sog: 4, cog: 500 },
  };
  const result = ships(
    {
      features: [
        point,
        { ...point, geometry: { type: "Point", coordinates: [5, 51.92] } },
        { ...point, properties: { ...point.properties, timestamp: new Date(0).toISOString() } },
      ],
    },
    now,
  );
  assert.deepEqual(result.rows, [
    { x: 0, y: 0, altitude: 0, id: "123", label: "Barge", t: now, course: null, speed: 4 * 0.514444 },
  ]);
  assert.throws(() => ships({ features: [point] }, now + 301000), /expired/);
});

test("AISStream subscriptions cover the city, deduplicate reports and close", async () => {
  const report = {
    MessageType: "PositionReport",
    MetaData: { MMSI: 123, ShipName: "Barge  ", time_utc: "2026-10-23 12:00:00.000000000 +0000 UTC" },
    Message: { PositionReport: { Valid: true, Latitude: 51.92, Longitude: 4.48, Sog: 6, Cog: 180 } },
  };
  assert.equal(positionFeature({}), null);
  let closed = false;
  class Socket {
    constructor() {
      queueMicrotask(() => this.onopen());
    }
    send(message) {
      const subscription = JSON.parse(message);
      assert.equal(subscription.APIKey, "fixture");
      assert.deepEqual(subscription.BoundingBoxes, [
        [
          [51.84, 4.34],
          [52, 4.62],
        ],
      ]);
      this.onmessage({ data: JSON.stringify(report) });
      this.onmessage({ data: JSON.stringify(report) });
      this.onclose();
    }
    close() {
      closed = true;
    }
  }
  const geo = await sampleAis("fixture", Socket);
  const rows = ships(geo, now).rows;
  assert.equal(closed, true);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].label, "Barge");
  assert.equal(rows[0].t, now);
});

test("independent source requests coalesce and unsupported sources never reach the provider", async () => {
  let calls = 0;
  const handler = createMobilityHandler(async (key) => {
    calls++;
    if (key === "aircraft") throw Error("upstream");
    return { t: now, rows: [] };
  });
  async function get(key) {
    const response = {
      statusCode: 200,
      setHeader() {},
      end(s) {
        this.payload = JSON.parse(s);
      },
    };
    await handler({ method: "GET", url: "/?source=" + key }, response);
    return response;
  }
  const [rail, other, bad, unsupported] = await Promise.all([
    get("trains"),
    get("trains"),
    get("aircraft"),
    get("unknown"),
  ]);
  assert.equal(calls, 2);
  assert.equal(rail.statusCode, 200);
  assert.deepEqual(other.payload, rail.payload);
  assert.equal(bad.statusCode, 503);
  assert.equal(unsupported.statusCode, 400);
});
