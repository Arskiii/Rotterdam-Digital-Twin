import * as THREE from "three";
import { cityTheme } from "./city";
import type { App } from "../ui/app";
import type { Rental } from "../data/mobility";
import type { Path } from "./paths";

function lines(coords: number[], color: number, opacity = 1, overlay = false) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(coords, 3));
  return new THREE.LineSegments(
    geo,
    new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false, depthTest: !overlay }),
  );
}

function tunnels(paths: Path[]) {
  const group = new THREE.Group(),
    rails: number[] = [],
    rings: number[] = [],
    shell: number[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    for (let i = 0; i < p.height.length - 1; i++) {
      if (!p.tunnel[i]) continue;
      const j = i * 2,
        x = p.pts[j],
        z = -p.pts[j + 1],
        u = p.pts[j + 2],
        w = -p.pts[j + 3];
      const key = [x, z, u, w].map(Math.round).join();
      if (seen.has(key)) continue;
      seen.add(key);
      const len = Math.hypot(u - x, w - z) || 1,
        nx = (w - z) / len,
        nz = (x - u) / len;
      const a = p.height[i] + 0.65,
        b = p.height[i + 1] + 0.65;
      for (const sign of [-0.9, 0.9])
        rails.push(x + sign * nx, a, z + sign * nz, u + sign * nx, b, w + sign * nz);
      const vertex = (t: number, k: number) => {
        const angle = (k * Math.PI) / 6,
          off = 3.65 * Math.cos(angle);
        return [
          x + t * (u - x) + off * nx,
          a + t * (b - a) + 2.4 + 3.65 * Math.sin(angle),
          z + t * (w - z) + off * nz,
        ];
      };
      for (let k = 0; k < 12; k++) {
        const A = vertex(0, k),
          B = vertex(1, k),
          C = vertex(1, k + 1),
          D = vertex(0, k + 1);
        shell.push(...A, ...B, ...C, ...C, ...D, ...A);
        for (let l = 0; l < len; l += 30) rings.push(...vertex(l / len, k), ...vertex(l / len, k + 1));
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(shell, 3));
  const bore = new THREE.Mesh(
    geo,
    new THREE.MeshBasicMaterial({
      color: 0x307b91,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.22,
      depthWrite: false,
      depthTest: false,
    }),
  );
  const track = lines(rails, 0x71edff, 0.94, true),
    braces = lines(rings, 0xa0e6ff, 0.44, true);
  bore.renderOrder = 21;
  track.renderOrder = 23;
  braces.renderOrder = 22;
  group.add(bore, track, braces);
  return group;
}

function streetLights(app: App) {
  const roads = app.data.roads,
    posts: number[] = [],
    lamps: number[] = [];
  for (let i = 0; i < roads.count; i++) {
    if (roads.cls[i] > 4 || roads.flags[i] & 2) continue;
    const h = (roads.flags[i] & 1 ? 2.6 : 0) + 0.7;
    let next = 15;
    for (let j = 1; j < roads.ptCount[i]; j++) {
      const n = (roads.ptOffset[i] + j) * 2,
        x = roads.coords[n - 2],
        z = -roads.coords[n - 1];
      const dx = roads.coords[n] - x,
        dz = -roads.coords[n + 1] - z,
        len = Math.hypot(dx, dz);
      const side = [11, 9, 7, 6, 5][roads.cls[i]];
      for (; next < len; next += 64) {
        const ax = x + (dx * next + dz * side) / len,
          az = z + (dz * next - dx * side) / len;
        posts.push(ax, h, az, ax, h + 7, az);
        lamps.push(ax, h + 7, az);
      }
      next -= len;
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(lamps, 3));
  const points = new THREE.Points(
    geo,
    new THREE.PointsMaterial({
      color: 0xffd18a,
      size: 3.1,
      sizeAttenuation: false,
      transparent: true,
      depthWrite: false,
    }),
  );
  return { points, posts: lines(posts, 0x66767b, 0.8) };
}

export class Environment {
  private tunnel?: THREE.Group;
  private trainTunnel?: THREE.Group;
  private lights: ReturnType<typeof streetLights> | undefined;
  private rain: THREE.LineSegments;
  private sky: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial>;
  private rentals = new THREE.Points(
    new THREE.BufferGeometry(),
    new THREE.PointsMaterial({ size: 5, sizeAttenuation: false, vertexColors: true }),
  );
  private night = new THREE.Color(0x101b2c);
  private day = new THREE.Color(0xacc9d8);
  private grey = new THREE.Color(0x79909c);
  private movement = 0;
  private reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  constructor(private app: App) {
    const drops: number[] = [];
    for (let i = 0; i < 2400; i++) {
      const x = Math.random() * 240 - 120,
        y = Math.random() * 120 - 60,
        z = Math.random() * 240 - 120;
      drops.push(x, y, z, x + 0.2, y - 2, z + 0.1);
    }
    this.rain = lines(drops, 0xb6d5f7, 0.48);
    this.sky = new THREE.Mesh(
      new THREE.SphereGeometry(1, 32, 12),
      new THREE.ShaderMaterial({
        depthWrite: false,
        side: THREE.BackSide,
        uniforms: {
          tone: { value: new THREE.Color() },
          movement: { value: new THREE.Vector2() },
          coverage: { value: 0 },
        },
        vertexShader: `varying vec3 dir;
        void main(){dir=position;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
        fragmentShader: `varying vec3 dir;
        uniform vec3 tone;
        uniform vec2 movement;
        uniform float coverage;
        float noise(vec2 p){
          vec2 n=floor(p),f=fract(p);
          f=f*f*(3.-2.*f);
          vec4 v=fract(sin(dot(n,vec2(34.56,68.91))+vec4(0.,34.56,68.91,103.47))*45217.12);
          return mix(mix(v.x,v.y,f.x),mix(v.z,v.w,f.x),f.y);
        }
        void main(){
          vec3 d=normalize(dir);
          vec2 p=d.xz/max(.08,d.y)*2.+movement;
          float cloud=noise(p)*.54+noise(2.5*p)*.28+noise(p*6.)*.18;
          vec3 sky=mix(tone,tone*vec3(.35,.55,.88),max(0.,d.y));
          sky=mix(sky,tone*1.35,coverage*smoothstep(.22,.74,cloud)*smoothstep(.0,.28,d.y));
          gl_FragColor=vec4(sky,1.);
          #include <colorspace_fragment>
        }`,
      }),
    );
    this.sky.renderOrder = -5;
    this.rentals.frustumCulled = false;
    this.rentals.geometry.setDrawRange(0, 0);
    app.scene.scene.add(this.sky, this.rain, this.rentals);
  }
  dispose() {
    for (const obj of [
      this.sky,
      this.rain,
      this.rentals,
      this.tunnel,
      this.trainTunnel,
      this.lights?.posts,
      this.lights?.points,
    ]) {
      obj?.removeFromParent();
      obj?.traverse((child) => {
        if (
          child instanceof THREE.Mesh ||
          child instanceof THREE.Points ||
          child instanceof THREE.LineSegments
        ) {
          child.geometry.dispose();
          child.material.dispose();
        }
      });
    }
  }
  setRentals(rows: Rental[]) {
    const pos: number[] = [],
      col: number[] = [];
    for (const r of rows) {
      pos.push(r.x, 3, -r.y);
      col.push(...(r.kind === "bike" ? [0.12, 1, 0.48] : [0.86, 0.34, 1]));
    }
    this.rentals.geometry.dispose();
    this.rentals.geometry = new THREE.BufferGeometry();
    this.rentals.geometry.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    this.rentals.geometry.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
  }
  update(
    camera: THREE.PerspectiveCamera,
    now: number,
    daylight: number,
    cut: boolean,
    real: boolean,
    time: string,
    weather: string,
  ) {
    const { app } = this,
      view = app.scene;
    const live = app.mode === "live",
      obs = live ? app.live?.weather : undefined;
    this.rentals.visible = live && !!this.rentals.geometry.getAttribute("position");
    if (cut && !this.tunnel) {
      this.tunnel = tunnels(app.layers.transit.paths);
      view.scene.add(this.tunnel);
    }
    if (this.tunnel) this.tunnel.visible = cut;
    const trainPaths = app.layers.fixesLayer?.railTunnels;
    if (cut && !this.trainTunnel && trainPaths?.length) {
      this.trainTunnel = tunnels(trainPaths);
      view.scene.add(this.trainTunnel);
    }
    if (this.trainTunnel) this.trainTunnel.visible = cut;
    const day = time === "night" ? 0 : time === "day" ? 1 : time === "dusk" ? 0.37 : daylight;
    const rain = weather === "rain" || (weather === "live" && (obs?.rain ?? 0) > 0);
    const cloudy =
      rain ||
      weather === "clouds" ||
      (weather === "live" && /bewolkt|wolk|regen|bui/i.test((obs?.desc ?? "").replace(/onbewolkt/gi, "")));
    if (real) view.fog.color.copy(this.night).lerp(cloudy ? this.grey : this.day, day);
    else view.fog.color.setHex(0x0a0a0b);
    view.renderer.setClearColor(view.fog.color);
    cityTheme(app.meshes, view.fog, real ? day : -1, cut);
    this.sky.visible = real;
    this.sky.position.copy(camera.position);
    this.sky.scale.setScalar(camera.far * 0.88);
    const uniforms = this.sky.material.uniforms;
    uniforms.tone.value.copy(view.fog.color);
    uniforms.coverage.value = cloudy ? 0.98 : 0;
    const speed = weather === "live" ? (obs?.wind ?? 0) : 5,
      dir = ((obs?.dir ?? 240) * Math.PI) / 180;
    if (!this.reduced) this.movement = now / 1000;
    uniforms.movement.value.set(Math.sin(dir), -Math.cos(dir)).multiplyScalar(this.movement * speed * 0.002);
    this.rain.visible = rain && !this.reduced && camera.position.y > 0;
    this.rain.scale.setScalar(Math.max(1, camera.near / 15));
    this.rain.position.copy(camera.position);
    this.rain.position.y += (20 - ((this.movement * 23) % 40)) * this.rain.scale.y;
    if (real && day < 0.68 && !this.lights) {
      this.lights = streetLights(app);
      view.scene.add(this.lights.posts, this.lights.points);
    }
    if (this.lights) {
      this.lights.points.visible = real && day < 0.68 && view.distance < 4500;
      this.lights.posts.visible = this.lights.points.visible && view.distance < 1400;
    }
  }
}
