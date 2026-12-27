// Retrofit an existing transit.bin without rebuilding the entire city.
// Input is an Overpass "out geom" extract of railway ways tagged tunnel.
import { readFileSync, writeFileSync } from "node:fs";
import { px, py } from "./lib/city.mjs";

const ways = JSON.parse(readFileSync(process.argv[2] || "data/raw/rail.json")).elements;
const segments = [];
for (const { tags, geometry } of ways) {
  if (!tags?.tunnel || tags.tunnel === "no" || !geometry) continue;
  const kind = { subway: 1, light_rail: 1, tram: 0 }[tags.railway];
  if (kind === undefined) continue;
  const p = geometry.map((g) => [px(g.lon), py(g.lat)]);
  for (let i = 1; i < p.length; i++) {
    const [x, y] = p[i - 1],
      dx = p[i][0] - x,
      dy = p[i][1] - y;
    if (dx || dy) segments.push({ x, y, dx, dy, kind });
  }
}
function covered(kind, x, y) {
  return segments.some((s) => {
    if (s.kind !== kind) return false;
    const u = x - s.x,
      v = y - s.y;
    const t = Math.max(0, Math.min(1, (u * s.dx + v * s.dy) / (s.dx * s.dx + s.dy * s.dy)));
    return (u - t * s.dx) ** 2 + (v - t * s.dy) ** 2 < 9;
  });
}
const file = "public/data/transit.bin";
const buf = readFileSync(file);
if (buf.toString("ascii", 0, 4) !== "RTMT") throw Error("Unknown transit format");
let off = 8,
  total = 0;
for (let r = 0; r < buf.readUInt32LE(4); r++) {
  const kind = buf[off++];
  off += 1 + buf[off];
  const n = buf.readUInt16LE(off),
    stops = buf.readUInt16LE(off + 2);
  off += 4;
  for (let i = 0; i < n - 1; i++) {
    const a = off + 8 * i;
    const x = (buf.readFloatLE(a) + buf.readFloatLE(a + 8)) / 2;
    const y = (buf.readFloatLE(a + 4) + buf.readFloatLE(a + 12)) / 2;
    if (covered(kind, x, y)) {
      buf[off + 8 * n + i] = 1;
      total++;
    }
  }
  off += 9 * n + 4 * stops;
}
if (off !== buf.length || !total) throw Error("No matches or malformed routes");
console.log(total, "tunnel segments matched");
writeFileSync(file, buf);
