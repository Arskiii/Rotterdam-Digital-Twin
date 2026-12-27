import type { TransitRoute } from "../data/loader";

export type Call = [number, number, number];
export type Path = Pick<TransitRoute, "pts" | "tunnel" | "kind" | "ref"> & {
  cum: Float32Array;
  operator: string;
  height: Float32Array;
};
export type Leg = { path: Path; start: number; end: number };

export function pathOf(route: Pick<TransitRoute, "pts" | "tunnel" | "kind" | "ref">, operator = "RET"): Path {
  const { pts, tunnel } = route;
  const cum = new Float32Array(pts.length / 2);
  const height = new Float32Array(cum.length);
  for (let i = 1; i < cum.length; i++) {
    cum[i] = cum[i - 1] + Math.hypot(pts[2 * i] - pts[2 * i - 2], pts[2 * i + 1] - pts[2 * i - 1]);
  }
  // Schematic profile. OSM identifies tunnels, not track elevation.
  for (let i = 0; i < cum.length - 1; ) {
    if (!tunnel[i]) {
      i++;
      continue;
    }
    const start = i;
    while (i < cum.length - 1 && tunnel[i]) i++;
    for (let k = start; k <= i; k++)
      height[k] = -Math.min(14, (cum[k] - cum[start]) * 0.09, (cum[i] - cum[k]) * 0.09);
  }
  return { ...route, cum, height, operator };
}

export function samplePath(p: Path, distance: number) {
  const { pts, cum, height } = p;
  const s = Math.max(0, Math.min(distance, cum[cum.length - 1]));
  let i = 0,
    hi = cum.length - 1;
  while (hi - i > 1) {
    const m = (i + hi) >> 1;
    if (cum[m] <= s) i = m;
    else hi = m;
  }
  const span = cum[i + 1] - cum[i] || 1;
  const f = (s - cum[i]) / span,
    j = 2 * i;
  const dx = pts[j + 2] - pts[j],
    dy = pts[j + 3] - pts[j + 1];
  return {
    x: pts[j] + dx * f,
    z: -pts[j + 1] - dy * f,
    hx: dx / span,
    hz: -dy / span,
    elevation: height[i] + (height[i + 1] - height[i]) * f,
    grade: (height[i + 1] - height[i]) / span,
  };
}

function nearest(p: Path, [x, y]: Call) {
  const { pts, cum } = p;
  let error = Infinity,
    s = 0;
  for (let i = 0; i < pts.length - 2; i += 2) {
    const dx = pts[i + 2] - pts[i],
      dy = pts[i + 3] - pts[i + 1],
      a = x - pts[i],
      b = y - pts[i + 1];
    const f = Math.max(0, Math.min(1, (a * dx + b * dy) / (dx * dx + dy * dy || 1)));
    const sq = (a - f * dx) ** 2 + (b - f * dy) ** 2;
    if (sq < error) {
      error = sq;
      s = cum[i / 2] + (cum[i / 2 + 1] - cum[i / 2]) * f;
    }
  }
  return { s, error: Math.sqrt(error) };
}

export class PathIndex {
  readonly railTunnels: Path[] = [];
  private routes = new Map<string, Path[]>();
  private fallback = new Set<Path>();
  private cache = new Map<string, Leg | null>();
  constructor(routes: TransitRoute[]) {
    for (const route of routes) this.add(pathOf(route));
  }
  private add(p: Path) {
    const key = p.kind + ":" + p.ref;
    const paths = this.routes.get(key) ?? [];
    paths.push(p);
    this.routes.set(key, paths);
  }
  supplement(rows: unknown) {
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      const [kind, ref, agency, xy, underground] = row;
      if (
        ![0, 1, 2, 3, 4].includes(kind) ||
        typeof ref !== "string" ||
        typeof agency !== "string" ||
        !Array.isArray(xy) ||
        xy.length < 4 ||
        xy.length % 2 ||
        !xy.every(Number.isFinite)
      )
        continue;
      const tunnel = new Uint8Array(xy.length / 2);
      if ([0, 1, 3].includes(kind) && Array.isArray(underground))
        for (const i of underground) {
          if (Number.isInteger(i) && i >= 0 && i < tunnel.length - 1) tunnel[i] = 1;
        }
      const path = pathOf({ kind, ref, pts: new Float32Array(xy), tunnel }, agency);
      // The RET relations already have precise track geometry. Use GTFS for
      // uncovered legs, including detours and short workings.
      if (kind === 0 || kind === 1) this.fallback.add(path);
      if (kind === 3 && tunnel.includes(1)) this.railTunnels.push(path);
      this.add(path);
    }
    this.cache.clear();
  }
  // Resolve once per distinct directed stop pair, never in the render loop.
  leg(kind: number, line: string, a: Call, b: Call): Leg | null {
    const key = kind + ":" + (kind === 3 ? "NS" : line);
    const id = [key, a[0], a[1], b[0], b[1]].join("/");
    if (this.cache.has(id)) return this.cache.get(id)!;
    const limit = kind === 3 ? 240 : kind === 4 ? 140 : kind === 2 ? 65 : 100;
    const chord = Math.hypot(a[0] - b[0], a[1] - b[1]);
    let best: Leg | null = null,
      score = Infinity;
    for (const path of this.routes.get(key) ?? []) {
      const start = nearest(path, a);
      if (start.error > limit) continue;
      const end = nearest(path, b);
      const len = end.s - start.s;
      if (end.error > limit || len < Math.max(4, chord * 0.55) || len > chord * 3 + 150) continue;
      const cost =
        start.error + end.error + Math.abs(len - chord) * 0.018 + (this.fallback.has(path) ? 200 : 0);
      if (cost < score) {
        score = cost;
        best = { path, start: start.s, end: end.s };
      }
    }
    if (this.cache.size > 12000) this.cache.clear();
    this.cache.set(id, best);
    return best;
  }
}
