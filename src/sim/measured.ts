import type { Graph, NdwStation } from "../data/loader";
import type { NdwMsg } from "./protocol";

export function stationUpdate(stations: NdwStation[], rows: [number, number, number][]): NdwMsg["stations"] {
  const values: NdwMsg["stations"] = stations.map(({ edge, flow }) => ({ edge, flow }));
  for (const [i, flow, speed] of rows) {
    if (!values[i]) continue;
    if (flow >= 0) values[i].flow = flow;
    // The collector encodes a missing speed as zero.
    if (speed > 0 && speed < 200) {
      values[i].speed = speed;
      values[i].sites = stations[i].ids?.length || 1;
    }
  }
  return values;
}

/** One physical edge per station group. Speed is a target, never a commanded velocity.
 * The demand weight is a bounded visual proxy for slow, busy roads. NDW combines
 * multiple counters, so raw volumes cannot be interpreted as a number of cars. */
export function roadConditions(graph: Graph, stations: NdwMsg["stations"]) {
  const speeds = new Map<number, number>();
  const demand: { edge: number; cumulative: number }[] = [];
  let total = 0;
  for (const { edge, speed, sites, flow } of stations) {
    const limit = graph.edges.speed[edge];
    if (!limit || !speed || speed <= 0 || speed >= 200) continue;
    speeds.set(edge, Math.max(1, speed / 3.6));
    if (speed >= limit * 0.75 || flow <= 0) continue;
    const weight = Math.min(1, flow / Math.max(1, sites || 1) / 1200) * (1 - speed / limit);
    total += weight;
    demand.push({ edge, cumulative: total });
  }
  return { speeds, demand, total };
}

export function sampleDemand(roads: ReturnType<typeof roadConditions>, draw: number) {
  if (!roads.demand.length) return -1;
  let lo = 0,
    hi = roads.demand.length - 1;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (roads.demand[m].cumulative > draw * roads.total) hi = m;
    else lo = m + 1;
  }
  return roads.demand[lo].edge;
}
