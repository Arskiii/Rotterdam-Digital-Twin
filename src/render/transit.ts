// RET public transport: trams and metros gliding along their real OSM route
// geometries, braking into stops, dwelling, and continuing. Deterministic
// kinematics on the main thread (no interaction with road traffic).

import * as THREE from "three";
import { pathOf, PathIndex, samplePath, type Call, type Leg, type Path } from "./paths";
import type { TransitRoute } from "../data/loader";
import { LIVE_STALE_MIN, type LiveVehicle } from "../data/live";

const VMAX = [11, 21]; // m/s: tram, metro
const ACC = [1.0, 0.9];
const DWELL = [13, 22]; // s at a stop
const SPACING = [1700, 3800]; // one vehicle per N meters of route
// same-kind separation: a vehicle closing on another one ahead on the same
// heading brakes like a block signal, so fleets can't bunch nose-to-tail —
// also across the parallel OSM relation variants that share physical track
const MIN_GAP = [70, 140]; // m: tram, metro

interface Veh {
  route: number;
  s: number;
  v: number;
  dwellUntil: number; // sim-relative seconds
  seg: number; // cached polyline segment
  stopIdx: number;
  // last sampled world pose (for cross-route separation)
  px: number;
  pz: number;
  dx: number; // normalized world heading
  dz: number;
}

export class TransitLayer {
  group = new THREE.Group();
  trams: THREE.InstancedMesh;
  metros: THREE.InstancedMesh;
  stopsPoints: THREE.Points | null = null;
  vehicles: Veh[] = [];
  tramVehIdx: number[] = []; // instance index → vehicles[] index (picking)
  metroVehIdx: number[] = [];
  serviceLevel = 1; // fraction of the fleet in service (night thinning)
  readonly paths: Path[] = [];
  private cum: Float32Array[] = [];
  private time = 0;
  private dummy = new THREE.Object3D();
  private color = new THREE.Color();

  constructor(public routes: TransitRoute[]) {
    const mk = (w: number, h: number, d: number, cap: number) => {
      const geo = new THREE.BoxGeometry(w, h, d);
      geo.translate(0, h / 2 + 0.5, 0);
      const mesh = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial({ fog: true }), cap);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
      mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.renderOrder = 7;
      return mesh;
    };
    this.trams = mk(27, 3.2, 2.6, 300);
    this.metros = mk(56, 3.7, 3.0, 300);
    this.group.add(this.trams, this.metros);

    // cumulative arc lengths + seed vehicles with even spacing
    routes.forEach((r, ri) => {
      const n = r.pts.length / 2;
      const cum = new Float32Array(n);
      for (let i = 1; i < n; i++) {
        cum[i] =
          cum[i - 1] +
          Math.hypot(r.pts[i * 2] - r.pts[(i - 1) * 2], r.pts[i * 2 + 1] - r.pts[(i - 1) * 2 + 1]);
      }
      this.cum.push(cum);
      this.paths.push(pathOf(r));
      const len = cum[n - 1];
      const count = Math.max(1, Math.min(9, Math.round(len / SPACING[r.kind])));
      // deterministic per-route phase so near-identical relation variants
      // (directions, short-turn services) don't seed lockstep twins
      const phase = (((ri + 1) * 2654435761) >>> 0) % 97 / 97;
      for (let k = 0; k < count; k++) {
        this.vehicles.push({
          route: ri,
          s: (len * ((k + phase) / count)) % len,
          v: VMAX[r.kind] * 0.6,
          dwellUntil: 0,
          seg: 0,
          stopIdx: 0,
          px: NaN,
          pz: NaN,
          dx: 0,
          dz: 0,
        });
      }
    });

    // stop markers
    const stopPos: number[] = [];
    routes.forEach((r, ri) => {
      const cum = this.cum[ri];
      for (const s of r.stops) {
        const p = this.sample(r, cum, s, { seg: 0 });
        stopPos.push(p.x, 1.4, p.z);
      }
    });
    if (stopPos.length) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(Float32Array.from(stopPos), 3));
      const mat = new THREE.PointsMaterial({ color: 0x9aa4a8, size: 2.6, sizeAttenuation: false, transparent: true, opacity: 0.55 });
      this.stopsPoints = new THREE.Points(geo, mat);
      this.stopsPoints.frustumCulled = false;
      this.stopsPoints.renderOrder = 5;
      this.group.add(this.stopsPoints);
    }
  }

  get vehicleCount() {
    return this.vehicles.length;
  }

  private sample(
    r: TransitRoute,
    cum: Float32Array,
    s: number,
    cache: { seg: number }
  ): { x: number; z: number; hx: number; hy: number; tunnel: boolean } {
    const n = r.pts.length / 2;
    let i = Math.max(0, Math.min(cache.seg, n - 2));
    while (i < n - 2 && cum[i + 1] < s) i++;
    while (i > 0 && cum[i] > s) i--;
    cache.seg = i;
    const segLen = cum[i + 1] - cum[i] || 1;
    const t = Math.max(0, Math.min(1, (s - cum[i]) / segLen));
    const x1 = r.pts[i * 2], y1 = r.pts[i * 2 + 1];
    const x2 = r.pts[(i + 1) * 2], y2 = r.pts[(i + 1) * 2 + 1];
    return {
      x: x1 + (x2 - x1) * t,
      z: -(y1 + (y2 - y1) * t),
      hx: x2 - x1,
      hy: y2 - y1,
      tunnel: r.tunnel[i] === 1,
    };
  }

  /** dt in sim-seconds (already multiplied by physics rate; 0 when paused). */
  update(dt: number) {
    this.time += dt;
    let ti = 0;
    let mi = 0;
    // spatial hash of last-frame poses per kind (cell 120 m) for separation
    const CELL = 120;
    const hash = new Map<string, number[]>();
    for (let vIdx = 0; vIdx < this.vehicles.length; vIdx++) {
      const veh = this.vehicles[vIdx];
      if (Number.isNaN(veh.px)) continue;
      const k = `${this.routes[veh.route].kind}:${Math.floor(veh.px / CELL)},${Math.floor(veh.pz / CELL)}`;
      let cell = hash.get(k);
      if (!cell) hash.set(k, (cell = []));
      cell.push(vIdx);
    }
    const gapAhead = (vIdx: number): number => {
      const veh = this.vehicles[vIdx];
      if (Number.isNaN(veh.px)) return Infinity;
      const kind = this.routes[veh.route].kind;
      const cx = Math.floor(veh.px / CELL), cz = Math.floor(veh.pz / CELL);
      let best = Infinity;
      for (let gx = cx - 1; gx <= cx + 1; gx++)
        for (let gz = cz - 1; gz <= cz + 1; gz++)
          for (const oIdx of hash.get(`${kind}:${gx},${gz}`) ?? []) {
            if (oIdx === vIdx) continue;
            const o = this.vehicles[oIdx];
            const ddx = o.px - veh.px, ddz = o.pz - veh.pz;
            const d = Math.hypot(ddx, ddz);
            if (d >= best || d > 2 * MIN_GAP[kind]) continue;
            // only vehicles ahead on a similar heading count (not oncoming passes)
            if (ddx * veh.dx + ddz * veh.dz <= 0) continue;
            if (o.dx * veh.dx + o.dz * veh.dz < 0.3) continue;
            best = d;
          }
      return best;
    };
    for (let vIdx = 0; vIdx < this.vehicles.length; vIdx++) {
      if (vIdx % 20 >= this.serviceLevel * 20) continue; // parked overnight
      const veh = this.vehicles[vIdx];
      const r = this.routes[veh.route];
      const cum = this.cum[veh.route];
      const len = cum[cum.length - 1];
      const vmax = VMAX[r.kind];
      const acc = ACC[r.kind];

      if (dt > 0 && this.time >= veh.dwellUntil) {
        // next stop ahead — only skip stops clearly behind us; a pending stop
        // less than a meter ahead is still a stop (the old +1 m tolerance let
        // a braking vehicle creep into the window and lose its stop entirely)
        while (veh.stopIdx < r.stops.length && r.stops[veh.stopIdx] < veh.s - 0.5) veh.stopIdx++;
        const nextStop = veh.stopIdx < r.stops.length ? r.stops[veh.stopIdx] : Infinity;
        const distToStop = nextStop - veh.s;
        const brakeV = Math.sqrt(2 * acc * Math.max(0, distToStop));
        const gap = gapAhead(vIdx);
        const sepCap = gap === Infinity ? vmax : vmax * Math.min(1, Math.max(0, (gap - 28) / MIN_GAP[r.kind]));
        const target = Math.min(vmax, brakeV, sepCap);
        veh.v += Math.max(-acc * 1.6, Math.min(acc, target - veh.v)) * dt;
        veh.v = Math.max(0, veh.v);
        const advanced = veh.s + veh.v * dt;
        if (advanced >= nextStop - 0.6) {
          // arrival capture must be frame-rate independent: crossing the stop
          // in one integration step still means the service calls there, so
          // snap to the platform instead of sailing through on a large dt
          veh.s = nextStop;
          veh.v = 0;
          veh.dwellUntil = this.time + DWELL[r.kind] * (0.8 + Math.random() * 0.5);
          veh.stopIdx++;
        } else {
          veh.s = advanced;
        }
        if (veh.s >= len - 2) {
          veh.s = 0.1;
          veh.v = 0;
          veh.seg = 0;
          veh.stopIdx = 0;
          veh.dwellUntil = this.time + 8;
        }
      }

      const p = this.sample(r, cum, veh.s, veh);
      veh.px = p.x;
      veh.pz = p.z;
      const hl = Math.hypot(p.hx, p.hy) || 1;
      veh.dx = p.hx / hl;
      veh.dz = -p.hy / hl;
      this.dummy.position.set(p.x, 0.55 + samplePath(this.paths[veh.route],veh.s).elevation, p.z);
      this.dummy.rotation.set(0, Math.atan2(p.hy, p.hx), 0);
      this.dummy.updateMatrix();
      const dim = p.tunnel ? 0.3 : 1;
      if (r.kind === 0) {
        this.trams.setMatrixAt(ti, this.dummy.matrix);
        this.color.setRGB(0.93 * dim, 0.96 * dim, 0.93 * dim);
        this.trams.setColorAt(ti, this.color);
        this.tramVehIdx[ti] = vIdx;
        ti++;
      } else {
        this.metros.setMatrixAt(mi, this.dummy.matrix);
        this.color.setRGB(0.62 * dim, 0.76 * dim, 0.98 * dim);
        this.metros.setColorAt(mi, this.color);
        this.metroVehIdx[mi] = vIdx;
        mi++;
      }
    }
    this.trams.count = ti;
    this.metros.count = mi;
    this.trams.instanceMatrix.needsUpdate = true;
    this.metros.instanceMatrix.needsUpdate = true;
    this.trams.instanceColor!.needsUpdate = true;
    this.metros.instanceColor!.needsUpdate = true;
  }

  /** Current world position of a vehicle (for camera tracking). */
  vehicleInfo(index: number): { x: number; z: number; speed: number; label: string } | null {
    const veh = this.vehicles[index];
    if (!veh) return null;
    const r = this.routes[veh.route];
    if (index % 20 >= this.serviceLevel * 20) return null;
    const p = this.sample(r, this.cum[veh.route], veh.s, { seg: veh.seg });
    return {
      x: p.x,
      z: p.z,
      speed: veh.v,
      label: `${r.kind === 0 ? "TRAM" : "METRO"} ${r.ref.toUpperCase()}`,
    };
  }
}

// ---------------- live transit (OVapi GTFS-RT) ----------------
// Reported vehicle identities with estimates along their scheduled routes.
// Independent aircraft and ship reports carry their own expiry clocks.

const FIX_COLORS: [number, number, number][] = [
  [95, 216, 141], // 0 tram
  [235, 96, 84], // 1 metro
  [235, 186, 92], // 2 bus
  [238, 238, 238], // 3 train
  [96, 190, 235], // 4 ferry
  [195, 164, 255], // aircraft
  [43, 220, 199], // AIS
];
const KIND_LABEL = ["TRAM", "METRO", "BUS", "TRAIN", "FERRY", "FLIGHT", "SHIP"];

/**
 * How far past its snapshot the projection may run, in seconds.
 *
 * Tied to the staleness threshold on purpose: past it the app stops presenting
 * live readings as current, and a projected position is exactly the reading
 * that should stop first. Beyond this the fleet reverts to the last positions
 * actually measured — which is also what an offline load of the shipped
 * fallback snapshot gets, instead of a day-old timetable run forward.
 */
const MAX_PROJECT_S = LIVE_STALE_MIN * 60;

/** Seconds the drawn position takes to glide onto a corrected projection. */
const EASE_S = 1.5;

/** One live vehicle, tracked across snapshots so it can be followed. */
export interface Extra {
  id:string; line:string; kind:3|5|6; t:number; delay:number|null;
  plan?:Call[]; x:number; y:number; speed:number; altitude:number; course:number|null;
}
export interface LiveVeh {
  elevation:number;
  path?:Path;
  s:number;
  legs:(Leg|null)[];
  correction?: {path:Path; metres:number};
  delay:number|null;
  destination:string;
  extra?:Extra;

  key: string;
  kind: number;
  line: string;
  tripId: string;
  seq: number;
  berthed: boolean;
  fixAge: number;
  /** last observed position — where a vehicle with no timetable is drawn */
  fx: number;
  fz: number;
  /** where the vehicle is projected to be right now */
  tx: number;
  tz: number;
  /** displayed position, eased toward the projection */
  x: number;
  z: number;
  /** heading along the path it is currently running */
  hx: number;
  hz: number;
  /**
   * This trip's calls as [x, y, secondsFromSnapshot] — the one it has already
   * made (negative) followed by those ahead, at their scheduled times plus any
   * delay the operator reports for it.
   */
  plan: [number, number, number][] | null;
  /** m/s along the leg it is currently projected to be running, 0 without a path */
  speed: number;
  label: string;
}

export class LiveTransitLayer {
  group = new THREE.Group();
  trams: THREE.InstancedMesh;
  metros: THREE.InstancedMesh;
  road: THREE.Points; // low-detail overview markers
  vehicles: LiveVeh[] = [];
  private core:LiveVeh[]=[];
  private extras:LiveVeh[]=[];
  delayColors=false;
  private index:PathIndex;
  /** instance index → vehicles[] index, for picking */
  tramIdx: number[] = [];
  metroIdx: number[] = [];
  private byKey = new Map<string, LiveVeh>();
  /** epoch ms the current snapshot's clock is anchored to */
  private t0 = Date.now();
  private lastFrame = performance.now();
  private cap = 1600;
  private pos: Float32Array;
  private col: Uint8Array;
  private roadCount = 0;
  private dummy = new THREE.Object3D();
  private color = new THREE.Color();

  constructor(routes:TransitRoute[]=[]) {
    this.index=new PathIndex(routes);
    const mk = (w: number, h: number, d: number, cap: number) => {
      const geo = new THREE.BoxGeometry(w, h, d);
      geo.translate(0, h / 2 + 0.5, 0);
      const mesh = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial({ fog: true }), cap);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
      mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.renderOrder = 9;
      return mesh;
    };
    this.trams = mk(27, 3.2, 2.6, 200);
    this.metros = mk(56, 3.7, 3.0, 200);

    this.pos = new Float32Array(this.cap * 3);
    this.col = new Uint8Array(this.cap * 3);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(this.pos, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(this.col, 3, true));
    geo.setDrawRange(0, 0);
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      vertexShader: /* glsl */ `
        attribute vec3 color;
        varying vec3 vC;
        void main() {
          vC = color;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = clamp(2600.0 / -mv.z, 3.0, 10.0);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */ `
        varying vec3 vC;
        void main() {
          vec2 uv = abs(gl_PointCoord - 0.5);
          float d = uv.x + uv.y;
          if (d > 0.5) discard;
          float ring = smoothstep(0.5, 0.34, d);
          gl_FragColor = vec4(vC, 0.5 + 0.45 * ring);
        }`,
    });
    this.road = new THREE.Points(geo, mat);
    this.road.frustumCulled = false;
    this.road.renderOrder = 8;
    this.group.add(this.trams, this.metros, this.road);
    // Starts empty (instance counts 0, draw range 0) rather than hidden: the
    // layer checkbox ships checked and applyLayer only fires on change, so a
    // layer that hides itself here would never come back on.
  }

  get count() {
    return this.vehicles.length;
  }

  /**
   * Take a new snapshot of real positions.
   *
   * A vehicle is identified by its trip (plus fleet number when the operator
   * publishes one), so it survives across snapshots and its heading can be
   * derived from fixes if there is no plan. For matched trips the heading
   * is the tangent of the route, not a measured bearing.
   *
   * `plans` carries each trip's calls at their scheduled times, shifted by any
   * delay the operator reports for it; `snapshotMs` is the instant those times
   * are counted from. Both are optional — a feed without them still renders,
   * it just stands still between fixes.
   */
  set(
    vehicles: LiveVehicle[],
    plans?: Record<string, [number, number, number][]>,
    snapshotMs?: number,
    details:Record<string,{destination:string;delay:number|null}>={}
  ) {
    // A snapshot dated in the future (a skewed clock on either end) would
    // project everything backwards, so it is treated as "now".
    this.t0 = snapshotMs && Number.isFinite(snapshotMs) ? Math.min(snapshotMs, Date.now()) : Date.now();
    const tNow = (Date.now() - this.t0) / 1000;
    const seen = new Set<string>();
    const next: LiveVeh[] = [];
    for (const v of vehicles) {
      const [x, y, kind, line, tripId, seq, berthed, vehId, fixAge] = v;
      const key = `${tripId || "?"}:${vehId || ""}:${kind}`;
      if (seen.has(key)) continue; // duplicate fix for one trip
      seen.add(key);
      const plan = (tripId && plans?.[tripId]) || null;
      let veh = this.byKey.get(key);
      const legs=this.match(kind,line,plan);
      const delay=details[tripId]?.delay??null, destination=details[tripId]?.destination??"";
      if (!veh) {
        veh = {
          key, kind, line, tripId, seq, berthed: !!berthed, fixAge,
          fx: x, fz: -y, tx: x, tz: -y, x, z: -y, hx: 1, hz: 0,
          plan, speed: 0, label: "", legs,delay,destination,elevation:0,s:0,
        };
        this.byKey.set(key, veh);
        // a new vehicle appears where it is projected to be, not where it was
        // last seen — otherwise it darts across the map on its first frame
        this.project(veh, tNow);
        veh.x = veh.tx;
        veh.z = veh.tz;
      } else {
        const dx = x - veh.fx;
        const dz = -y - veh.fz;
        // With no path to follow, heading is the only thing a pair of fixes
        // can still tell you: the direction the vehicle was observed to move.
        const len = Math.hypot(dx, dz);
        if (!plan && len > 6) {
          veh.hx = dx / len;
          veh.hz = dz / len;
        }
        veh.fx = x;
        veh.fz = -y;
        veh.kind = kind;
        veh.line = line;
        veh.seq = seq;
        veh.berthed = !!berthed;
        veh.fixAge = fixAge;
        veh.plan = plan;
        Object.assign(veh,{legs,delay,destination});
        // Ease timetable corrections along the track, not across the chord.
        const oldPath=veh.path, oldS=veh.s;
        this.project(veh, tNow);
        veh.correction=oldPath&&oldPath===veh.path&&Math.abs(oldS-veh.s)<300
          ? {path:oldPath,metres:oldS-veh.s} : undefined;
      }
      veh.label = `${KIND_LABEL[kind] ?? "TRANSIT"} ${String(line || "").toUpperCase()}`;
      next.push(veh);
    }
    for (const key of this.byKey.keys()) if (!seen.has(key)) this.byKey.delete(key);
    this.core = next;
    this.vehicles = next.slice();
  }

  private match(kind:number,line:string,plan:Call[]|null) {
    return plan?.slice(1).map((b,i)=>this.index.leg(kind,line,plan[i],b))??[];
  }

  get railTunnels(){return this.index.railTunnels;}

  supplement(rows:unknown){
    this.index.supplement(rows);
    for(const v of [...this.core,...this.extras]) v.legs=this.match(v.kind,v.line,v.plan);
  }

  setExtras(rows:Extra[]){
    this.extras=rows.map(e=>{
      const plan=e.plan??null;
      return {
        ...e,extra:e,key:"external:"+e.kind+":"+e.id,tripId:e.id,seq:0,berthed:false,fixAge:0,
        x:e.x,z:-e.y,fx:e.x,fz:-e.y,tx:e.x,tz:-e.y,hx:1,hz:0,elevation:e.altitude,
        label:KIND_LABEL[e.kind]+" "+e.line,s:0,legs:this.match(e.kind,e.line,plan),plan,destination:"",
      };
    });
  }

  private external(v:LiveVeh,now:number) {
    const e=v.extra!;
    const dt=(now-e.t)/1000;
    if (dt < -30 || dt > (v.kind===5?90:300))return false;
    v.fixAge=Math.max(0,dt);
    if(v.kind===3){
      const seconds=now/1000;
      const plan=v.plan!;
      if(!plan.length || seconds<plan[0][2] || seconds>plan[plan.length-1][2])return false;
      this.project(v,seconds);
      // A timing update with no matching railway is not a map position.
      if (!v.path && v.speed>0) return false;
    } else {
      const a=(e.course??0)*Math.PI/180;
      v.hx=Math.sin(a);v.hz=-Math.cos(a);
      const d=e.course===null?0:e.speed*Math.min(Math.max(0,dt),e.kind===5?15:30);
      v.tx=v.fx+v.hx*d; v.tz=v.fz+v.hz*d;
    }
    v.x=v.tx; v.z=v.tz;
    return Math.abs(v.x)<10500 && Math.abs(v.z)<10500;
  }

  // Keep the service clock, including reported delays. Advance by distance
  // along a matched, directed shape. Unmatched legs retain the legacy estimate.
  private project(v: LiveVeh, tNow: number) {
    v.path=undefined;
    v.elevation=0;
    const plan = v.plan;
    if (!plan || !plan.length || (!v.extra && tNow > MAX_PROJECT_S)) {
      v.tx = v.fx;
      v.tz = v.fz;
      v.speed = 0;
      return;
    }
    let ax = plan[0][0];
    let az = -plan[0][1];
    let at = plan[0][2];
    for (let i = 1; i < plan.length; i++) {
      const bx = plan[i][0];
      const bz = -plan[i][1];
      const bt = plan[i][2];
      if (tNow < bt) {
        const span = bt - at;
        const f = span > 0.5 ? Math.min(1, Math.max(0, (tNow - at) / span)) : 1;
        let leg=v.legs[i-1];
        // At station dwell, align with the following or arriving rail segment
        // instead of rotating to zero bearing or surfacing from a tunnel.
        if(!leg && ax===bx && az===bz) {
          const next=v.legs[i],prev=v.legs[i-2];
          if(next)leg={...next,end:next.start};
          else if(prev)leg={...prev,start:prev.end};
        }
        if(leg){
          v.path=leg.path;
          v.s=leg.start+(leg.end-leg.start)*f;
          const p=samplePath(leg.path,v.s);
          v.tx=p.x;v.tz=p.z;v.hx=p.hx;v.hz=p.hz;v.elevation=p.elevation;
          v.speed=span>.5&&tNow>at?(leg.end-leg.start)/span:0;
          return;
        }
        const dx = bx - ax;
        const dz = bz - az;
        v.tx = ax + dx * f;
        v.tz = az + dz * f;
        const len = Math.hypot(dx, dz);
        // 0 before departure, so a service waiting at its origin reads as
        // standing rather than as running its first leg at no speed
        v.speed = span > 0.5 && tNow > at ? len / span : 0;
        if (len > 1) {
          v.hx = dx / len;
          v.hz = dz / len;
        }
        return;
      }
      ax = bx;
      az = bz;
      at = bt;
    }
    v.tx = ax;
    v.tz = az;
    v.speed = 0;
  }

  /**
   * Advance the projection and ease the drawn positions onto it.
   *
   * The projection moves every frame; the ease is a short glide that absorbs
   * the correction when a fresh fix lands, so a vehicle slides onto its new
   * position instead of teleporting.
   *
   * The step is measured here rather than passed in, and deliberately not
   * clamped the way the simulation's is. Fed a clamped step, the glide runs on
   * simulated time instead of wall clock: at a low frame rate every vehicle
   * trails its own projection permanently, and a tab restored after five
   * minutes takes another minute to catch up. Past the glide length the drawn
   * position simply is the projection.
   */
  update() {
    const now = performance.now();
    const dt = (now - this.lastFrame) / 1000;
    this.lastFrame = now;
    const k = dt >= EASE_S ? 1 : dt / EASE_S;
    const tNow = (Date.now() - this.t0) / 1000;
    if (tNow > MAX_PROJECT_S && this.core.length) this.set([]);
    this.vehicles.length=this.core.length;
    const wall=Date.now();
    for(const v of this.extras)if(this.external(v,wall))this.vehicles.push(v);
    let ti = 0;
    let mi = 0;
    this.roadCount = 0;
    for (let i = 0; i < this.vehicles.length; i++) {
      const v = this.vehicles[i];
      if(!v.extra)this.project(v, tNow);
      if(v.path){
        if(v.correction?.path===v.path) {
          v.correction.metres*=1-k;
          v.s+=v.correction.metres;
          const p=samplePath(v.path,v.s);
          v.tx=p.x;v.tz=p.z;v.hx=p.hx;v.hz=p.hz;v.elevation=p.elevation;
          if(Math.abs(v.correction.metres)<.01)v.correction=undefined;
        }else v.correction=undefined;
        v.x=v.tx;v.z=v.tz;
      }else{
        v.x += (v.tx - v.x) * k;
        v.z += (v.tz - v.z) * k;
      }
      if (v.kind === 0 || v.kind === 1) {
        const mesh = v.kind === 0 ? this.trams : this.metros;
        const idx = v.kind === 0 ? ti : mi;
        if(idx>=mesh.instanceMatrix.count) continue;
        this.dummy.position.set(v.x, 0.9+v.elevation, v.z);
        this.dummy.rotation.set(0, Math.atan2(-v.hz, v.hx), 0);
        this.dummy.updateMatrix();
        mesh.setMatrixAt(idx, this.dummy.matrix);
        const c = this.markColor(v);
        // a standing vehicle dims slightly so a platform stop reads at a
        // glance — from the projection where there is one, from the reported
        // door state where there is not
        const dim = (v.plan ? v.speed < 0.5 : v.berthed) ? 0.65 : 1;
        this.color.setRGB((c[0] / 255) * dim, (c[1] / 255) * dim, (c[2] / 255) * dim);
        mesh.setColorAt(idx, this.color);
        if (v.kind === 0) this.tramIdx[ti++] = i;
        else this.metroIdx[mi++] = i;
      }
      if (this.roadCount < this.cap) {
        const p = this.roadCount++;
        this.pos[p * 3] = v.x;
        this.pos[p * 3 + 1] = 8+Math.max(0,v.elevation);
        this.pos[p * 3 + 2] = v.z;
        const c = this.markColor(v);
        // Same dimming the trams and metros get. A bus that has finished its
        // trip and is sitting at a terminus really is stationary, and a marker
        // that reads as parked is the difference between "this is standing"
        // and "this display is broken".
        const dim = (v.plan ? v.speed < 0.5 : !v.extra) ? 0.76 : 1;
        this.col[p * 3] = c[0] * dim;
        this.col[p * 3 + 1] = c[1] * dim;
        this.col[p * 3 + 2] = c[2] * dim;
      }
    }
    this.trams.count = ti;
    this.metros.count = mi;
    this.trams.instanceMatrix.needsUpdate = true;
    this.metros.instanceMatrix.needsUpdate = true;
    if (this.trams.instanceColor) this.trams.instanceColor.needsUpdate = true;
    if (this.metros.instanceColor) this.metros.instanceColor.needsUpdate = true;
    const geo = this.road.geometry;
    geo.setDrawRange(0, this.roadCount);
    (geo.getAttribute("position") as THREE.BufferAttribute).needsUpdate = true;
    (geo.getAttribute("color") as THREE.BufferAttribute).needsUpdate = true;
  }

  markColor(v:LiveVeh){
    if(!this.delayColors||v.kind>4)return FIX_COLORS[v.kind]??FIX_COLORS[2];
    return v.delay===null?[154,163,175]:v.delay>=300?[255,74,63]:v.delay>=60?[255,183,42]:[61,225,164];
  }
  static readonly PICKABLE = new Set([0,1,2,3,4,5,6]);

  vehicleInfo(index: number): { x: number; z: number; speed: number; label: string } | null {
    const v = this.vehicles[index];
    if (!v) return null;
    return { x: v.x, z: v.z, speed: v.speed, label: v.label };
  }
}

// ---------------- live stations (departure boards) ----------------
// Every RET metro and tram station with a service due. These are the objects a
// passenger actually cares about: click one and the platform tells you what is
// coming, when, and how late it is running.

export interface LiveStation {
  key: string;
  name: string;
  x: number;
  y: number;
  /** world-space z (= -y) */
  z: number;
  /** true when at least one metro calls here */
  metro: boolean;
}

export class LiveStopsLayer {
  points: THREE.Points;
  stations: LiveStation[] = [];
  private cap = 700;
  private pos: Float32Array;
  private col: Uint8Array;

  constructor() {
    this.pos = new Float32Array(this.cap * 3);
    this.col = new Uint8Array(this.cap * 3);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(this.pos, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(this.col, 3, true));
    geo.setDrawRange(0, 0);
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      vertexShader: /* glsl */ `
        attribute vec3 color;
        varying vec3 vC;
        void main() {
          vC = color;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = clamp(3400.0 / -mv.z, 4.0, 13.0);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */ `
        varying vec3 vC;
        void main() {
          // a hollow ring, so a station reads as somewhere you stand rather
          // than as another vehicle
          float d = length(gl_PointCoord - 0.5);
          if (d > 0.5) discard;
          float ring = smoothstep(0.5, 0.42, d) * smoothstep(0.22, 0.30, d);
          if (ring < 0.04) discard;
          gl_FragColor = vec4(vC, ring);
        }`,
    });
    this.points = new THREE.Points(geo, mat);
    this.points.frustumCulled = false;
    this.points.renderOrder = 10;
    // same as the vehicle layer above: empty, not hidden
  }

  set(stops: Record<string, [string, number, number]>, dep: Record<string, unknown[][]>) {
    this.stations.length = 0;
    let n = 0;
    for (const key of Object.keys(stops)) {
      if (n >= this.cap) break;
      const [name, x, y] = stops[key];
      const rows = dep[key] ?? [];
      const metro = rows.some((r) => r[1] === 1);
      this.stations.push({ key, name, x, y, z: -y, metro });
      this.pos[n * 3] = x;
      this.pos[n * 3 + 1] = 6;
      this.pos[n * 3 + 2] = -y;
      // metro interchanges read brighter than tram stops
      const c = metro ? [122, 190, 255] : [128, 150, 160];
      this.col[n * 3] = c[0];
      this.col[n * 3 + 1] = c[1];
      this.col[n * 3 + 2] = c[2];
      n++;
    }
    const geo = this.points.geometry;
    geo.setDrawRange(0, n);
    (geo.getAttribute("position") as THREE.BufferAttribute).needsUpdate = true;
    (geo.getAttribute("color") as THREE.BufferAttribute).needsUpdate = true;
  }
}
