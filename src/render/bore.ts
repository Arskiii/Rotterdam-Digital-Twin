import * as THREE from "three";
import { samplePath, type Path } from "./paths";
import type { Pose } from "./fleet";

// A separate render layer keeps surface labels and the neighbouring bore
// out of the driver's view. The interior follows the same centreline as the cab.
export class Bore {
  private path?: Path;
  private first = 0;
  private material = new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    vertexShader: `
      varying vec2 coord;
      varying float range;
      void main(){
        coord=uv;
        vec4 eye=modelViewMatrix*vec4(position,1.);
        range=length(eye.xyz);
        gl_Position=projectionMatrix*eye;
      }`,
    fragmentShader: `
      varying vec2 coord;
      varying float range;
      void main(){
        float x=abs(coord.x),s=coord.y;
        float light=pow(.5+.5*cos(s*.7854),2.);
        float beam=exp(-range*.034);
        float diffuse=.45+.32*light+beam*.65;
        vec3 col=vec3(.23,.27,.30)*diffuse;
        if(x<3.0) {
          col*=.54;
          if(fract(s*1.65)<.29 && x<1.38)col*=.41;
          if(abs(x-.8)<.105)col=vec3(.56,.60,.62)*diffuse;
          if(abs(x-.8)<.04)col+=vec3(.33,.31,.25)*beam;
          if(x>2.16)col=vec3(.30,.34,.36)*diffuse;
          if(abs(x-2.2)<.06)col=vec3(.99,.74,.3)*diffuse;
        }else{
          if(fract(s*.5)<.055)col*=.56;
          if(abs(x-4.9)<.19) col=vec3(.06,.48,.62)*diffuse;
          if(abs(x-3.85)<.09||abs(x-5.67)<.08) col=vec3(.066,.09,.11);
          float lamp=(1.-smoothstep(.03,.35,abs(x-6.1)))*smoothstep(.18,.32,light);
          col+=lamp*vec3(.86,.95,1.);
          if(x>8.6)col*=.6;
        }
        col=mix(col,vec3(.025,.05,.07),smoothstep(8.,225.,range));
        gl_FragColor=vec4(col,1.);
      }`,
  });
  private mesh = new THREE.Mesh(new THREE.BufferGeometry(), this.material);
  constructor(scene: THREE.Scene) {
    this.mesh.layers.set(3);
    scene.add(this.mesh);
  }
  private build(path: Path, s: number) {
    this.first = Math.max(0, Math.floor(s / 4) * 4 - 70);
    this.path = path;
    const pos: number[] = [],
      uv: number[] = [],
      indices: number[] = [];
    const last = Math.min(path.cum[path.cum.length - 1], s + 390);
    const cross = [
      [-3, 0.38, -3],
      [-3, 2.1, -4.7],
      [-2.75, 3.8, -6.4],
      [-1.85, 5, -7.9],
      [0, 5.6, -9.8],
      [0, 5.6, 9.8],
      [1.85, 5, 7.9],
      [2.75, 3.8, 6.4],
      [3, 2.1, 4.7],
      [3, 0.38, 3],
      [-3, 0.38, -3],
    ];
    // Unwrap from the floor up each side, with a seam at the crown.
    for (let d = this.first; d <= last; d += 4) {
      const p = samplePath(path, d);
      for (const [j, [off, h, u]] of cross.entries()) {
        const i = pos.length / 3,
          prev = i - cross.length;
        pos.push(p.x + p.hz * off, p.elevation + h, p.z - p.hx * off);
        uv.push(u, d);
        if (d > this.first && j !== 0 && j !== 5) indices.push(prev - 1, prev, i, i, i - 1, prev - 1);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setIndex(indices);
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
    this.mesh.geometry.dispose();
    this.mesh.geometry = geo;
  }
  update(camera: THREE.PerspectiveCamera, pose?: Pose) {
    camera.layers.set(0);
    if (!pose?.path || camera.position.y >= -0.2) return;
    const { path, s } = pose;
    if (path !== this.path || s < this.first + 5 || s > this.first + 140) this.build(path, s);
    const p = samplePath(path, s);
    this.mesh.position.set(pose.x - p.x, 0, pose.z - p.z);
    camera.layers.set(3);
  }
  dispose() {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
