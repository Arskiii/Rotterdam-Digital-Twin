import * as THREE from "three";
import { cabOffset, localPose, simulationPose, type Pose } from "../render/fleet";
import { rideSightline } from "../render/city";
import { Bore } from "../render/bore";
import type { App } from "./app";

export class Ride {
  selector = document.createElement("select");
  private camera = new THREE.PerspectiveCamera(67, 1, 0.15, 16000);
  private bore: Bore;
  private previous = "";
  private last = 0;
  private forward = new THREE.Vector3();
  private look = new THREE.Vector3();
  private eye = new THREE.Vector3();
  constructor(private app: App) {
    this.bore = new Bore(app.scene.scene);
    this.selector.id = "ride-camera";
    this.selector.setAttribute("aria-label", "Tracking camera");
    this.selector.add(new Option("Map", "map"));
    this.selector.add(new Option("Chase", "chase"));
    this.selector.add(new Option("Driver’s eye", "cab"));
    app.ui.trackRelease.before(this.selector);
  }
  pose(): Pose | undefined {
    const { app } = this,
      track = app.track;
    if (!track || app.page !== "map") return;
    if (track.kind === "liveTransit") return app.layers.fixesLayer?.vehicles.find((v) => v.key === track.key);
    if (track.kind === "transit") return simulationPose(app.layers.transit, track.id);
    const frame = app.lastFrame;
    if (!frame) return;
    const i = frame.ids.indexOf(track.id);
    if (i < 0 || i >= frame.count) return;
    const [x, y, a, k] = frame.data.subarray(4 * i, 4 * i + 4);
    return {
      x,
      z: -y,
      hx: Math.cos(a),
      hz: -Math.sin(a),
      s: 0,
      kind: 7 + Math.floor(k / 4),
      key: "agent:" + track.id,
      label: track.label,
      elevation: 0,
      destination: "",
    };
  }
  update(now: number, pose: Pose | undefined) {
    const { app, camera } = this;
    if (!app.track || app.page !== "map") this.selector.value = "map";
    const mode = this.selector.value;
    const active = !!pose && mode !== "map";
    if (active !== !!this.previous) {
      app.scene.controls.enabled = !active;
      document.body.toggleAttribute("data-riding", active);
    }
    if (!active || !pose) {
      this.previous = "";
      rideSightline();
      return;
    }
    if (camera.aspect !== app.scene.camera.aspect) {
      camera.aspect = app.scene.camera.aspect;
      camera.updateProjectionMatrix();
    }
    const cab = mode === "cab",
      key = pose.key + mode;
    const length = [0, 0, 0, 0, 0, 0, 0, 4, 1.8, 0.7, 7][pose.kind] || cabOffset(pose.kind);
    const height = [3.1, 3.2, 3, 3.7, 4.7, 1.8, 8, 2.4, 2, 1.7, 4.2][pose.kind];
    const head = localPose(pose, cab ? length : 0);
    const aim = localPose(pose, cab ? length + 16 : 13);
    const dx = aim.x - head.x,
      dz = aim.z - head.z;
    if (Math.hypot(dx, dz) > 1) this.forward.set(dx, 0, dz).normalize();
    else this.forward.set(pose.hx, 0, pose.hz).normalize();
    this.eye.set(head.x, head.elevation + height, head.z);
    const underground = pose.elevation < -0.8;
    this.look.copy(this.eye);
    if (cab) {
      this.eye.addScaledVector(this.forward, 0.4);
      this.look.addScaledVector(this.forward, 28);
      this.look.y += Math.min(0.8, Math.max(-2, aim.elevation - head.elevation)) - 0.95;
      if (pose.kind === 5 && pose.elevation > 100) this.look.y -= 9;
    } else {
      this.eye.addScaledVector(this.forward, -Math.max(23, length * 1.35 + 26));
      const side = underground ? 6 : Math.min(length * 0.46 + 4, 18);
      this.eye.x += this.forward.z * side;
      this.eye.z -= this.forward.x * side;
      this.eye.y += underground ? 26 : pose.kind === 5 ? 32 : Math.max(14, length * 0.51);
      this.look.addScaledVector(this.forward, 6);
    }
    if (pose.kind === 5) {
      app.scene.fog.near = Math.max(500, pose.elevation * 1.7);
      app.scene.fog.far = Math.max(4500, pose.elevation * 5);
    }
    const snap = key !== this.previous || camera.position.distanceTo(this.eye) > 42;
    const weight = snap ? 1 : 1 - Math.exp(-Math.max(0, now - this.last) * 0.009);
    camera.position.lerp(this.eye, cab ? 1 : weight);
    const prior = camera.quaternion.clone();
    camera.lookAt(this.look);
    camera.quaternion.slerp(prior, 1 - weight);
    rideSightline(this.look, cab ? 5 : Math.min(18, 9 + length * 0.22));
    this.bore.update(camera, cab ? pose : undefined);
    this.previous = key;
    this.last = now;
    return camera;
  }
  dispose() {
    document.body.removeAttribute("data-riding");
    this.app.scene.controls.enabled = true;
    rideSightline();
    this.bore.dispose();
    this.selector.remove();
  }
}
