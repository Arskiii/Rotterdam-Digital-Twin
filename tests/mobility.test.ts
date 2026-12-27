import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { parseTransit, type Graph, type NdwStation } from "../src/data/loader";
import { fineSpeeds } from "../src/data/archive";
import { parseBatch } from "../src/data/mobility";
import { LiveTransitLayer } from "../src/render/transit";
import { PathIndex, samplePath } from "../src/render/paths";
import { localPose } from "../src/render/fleet";
import { roadConditions, sampleDemand, stationUpdate } from "../src/sim/measured";

const binary = readFileSync("public/data/transit.bin");
const routes = parseTransit(binary.buffer.slice(binary.byteOffset, binary.byteOffset + binary.length));
const shapes = JSON.parse(readFileSync("public/data/service-paths.json", "utf8"));
const epoch = 1800000000000;
afterEach(() => vi.useRealTimers());

it("follows the curve from Leuvehaven to Wilhelminaplein and descends below the Maas", () => {
  const idx = new PathIndex(routes);
  for (const line of ["D", "E"]) {
    const leg = idx.leg(1, line, [121, -697, 0], [931, -1403, 120])!;
    expect(leg).toBeTruthy();
    const p = samplePath(leg.path, leg.start + (leg.end - leg.start) * 0.25);
    expect(p.elevation).toBeLessThan(-5);
    expect(Math.hypot(p.x - 323.5, p.z - 873.5)).toBeGreaterThan(75);
    expect(Math.hypot(p.hx, p.hz)).toBeCloseTo(1, 2);
    const reverse = idx.leg(1, line, [931, -1403, 0], [121, -697, 120])!;
    expect(reverse).toBeTruthy();
    expect(reverse.path).not.toBe(leg.path);
  }
});

it("resolves directed regional shapes after a late download and keeps carriages on the bend", () => {
  const fleet = new LiveTransitLayer();
  vi.useFakeTimers();
  vi.setSystemTime(epoch);
  fleet.set(
    [[0, 0, 2, "30", "a", 1, 0, "", 1]],
    {
      a: [
        [0, 0, -10],
        [90, 90, 10],
      ],
    },
    epoch,
    { a: { destination: "Station", delay: 305 } },
  );
  expect(fleet.vehicles[0].path).toBeUndefined();
  fleet.supplement([[2, "30", "EBS", [0, 0, 90, 0, 90, 90]]]);
  vi.advanceTimersByTime(2000);
  fleet.update();
  const v = fleet.vehicles[0];
  expect(v.path?.operator).toBe("EBS");
  expect(v.destination).toBe("Station");
  expect(v.x).toBeCloseTo(90);
  expect(v.z).toBeCloseTo(-18);
  expect(localPose(v, -32).hx).toBe(1);
  expect(localPose(v, 4).hz).toBe(-1);
  fleet.delayColors = true;
  expect(fleet.markColor(v)).toEqual([255, 74, 63]);
  v.delay = null;
  expect(fleet.markColor(v)).toEqual([154, 163, 175]);
  const idx = new PathIndex([]);
  idx.supplement([[2, "30", "EBS", [0, 0, 90, 0, 90, 90]]]);
  expect(idx.leg(2, "30", [90, 90, 1], [0, 0, 15])).toBeNull();
});

it("contains Rotterdam Waterbus, RET and NS shapes and does not invent an off-track train", () => {
  const routes = new PathIndex([]);
  routes.supplement(shapes);
  expect(routes.leg(4, "20", [152, -1256, 1], [4664, -1464, 2])?.path.operator).toEqual("WATERBUS");
  expect(routes.leg(2, "76", [1729, -4043, 1], [2069, -3913, 2])?.path.operator).toEqual("RET");
  expect(routes.leg(3, "IC", [-793, 572, 1], [645, -10, 2])?.path.operator).toEqual("NS");
  vi.useFakeTimers();
  vi.setSystemTime(epoch);
  const s = epoch / 1000;
  const fleet = new LiveTransitLayer();
  const batch = parseBatch(
    "trains",
    {
      t: epoch,
      rows: [
        {
          id: "IC123",
          line: "IC 123",
          plan: [
            [0, 0, s - 50],
            [50, 0, s + 50],
          ],
        },
      ],
    },
    epoch,
  )!;
  fleet.setExtras(batch.vehicles);
  fleet.update();
  expect(fleet.count).toBe(0);
  fleet.supplement([[3, "NS", "NS", [0, 0, 50, 0]]]);
  fleet.update();
  expect(fleet.vehicles[0].x).toBeCloseTo(25);
});

it("expires external positions independently, bounds extrapolation and preserves source identity", () => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch);
  const item = { id: "42", label: "RTM", x: 0, y: 0, t: epoch, course: 90, speed: 5, altitude: 300 };
  const fleet = new LiveTransitLayer();
  const vehicles = ["aircraft", "ships"].flatMap(
    (key) => parseBatch(key as "aircraft" | "ships", { t: epoch, rows: [item] }, epoch)!.vehicles,
  );
  fleet.setExtras(vehicles);
  vi.advanceTimersByTime(20000);
  fleet.update();
  expect(fleet.vehicles[0].x).toBeCloseTo(75);
  expect(fleet.vehicles[0].key).not.toEqual(fleet.vehicles[1].key);
  vi.advanceTimersByTime(80000);
  fleet.update();
  expect(fleet.vehicles.map((v) => v.kind)).toEqual([6]);
  vi.advanceTimersByTime(210000);
  fleet.update();
  expect(fleet.count).toEqual(0);
  expect(parseBatch("aircraft", { t: epoch, rows: [] }, Date.now())).toBeNull();
  expect(
    parseBatch(
      "trains",
      {
        t: epoch,
        rows: [
          {
            id: "abc",
            line: "IC",
            plan: [
              [1, 0, 4],
              [2, 0, 2],
            ],
          },
        ],
      },
      epoch,
    )?.vehicles,
  ).toHaveLength(0);
});

it("maps only reporting NDW speeds and limits demand bias to busy, slow roads", () => {
  const graph = { edges: { speed: [80, 80, 50, 70] } } as unknown as Graph;
  const stations = [0, 1, 2, 3].map((edge) => ({ edge, flow: 100 })) as NdwStation[];
  const batch = stationUpdate(stations, [
    [0, 700, 18],
    [1, 600, 75],
    [2, 300, 0],
    [3, 0, 20],
    [31, 5, 20],
  ]);
  const conditions = roadConditions(graph, batch);
  expect(conditions.speeds.get(0)).toEqual(5);
  expect(conditions.speeds.has(2)).toBe(false);
  expect(conditions.demand).toHaveLength(1);
  expect(sampleDemand(conditions, 0.5)).toEqual(0);
  const cleared = roadConditions(graph, stationUpdate(stations, []));
  expect(cleared.speeds.size).toBe(0);
  expect(sampleDemand(cleared, 0.5)).toBe(-1);
});

it("reads versioned five-minute station bins with explicit gaps and rejects wrong hours", () => {
  const buf = new ArrayBuffer(28),
    v = new DataView(buf);
  v.setUint32(0, 0x52544146);
  v.setUint16(4, 2, true);
  v.setUint32(6, epoch / 1000, true);
  v.setUint16(10, 2, true);
  v.setUint16(12, 2, true);
  v.setUint8(14, 15);
  v.setUint8(20, 33);
  v.setUint8(21, 20);
  v.setUint8(27, 255);
  expect([...fineSpeeds(buf, 2, 1, epoch)]).toEqual([[epoch + 900000, 33]]);
  expect(fineSpeeds(buf, 2, 1, epoch - 3600000).size).toBe(0);
  expect(fineSpeeds(buf, 3, 1, epoch).size).toBe(0);
  expect(fineSpeeds(buf.slice(0, 23), 2, 1, epoch).size).toBe(0);
});
