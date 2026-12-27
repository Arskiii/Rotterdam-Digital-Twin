import type { Extra, LiveTransitLayer } from "../render/transit";
import { readSnapshotJson } from "./live";

const cadence = { trains: 60, aircraft: 15, ships: 30, check: 300, donkey: 120 };
export type Source = keyof typeof cadence;
export const sources = Object.keys(cadence) as Source[];
const ttl = { trains: 300, aircraft: 90, ships: 300, check: 1200, donkey: 1200 };
export interface Rental {
  x: number;
  y: number;
  kind: "bike" | "scooter";
  operator: string;
}
type Batch = { t: number; vehicles: Extra[]; rentals: Rental[] };
export function parseBatch(key: Source, value: unknown, now = Date.now()): Batch | null {
  const b = value as { t: number; rows: Record<string, unknown>[] };
  if (
    !b ||
    !Number.isFinite(b.t) ||
    now - b.t > ttl[key] * 1000 ||
    b.t > now + 30000 ||
    !Array.isArray(b.rows) ||
    b.rows.length > 10000
  )
    return null;
  const batch: Batch = { t: b.t, vehicles: [], rentals: [] };
  for (const row of b.rows) {
    if (!row) continue;
    const { id, x, y, line, kind, delay, plan, speed, course, t, altitude, label, operator } = row;
    if (key === "trains") {
      if (
        typeof id !== "string" ||
        typeof line !== "string" ||
        !Array.isArray(plan) ||
        plan.length < 2 ||
        plan.length > 10 ||
        !plan.every(
          (p, i) =>
            Array.isArray(p) && p.length === 3 && p.every(Number.isFinite) && (!i || plan[i - 1][2] <= p[2]),
        )
      )
        continue;
      batch.vehicles.push({
        id,
        line,
        kind: 3,
        t: b.t,
        x: plan[0][0],
        y: plan[0][1],
        plan,
        speed: 0,
        course: null,
        altitude: 0,
        delay: typeof delay === "number" && Number.isFinite(delay) ? delay : null,
      });
      continue;
    }
    if (typeof x !== "number" || typeof y !== "number" || !(Math.abs(x) < 12000 && Math.abs(y) < 11000))
      continue;
    if (key === "check" || key === "donkey") {
      if ((kind === "bike" || kind === "scooter") && typeof operator === "string")
        batch.rentals.push({ x, y, kind, operator });
    } else if (
      typeof id === "string" &&
      typeof label === "string" &&
      typeof t === "number" &&
      typeof speed === "number" &&
      typeof altitude === "number" &&
      [speed, t, altitude].every(Number.isFinite) &&
      (course === null || (typeof course === "number" && Number.isFinite(course)))
    ) {
      batch.vehicles.push({
        id,
        line: label,
        t,
        x,
        y,
        kind: key === "aircraft" ? 5 : 6,
        delay: null,
        altitude,
        course,
        speed,
      });
    }
  }
  return batch;
}

export class MobilityFeed {
  active = new Set<Source>(["trains", "aircraft", "ships"]);
  private batches = new Map<Source, Batch>();
  private due = new Map<Source, number>();
  private pending = new Set<Source>();
  private states = new Map<Source, string>();
  private next = 0;
  constructor(
    private fleet: LiveTransitLayer,
    private onRentals: (rows: Rental[]) => void,
    private signal: AbortSignal,
  ) {}
  status(key: Source) {
    if (!this.active.has(key)) return "Off";
    const b = this.batches.get(key);
    return b
      ? (key === "trains" ? "Timing estimates" : String(b.rentals.length + b.vehicles.length)) +
          " · " +
          Math.max(0, Math.round((Date.now() - b.t) / 1000)) +
          "s"
      : (this.states.get(key) ?? "Connecting");
  }
  toggle(key: Source, on: boolean) {
    if (on) {
      this.active.add(key);
      if (!this.batches.has(key)) this.due.delete(key);
    } else this.active.delete(key);
    this.next = 0;
    this.sync();
  }
  private sync() {
    const batches = [...this.batches].filter(([key]) => this.active.has(key)).map(([, b]) => b);
    this.fleet.setExtras(batches.flatMap((b) => b.vehicles));
    this.onRentals(batches.flatMap((b) => b.rentals));
  }
  tick(now: number, live: boolean) {
    if (now < this.next) return;
    this.next = now + 1000;
    for (const key of sources) {
      const current = this.batches.get(key);
      if (current && now - current.t > ttl[key] * 1000) {
        this.batches.delete(key);
        this.states.set(key, "Expired");
        this.sync();
      }
      if (!live || !this.active.has(key) || this.pending.has(key) || now < (this.due.get(key) ?? 0)) continue;
      this.due.set(key, now + cadence[key] * 1000);
      void this.load(key);
    }
  }
  private async load(key: Source) {
    this.pending.add(key);
    try {
      const endpoint =
        import.meta.env.VITE_MOBILITY_API_URL?.trim() ||
        (location.hostname.endsWith(".github.io")
          ? "https://rotterdam-digital-twin.vercel.app/api/mobility"
          : "/api/mobility");
      const url = new URL(endpoint, location.href);
      url.searchParams.set("source", key);
      const response = await fetch(url, { signal: AbortSignal.any([this.signal, AbortSignal.timeout(10500)]) });
      if (!response.ok) throw Error();
      const value = await readSnapshotJson(response);
      if (this.signal.aborted) return;
      if ((value as { status?: string })?.status === "unconfigured") {
        this.states.set(key, "Feed required");
        this.due.set(key, Date.now() + 600000);
        return;
      }
      const b = parseBatch(key, value);
      if (!b) throw Error();
      if (b.t >= (this.batches.get(key)?.t ?? 0)) {
        this.batches.set(key, b);
        this.sync();
      }
    } catch {
      this.states.set(key, "Unavailable");
    } finally {
      this.pending.delete(key);
    }
  }
}
