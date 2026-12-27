import * as THREE from "three";
import { samplePath, type Path } from "./paths";
import type { LiveTransitLayer, TransitLayer } from "./transit";

export interface Pose {
  x: number;
  z: number;
  hx: number;
  hz: number;
  elevation: number;
  kind: number;
  s: number;
  path?: Path;
  key: string;
  label: string;
  destination: string;
}
export function localPose(v: Pose, offset = 0) {
  if (v.path) {
    const d = v.s + offset;
    const p = samplePath(v.path, d);
    // Keep trailing cars separated when the mapped segment starts at the stop.
    const extra = d - Math.max(0, Math.min(v.path.cum[v.path.cum.length - 1], d));
    p.x += extra * p.hx;
    p.z += extra * p.hz;
    return p;
  }
  return {
    x: v.x + offset * v.hx,
    z: v.z + offset * v.hz,
    hx: v.hx,
    hz: v.hz,
    elevation: v.elevation,
    grade: 0,
  };
}

export const vehicleSize = [
  [5, 6.1, 2.4],
  [3, 18.3, 2.7],
  [1, 12, 2.5],
  [4, 23.5, 2.95],
  [1, 23, 7],
  [1, 28, 3.8],
  [1, 72, 10],
];
export function cabOffset(kind: number) {
  const size = vehicleSize[kind];
  return size ? size[0] * size[1] * 0.5 : 2.8;
}

// One baked, vertex-coloured geometry per body style. Local +X is the nose.
// Carriages get their own track tangent, including the couplings on bends.
function geometry(kind: number, accent: number, lead: boolean, tail: boolean) {
  const [, length, w] = vehicleSize[kind];
  const l = length - 0.22;
  const pos: number[] = [],
    colors: number[] = [];
  const dark = 0x172531,
    white = 0xe6eced,
    glass = 0x244254,
    steel = 0x7d8f98;
  function bake(g: THREE.BufferGeometry, paint: number) {
    const p = g.getAttribute("position"),
      n = g.getAttribute("normal");
    const color = new THREE.Color(paint);
    for (let i = 0; i < (g.index?.count ?? p.count); i++) {
      const j = g.index?.getX(i) ?? i;
      pos.push(p.getX(j), p.getY(j), p.getZ(j));
      const f = 0.76 + 0.24 * n.getY(j) + 0.1 * n.getX(j) - 0.08 * n.getZ(j);
      colors.push(color.r * f, color.g * f, color.b * f);
    }
    g.dispose();
  }
  function part(
    x: number,
    y: number,
    z: number,
    dx: number,
    dy: number,
    dz: number,
    paint: number,
    tilt = 0,
    round = false,
  ) {
    const g = round
      ? new THREE.CylinderGeometry(0.5, 0.5, 1, 10).rotateX(Math.PI / 2)
      : new THREE.BoxGeometry();
    bake(g.scale(dx, dy, dz).rotateZ(tilt).translate(x, y, z), paint);
  }
  const lamp = 0xffefb7;
  if (kind === 5) {
    // Revolve a tapered fuselage around X and extrude swept aerofoils.
    const profile = [
      [-14, 0.03],
      [-11, 0.54],
      [-8, 1.22],
      [-6, 1.48],
      [9, 1.48],
      [11, 1.27],
      [13, 0.77],
      [14, 0.1],
    ];
    bake(
      new THREE.LatheGeometry(
        profile.map(([x, r]) => new THREE.Vector2(r, x)),
        18,
      ).rotateZ(-Math.PI / 2),
      white,
    );
    const foil = (pts: number[][], thickness: number) => {
      const shape = new THREE.Shape(pts.map(([x, y]) => new THREE.Vector2(x, y)));
      return new THREE.ExtrudeGeometry(shape, { depth: thickness, bevelEnabled: false }).translate(
        0,
        0,
        -thickness / 2,
      );
    };
    bake(
      foil(
        [
          [-13, 0],
          [-13, 5.4],
          [-11.7, 5.4],
          [-7, 0.4],
        ],
        0.36,
      ),
      accent,
    );
    for (const side of [-1, 1]) {
      bake(
        foil(
          [
            [4, 1],
            [-3.4, 14],
            [-4.5, 14],
            [-2, 1],
          ],
          0.33,
        ).rotateX(side * 1.52),
        white,
      );
      bake(
        foil(
          [
            [-9, 0],
            [-12.6, 5.4],
            [-13.6, 5.4],
            [-12, 0],
          ],
          0.22,
        )
          .rotateX(side * 1.57)
          .translate(0, 0.5, 0),
        white,
      );
      for (let j = 0; j < 21; j++) part(8 - j * 0.7, 0.38, side * 1.433, 0.34, 0.36, 0.065, glass, 0, true);
      part(11, 0.63, side * 0.95, 1.55, 0.55, 0.42, glass, -0.15);
      bake(
        new THREE.CylinderGeometry(0.89, 0.7, 3.8, 14).rotateZ(-Math.PI / 2).translate(1.7, -0.85, side * 5),
        accent,
      );
      bake(
        new THREE.CylinderGeometry(0.73, 0.73, 0.11, 14).rotateZ(-Math.PI / 2).translate(3.62, -0.85, side * 5),
        dark,
      );
      part(-4, 0.88, side * 13.9, 1, 0.6, 0.14, side === 1 ? 0xff3939 : 0x50ffa3);
    }
  } else if (kind === 4 || kind === 6) {
    const cargo = kind === 6;
    if (cargo) part(0, 1.1, 0, l, 2.9, w, 0x32475a);
    else for (const side of [-1, 1]) part(0, 0.35, side * w * 0.36, l, 1.2, 1.2, accent);
    part(0, cargo ? 2.55 : 1, 0, l, 0.42, w, white);
    if (cargo) {
      for (let i = 0; i < 5; i++)
        for (let j = -1; j < 2; j++)
          part(-16 + i * 10, 4.3, j * 2.9, 9.85, 3, 2.7, [0x347284, 0xbb5844, 0xa99a64][(i + j + 3) % 3]);
      part(-l * 0.4, 5, 0, 9, 5, w * 0.8, white);
      part(-l * 0.4, 8, 0, 6, 1.5, w * 0.85, glass);
    } else {
      part(-0.6, 2.3, 0, l * 0.81, 2.3, w * 0.87, white);
      part(-0.6, 2.6, 0, l * 0.82, 1.32, w * 0.89, glass);
      part(-0.6, 3.56, 0, l * 0.86, 0.35, w * 0.94, accent);
      part(l * 0.17, 4.3, 0, 5, 1.35, 3.5, glass);
      part(l * 0.17, 5.08, 0, 5.5, 0.28, 4, white);
      for (let j = -4; j <= 4; j++) part(j * 1.85, 2.56, 0, 0.1, 1.5, w * 0.91, white);
    }
    part(0, cargo ? 7 : 4.7, 0, 0.21, 4, 0.21, steel);
    part(0, cargo ? 9 : 6.7, 0, 0.28, 0.35, 0.28, lamp);
  } else {
    const bus = kind === 2,
      ns = kind === 3,
      tram = kind === 0;
    const h = tram ? 3.05 : bus ? 3.14 : 3.52;
    const body = ns ? (accent === 0x1485bb ? white : 0xf9cb36) : bus ? white : 0xbac7d3;
    part(0, 0.58, 0, l - 0.7, 0.58, w * 0.85, dark);
    part(0, h * 0.53, 0, l - 0.25, h * 0.72, w, body);
    part(0, h * 0.64, 0, l - 0.17, 1.12, w + 0.035, ns ? 0x215699 : glass);
    part(0, h * 0.39, 0, l - 0.21, 0.22, w + 0.055, accent);
    part(0, h - 0.19, 0, l - 0.3, 0.35, w, body);
    part(0, h + 0.04, 0, l * 0.6, 0.22, w * 0.66, steel);
    const count = Math.floor(l / 1.5);
    for (let j = 1; j < count; j++) {
      const x = l * (j / count - 0.5);
      if (j % 4 === 2 && !ns) {
        part(x, h * 0.51, 0, 1.1, h * 0.67, w + 0.08, accent);
        part(x, h * 0.63, 0, 0.85, 1.05, w + 0.1, glass);
        part(x, h * 0.52, 0, 0.06, h * 0.66, w + 0.12, dark);
      } else part(x, h * 0.64, 0, 0.13, 1.18, w + 0.06, body);
    }
    for (const sign of [-1, 1]) {
      const cab = sign > 0 ? lead : tail;
      const x = sign * (l / 2 - 0.16);
      if (cab) {
        part(x, 1.05, 0, 0.37, 1.2, w * 0.94, body);
        part(x, h * 0.64, 0, 0.44, 1.3, w * 0.92, dark, sign * 0.15);
        part(x + sign * 0.2, h * 0.81, 0, 0.18, 0.18, w * 0.56, 0xffb427);
        for (const side of [-1, 1])
          part(x + sign * 0.2, 1.04, side * w * 0.34, 0.13, 0.22, 0.38, sign === 1 ? lamp : 0xff3120);
      } else part(x, h * 0.5, 0, 0.52, h * 0.72, w * 0.89, dark);
      for (const side of [-1, 1]) {
        part(sign * l * 0.32, 0.47, side * w * 0.48, 0.86, 0.86, 0.17, dark, 0, true);
        part(sign * l * 0.32, 0.47, side * w * 0.52, 0.42, 0.42, 0.09, steel, 0, true);
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  return geo;
}

const paints = [0x087ca3, 0x24609d, 0x2189ae, 0x1558aa, 0x1485bb, 0x278dd1, 0x396990];
const opPaint: Record<string, number> = {
  EBS: 0xe75d27,
  QBUZZ: 0xe49221,
  TRANSDEV: 0x5fae7a,
  CXX: 0x63ad66,
  HTM: 0xe54330,
};
function paint(v: Pose) {
  if (v.kind === 2) return opPaint[v.path?.operator ?? ""] ?? paints[2];
  if (v.kind === 3 && v.label.includes("SPR")) return 0x1485bb;
  return paints[v.kind];
}

export function simulationPose(fleet: TransitLayer, i: number): Pose | undefined {
  const v = fleet.vehicles[i];
  if (!v || !Number.isFinite(v.px) || i % 20 >= fleet.serviceLevel * 20) return;
  const path = fleet.paths[v.route];
  return {
    ...samplePath(path, v.s),
    kind: path.kind,
    s: v.s,
    path,
    key: "sim:" + i,
    label: (path.kind ? "METRO " : "TRAM ") + path.ref,
    destination: "",
  };
}

export class FleetModels {
  group = new THREE.Group();
  private meshes = new Map<string, THREE.InstancedMesh>();
  private dummy = new THREE.Object3D();
  private signs: THREE.Sprite[] = [];
  private displays: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>[] = [];
  private screen = new THREE.PlaneGeometry(1, 1);
  private signIndex = 0;
  private white = new THREE.Color(0xffffff);
  private tone = new THREE.Color();
  private normal = new THREE.MeshBasicMaterial({ vertexColors: true });
  private underground = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true });
  private depthFrame = -1;
  private sign(v: Pose, riding: boolean) {
    const text = v.label + (v.destination ? "  ·  " + v.destination : "");
    if (this.signIndex >= 16 || v.kind === 5) return;
    let sprite = this.signs[this.signIndex++];
    if (!sprite) {
      const canvas = document.createElement("canvas");
      canvas.width = 512;
      canvas.height = 64;
      const map = new THREE.CanvasTexture(canvas);
      map.colorSpace = THREE.SRGBColorSpace;
      sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map, depthWrite: false }));
      this.group.add(sprite);
      this.signs.push(sprite);
      const material = new THREE.MeshBasicMaterial({ map });
      for (let j = 0; j < 2; j++) {
        const display = new THREE.Mesh(this.screen, material);
        this.displays.push(display);
        this.group.add(display);
      }
    }
    if (sprite.name !== text) {
      const texture = sprite.material.map!,
        ctx = (texture.image as HTMLCanvasElement).getContext("2d")!;
      ctx.fillStyle = "#101b25";
      ctx.fillRect(0, 0, 512, 64);
      ctx.fillStyle = "#ffc454";
      ctx.font = "bold 33px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(text, 256, 44, 488);
      texture.needsUpdate = true;
      sprite.name = text;
    }
    sprite.visible = !riding;
    sprite.position.set(v.x, v.elevation + 10, v.z);
    sprite.scale.set(30, 3.75, 1);
    if (v.kind > 3) return;
    const [count, length, width] = vehicleSize[v.kind];
    for (const dir of [-1, 1]) {
      const display = this.displays[2 * (this.signIndex - 1) + (dir > 0 ? 1 : 0)];
      const p = localPose(v, (dir * (count - 1) * length) / 2);
      const offset = (dir * length) / 2;
      display.position.set(
        p.x + offset * p.hx,
        p.elevation + 0.72 + (v.kind === 0 ? 2.54 : v.kind === 2 ? 2.62 : 2.96) + p.grade * offset,
        p.z + offset * p.hz,
      );
      display.rotation.y = Math.atan2(dir * p.hx, dir * p.hz);
      display.scale.set(width * 0.8, 0.34, 1);
      display.visible = true;
    }
  }
  private draw(v: Pose, cutaway: boolean, labels: boolean, riding: boolean, live?: LiveTransitLayer) {
    const [count, length] = vehicleSize[v.kind];
    const color = paint(v);
    if (labels && v.elevation >= 0) this.sign(v, riding);
    for (let i = 0; i < count; i++) {
      const p = localPose(v, ((count - 1) / 2 - i) * length);
      const below = p.elevation < -0.8;
      if (below && !cutaway) continue;
      const id = [v.kind, color, i === 0, i === count - 1, below].join("/");
      let mesh = this.meshes.get(id);
      if (!mesh) {
        mesh = new THREE.InstancedMesh(
          geometry(v.kind, color, i === 0, i === count - 1),
          below ? this.underground : this.normal,
          512,
        );
        mesh.count = 0;
        mesh.frustumCulled = false;
        mesh.renderOrder = below ? 26 : 7;
        // Clear surface depth once, after the cutaway shell and before all
        // underground carriages, so the cars still occlude their own interiors.
        if (below)
          mesh.onBeforeRender = (renderer) => {
            if (this.depthFrame !== renderer.info.render.frame) {
              renderer.clearDepth();
              this.depthFrame = renderer.info.render.frame;
            }
          };
        this.group.add(mesh);
        this.meshes.set(id, mesh);
      }
      if (mesh.count >= mesh.instanceMatrix.count) continue;
      this.dummy.position.set(p.x, p.elevation + (v.kind === 4 || v.kind === 6 ? -0.15 : 0.72), p.z);
      this.dummy.rotation.set(0, Math.atan2(-p.hz, p.hx), Math.atan(p.grade), "YXZ");
      this.dummy.updateMatrix();
      mesh.setMatrixAt(mesh.count, this.dummy.matrix);
      const rgb =
        live?.delayColors && "delay" in v ? live.markColor(v as (typeof live.vehicles)[number]) : null;
      mesh.setColorAt(
        mesh.count++,
        rgb
          ? this.tone.setRGB(0.1 + (0.9 * rgb[0]) / 255, 0.1 + (0.9 * rgb[1]) / 255, 0.1 + (0.9 * rgb[2]) / 255)
          : this.white,
      );
    }
  }
  update(
    fleet: LiveTransitLayer,
    sim: TransitLayer,
    center: THREE.Vector3,
    range: number,
    cutaway: boolean,
    riding: boolean,
    hide?: string,
  ) {
    const close = range < 2200;
    const detail = close || cutaway;
    fleet.trams.visible = fleet.metros.visible = sim.trams.visible = sim.metros.visible = !detail;
    this.group.visible = detail;
    if (!detail) return;
    this.signIndex = 0;
    for (const sign of this.signs) sign.visible = false;
    for (const display of this.displays) display.visible = false;
    for (const mesh of this.meshes.values()) mesh.count = 0;
    const visit = (v: Pose, live?: LiveTransitLayer) => {
      if (v.key === hide || !vehicleSize[v.kind]) return;
      const d = Math.hypot(v.x - center.x, v.z - center.z);
      if (close && d > range * 1.65 + 600) return;
      if (!close && v.kind !== 1 && v.kind !== 0) return;
      this.draw(v, cutaway, range < 490 && d < 380, riding, live);
    };
    if (fleet.group.visible) for (const v of fleet.vehicles) visit(v, fleet);
    if (sim.group.visible)
      for (let i = 0; i < sim.vehicles.length; i++) {
        const v = simulationPose(sim, i);
        if (v) visit(v);
      }
    for (const mesh of this.meshes.values()) {
      mesh.visible = mesh.count > 0;
      if (!mesh.visible) continue;
      for (const attr of [mesh.instanceMatrix, mesh.instanceColor!]) {
        attr.clearUpdateRanges();
        attr.addUpdateRange(0, mesh.count * attr.itemSize);
        attr.needsUpdate = true;
      }
    }
  }
  dispose() {
    this.group.removeFromParent();
    for (const m of this.meshes.values()) {
      m.dispose();
      m.geometry.dispose();
    }
    for (const s of this.signs) {
      s.material.map?.dispose();
      s.material.dispose();
    }
    this.screen.dispose();
    for (let i = 0; i < this.displays.length; i += 2) this.displays[i].material.dispose();
    this.normal.dispose();
    this.underground.dispose();
  }
}
