import * as THREE from "three";
import type { App } from "../ui/app";

type Reading = { index: number; x: number; z: number; speed: number; limit: number; ratio: number };
const color = (ratio: number) => (ratio < 0.45 ? "#ff6257" : ratio < 0.75 ? "#ffb03b" : "#51ddbb");

/** Speed signs explicitly compare NDW means with the graph's mapped limit.
 * The nearest eight are recycled as the map moves. */
export class Traffic {
  private snapshot: App["live"] = null;
  private segments = new THREE.LineSegments(
    new THREE.BufferGeometry(),
    new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.93,
      depthTest: false,
      depthWrite: false,
    }),
  );
  private signs: THREE.Sprite[] = [];
  private group = new THREE.Group();
  private next = 0;
  readings: Reading[] = [];
  constructor(private app: App) {
    this.segments.renderOrder = 10;
    this.group.add(this.segments);
    app.scene.scene.add(this.group);
  }
  private rebuild() {
    this.readings = [];
    this.snapshot = this.app.live;
    const { graph, ndw } = this.app.data;
    const positions: number[] = [],
      colors: number[] = [];
    for (const [index, , speed] of this.snapshot?.traffic?.s ?? []) {
      const station = ndw?.stations[index];
      if (!station || speed <= 0 || speed >= 200) continue;
      const { x, y, edge } = station;
      const limit = graph.edges.speed[edge];
      if (!limit) continue;
      const ratio = speed / limit;
      this.readings.push({ index, x, z: -y, speed, limit, ratio });
      if (ratio >= 0.75) continue;
      const c = new THREE.Color(color(ratio)),
        off = graph.edges.geoOff[edge];
      for (let j = 1; j < graph.edges.geoCount[edge]; j++) {
        const i = (off + j) * 2;
        positions.push(graph.geo[i - 2], 1.2, -graph.geo[i - 1], graph.geo[i], 1.2, -graph.geo[i + 1]);
        colors.push(c.r, c.g, c.b, c.r, c.g, c.b);
      }
    }
    this.readings.sort((a, b) => a.ratio - b.ratio);
    this.segments.geometry.dispose();
    const geometry = (this.segments.geometry = new THREE.BufferGeometry());
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    this.next = 0;
  }
  private sign(i: number, r: Reading, d: number) {
    let sprite = this.signs[i];
    if (!sprite) {
      const canvas = document.createElement("canvas");
      canvas.width = 288;
      canvas.height = 120;
      const map = new THREE.CanvasTexture(canvas);
      map.colorSpace = THREE.SRGBColorSpace;
      sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map, depthWrite: false }));
      this.group.add(sprite);
      this.signs.push(sprite);
    }
    const key = r.speed + "/" + r.limit;
    if (sprite.name !== key) {
      const map = sprite.material.map!,
        ctx = (map.image as HTMLCanvasElement).getContext("2d")!;
      ctx.fillStyle = "#101b25";
      ctx.fillRect(0, 0, 288, 120);
      ctx.fillStyle = color(r.ratio);
      ctx.fillRect(0, 0, 8, 120);
      ctx.font = "bold 44px sans-serif";
      ctx.fillText(Math.round(r.speed) + " km/h", 23, 55);
      ctx.font = "24px sans-serif";
      ctx.fillStyle = "#e1e9ed";
      ctx.fillText("NDW  /  Limit " + r.limit, 23, 97);
      map.needsUpdate = true;
      sprite.name = key;
    }
    const size = Math.max(15, d * 0.095);
    sprite.scale.set(size, size / 2.4, 1);
    sprite.position.set(r.x, size * 0.31 + 3, r.z);
    sprite.visible = true;
  }
  update(now: number, enabled: boolean, ride: boolean) {
    if (this.snapshot !== this.app.live) this.rebuild();
    const view = this.app.scene;
    this.group.visible = this.app.mode === "live" && enabled && this.app.layers.ndwLayer.points.visible;
    if (!this.group.visible || now < this.next) return;
    this.next = now + 450;
    const d = ride ? 160 : view.distance;
    for (const s of this.signs) s.visible = false;
    if (d > 2400) return;
    const target = view.controls.target;
    const dist = (r: Reading) => Math.hypot(target.x - r.x, target.z - r.z);
    const chosen: Reading[] = [];
    for (const r of this.readings.filter((r) => dist(r) < d).sort((a, b) => dist(a) - dist(b))) {
      if (chosen.some((s) => Math.hypot(s.x - r.x, s.z - r.z) < d * 0.15)) continue;
      this.sign(chosen.length, r, d);
      chosen.push(r);
      if (chosen.length === 8) break;
    }
  }
  dispose() {
    for (const s of this.signs) {
      s.material.map?.dispose();
      s.material.dispose();
    }
    this.segments.geometry.dispose();
    this.segments.material.dispose();
    this.group.removeFromParent();
  }
}
