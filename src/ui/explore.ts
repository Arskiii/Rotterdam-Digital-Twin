import * as THREE from "three";
import { type MobilityFeed, type Rental, sources, type Source } from "../data/mobility";
import { Environment } from "../render/environment";
import { FleetModels, simulationPose, type Pose } from "../render/fleet";
import type { LiveTransitLayer } from "../render/transit";
import { Traffic } from "../render/traffic";
import type { App } from "./app";
import { BridgeReview } from "./bridge";
import { Ride } from "./ride";
import "./explore.css";

const places: [string, number, number, number, number][] = [
  ["Centraal", -785, -558, 730, 1.1],
  ["Erasmusbrug", 425, 1200, 1100, -0.8],
  ["Beurs", 75, 177, 500, 0.4],
  ["Port · Waalhaven", -3200, 4100, 2800, -1.7],
  ["Airport", -2950, -4100, 2350, 0.5],
];
const names: Record<Source, string> = {
  trains: "NS rail",
  aircraft: "Aircraft",
  ships: "Shipping · AIS",
  check: "Check",
  donkey: "Donkey Republic",
};
const markup = `
  <header><span>Explore Rotterdam</span><button id="explore-close" aria-label="Close Explore">×</button></header>
  <div class="ex-tabs">
    <button data-tab="ride" aria-pressed="true">Ride</button>
    <button data-tab="view" aria-pressed="false">Scene</button>
    <button data-tab="traffic" aria-pressed="false">Roads</button>
    <button data-tab="feeds" aria-pressed="false">Feeds</button>
  </div>
  <div class="ex-page" data-section="ride">
    <h3>Jump to</h3>
    <div class="ex-places">${places.map(([name], i) => `<button data-place="${i}">${name}</button>`).join("")}</div>
    <h3 id="service-title">Live services</h3>
    <select id="ride-service" aria-labelledby="service-title"></select>
    <div class="ex-row"><button id="ride-track">Follow</button><button id="ride-cab" class="ex-primary">Driver’s eye ↗</button></div>
    <button class="ex-wide" id="ride-metro">Metro beneath the Maas</button>
    <p id="metro-note"></p>
    <p>Pick a vehicle on the map to switch between map, chase and driver views. Esc releases it.</p>
  </div>
  <div class="ex-page" data-section="view" hidden>
    <h3>Map style</h3>
    <div class="ex-row"><button data-style="tactical" aria-pressed="true">Tactical</button><button data-style="real" aria-pressed="false">Realistic</button></div>
    <label>Light<select id="explore-time"><option value="auto">City clock</option><option value="day">Day</option><option value="dusk">Dusk</option><option value="night">Night</option></select></label>
    <label>Weather<select id="explore-weather"><option value="live">Local report</option><option value="clear">Clear</option><option value="clouds">Cloudy</option><option value="rain">Rain</option></select></label>
    <p id="sky-state"></p>
    <h3>Layers</h3>
    <label><input id="explore-cut" type="checkbox">Underground cutaway</label>
    <p>Mapped tunnel routes with illustrative depths.</p>
    <label><input id="explore-delay" type="checkbox">Colour by live delay</label>
    <p class="ex-legend"><span>Under 1 min</span><span>1–4 min</span><span>5+ min</span><span>Unknown</span></p>
  </div>
  <div class="ex-page" data-section="traffic" hidden>
    <h3>Measured road speeds</h3>
    <label><input id="traffic-on" type="checkbox" checked>Slow roads and speed signs</label>
    <p id="traffic-summary"></p>
    <button class="ex-wide" id="traffic-zoom">Find slow traffic</button>
    <p>NDW means in km/h beside mapped limits. Cars and queues are simulated.</p>
    <h3>Bridge review</h3>
    <select id="bridge-focus" aria-label="Bridge to review"></select>
    <p id="bridge-caption"></p><div id="bridge-chart"></div>
    <input type="range" min="0" max="5" id="bridge-time" aria-label="Prior 30 minutes at the nearest sensor">
    <p id="bridge-value"></p>
    <div class="ex-row"><button id="bridge-zoom">Locate</button><button id="bridge-compare" class="ex-primary">Test closure ↗</button></div>
  </div>
  <div class="ex-page" data-section="feeds" hidden>
    <h3>Additional live layers</h3>
    ${sources.map((k) => `<label><input type="checkbox" data-source="${k}">${names[k]}<small id="status-${k}"></small></label>`).join("")}
    <p>Trains use station timings. Aircraft and ships use recent position reports. Rental dots show available vehicles.</p>
    <p class="ex-rent"><span>Bike</span><span>Scooter</span></p>
    <p>OVapi · © OpenStreetMap contributors · adsb.lol (ODbL) · Check · Donkey Republic</p>
  </div>
  <button id="explore-live" class="ex-wide" hidden>Return to live data</button>`;

export class Explorer {
  private panel = document.createElement("section");
  private ride: Ride;
  private models = new FleetModels();
  private world: Environment;
  private roads: Traffic;
  private bridge: BridgeReview;
  private real = false;
  private next = 0;
  private serviceKey = "";
  private collator = new Intl.Collator("en", { numeric: true });
  private tab = "ride";
  private service: HTMLSelectElement;
  private time: HTMLSelectElement;
  private weather: HTMLSelectElement;
  private cut: HTMLInputElement;
  private signs: HTMLInputElement;
  private delays: HTMLInputElement;
  private get<T extends HTMLElement = HTMLButtonElement>(id: string) {
    return this.panel.querySelector<T>("#" + id)!;
  }
  constructor(
    private app: App,
    private fleet: LiveTransitLayer,
    private feed: MobilityFeed,
    private button: HTMLButtonElement,
    signal: AbortSignal,
  ) {
    this.ride = new Ride(app);
    this.ride.selector.onchange = () => {
      if (this.ride.selector.value !== "map") this.style(true);
    };
    this.world = new Environment(app);
    this.roads = new Traffic(app);
    app.scene.scene.add(this.models.group);
    const { panel } = this;
    button.setAttribute("aria-controls", "explore-panel");
    button.setAttribute("aria-expanded", "false");
    panel.id = "explore-panel";
    panel.setAttribute("aria-label", "Explore Rotterdam");
    panel.hidden = true;
    panel.innerHTML = markup;
    app.ui.hud.append(panel);
    this.service = this.get<HTMLSelectElement>("ride-service");
    this.time = this.get<HTMLSelectElement>("explore-time");
    this.weather = this.get<HTMLSelectElement>("explore-weather");
    this.cut = this.get<HTMLInputElement>("explore-cut");
    this.delays = this.get<HTMLInputElement>("explore-delay");
    this.signs = this.get<HTMLInputElement>("traffic-on");
    this.bridge = new BridgeReview(panel, app, this.roads, (x, z) => this.go(x, z, 890));
    button.onclick = () => this.show(panel.hidden);
    this.get("explore-close").onclick = () => {
      this.show(false);
      button.focus();
    };
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape" && !panel.hidden) {
          event.stopPropagation();
          this.show(false);
          button.focus();
        }
      },
      { capture: true, signal },
    );
    for (const b of panel.querySelectorAll<HTMLButtonElement>("[data-tab]")) {
      b.onclick = () => {
        this.tab = b.dataset.tab!;
        for (const t of panel.querySelectorAll("[data-tab]")) t.setAttribute("aria-pressed", String(b === t));
        for (const section of panel.querySelectorAll<HTMLElement>("[data-section]"))
          section.hidden = section.dataset.section !== this.tab;
        this.refresh();
      };
    }
    for (const b of panel.querySelectorAll<HTMLButtonElement>("[data-place]")) {
      b.onclick = () => {
        const [, x, z, d, a] = places[Number(b.dataset.place)];
        this.go(x, z, d, a);
      };
    }
    for (const b of panel.querySelectorAll<HTMLButtonElement>("[data-style]")) {
      b.onclick = () => this.style(b.dataset.style === "real");
    }
    this.time.onchange = this.weather.onchange = () => {
      this.style(true);
      this.refresh();
    };
    this.delays.onchange = () => {
      if (this.delays.checked) this.app.setBox("fixes", true);
    };
    this.signs.onchange = () => {
      if (this.signs.checked) this.app.setBox("sensors", true);
    };
    this.get("ride-track").onclick = () => this.follow(this.service.value, "map");
    this.get("ride-cab").onclick = () => this.follow(this.service.value, "cab");
    this.get("ride-metro").onclick = () => {
      let v = this.metro();
      if (!v && app.simAvailable) {
        app.setMode("sim");
        v = this.metro();
      }
      if (v) {
        this.cut.checked = true;
        this.follow(v.key, "chase");
      } else {
        this.cut.checked = true;
        this.go(390, 1080, 1100, -0.75);
      }
    };
    this.get("traffic-zoom").onclick = () => {
      const r = this.roads.readings[0];
      if (r) {
        app.setBox("sensors", true);
        this.signs.checked = true;
        this.go(r.x, r.z, 750);
      }
    };
    for (const input of panel.querySelectorAll<HTMLInputElement>("[data-source]")) {
      const source = input.dataset.source as Source;
      input.checked = this.feed.active.has(source);
      input.onchange = () => {
        if (input.checked && this.app.mode === "live" && source !== "check" && source !== "donkey")
          this.app.setBox("fixes", true);
        this.feed.toggle(source, input.checked);
        this.refresh();
      };
    }
    this.get("explore-live").onclick = () => {
      app.setMode("live");
      this.refresh();
    };
    signal.addEventListener(
      "abort",
      () => {
        this.ride.dispose();
        this.roads.dispose();
        this.models.dispose();
        this.world.dispose();
        panel.remove();
      },
      { once: true },
    );
  }
  setRentals(rows: Rental[]) {
    this.world.setRentals(rows);
  }
  private go(x: number, z: number, dist: number, bearing?: number) {
    this.app.releaseTrack("NEW VIEW");
    this.ride.selector.value = "map";
    this.app.scene.flyTo(new THREE.Vector3(x, 0, z), dist, 950, bearing);
    this.show(false);
  }
  private style(real: boolean) {
    this.real = real;
    for (const b of this.panel.querySelectorAll<HTMLButtonElement>("[data-style]"))
      b.setAttribute("aria-pressed", String(real === (b.dataset.style === "real")));
  }
  private follow(key: string, mode: string) {
    if (this.app.mode === "sim") this.app.followSim(Number(key.split(":")[1]));
    else this.app.followLive(key);
    if (!this.app.track) return;
    this.ride.selector.value = mode;
    if (mode !== "map") this.style(true);
    this.show(false);
  }
  private services(): Pose[] {
    if (this.app.mode === "live") return this.fleet.vehicles;
    if (this.app.mode !== "sim") return [];
    const sim = this.app.layers.transit;
    return sim.vehicles.map((_, i) => simulationPose(sim, i)).filter((v): v is Pose => !!v);
  }
  private metro() {
    const dist = (v: Pose) => Math.hypot(v.x - 380, v.z - 1080) + (v.elevation < -0.8 ? 0 : 1000);
    return this.services()
      .filter((v) => v.kind === 1 && v.path && /^[DE]$/i.test(v.path.ref))
      .sort((a, b) => dist(a) - dist(b))[0];
  }
  show(open: boolean) {
    this.panel.hidden = !open;
    this.button.setAttribute("aria-expanded", String(open));
    if (open) this.refresh();
  }
  private refresh() {
    const live = this.app.mode === "live";
    this.get("explore-live").hidden = live;
    this.delays.disabled = this.signs.disabled = !live;
    for (const k of sources) this.get("status-" + k).textContent = live ? this.feed.status(k) : "Live only";
    this.get("traffic-zoom").disabled = !live || !(this.roads.readings[0]?.ratio < 0.75);
    this.get("traffic-summary").textContent = live
      ? this.roads.readings.filter((r) => r.ratio < 0.75).length +
        " of " +
        this.roads.readings.length +
        " stations below 75% of limit."
      : "Switch to Live for measurements.";
    for (const id of ["bridge-caption", "bridge-chart", "bridge-time", "bridge-value"]) {
      this.get(id).hidden = !live;
    }
    if (this.tab === "traffic" && live) this.bridge.refresh();
    this.get("bridge-focus").disabled =
      this.get("bridge-zoom").disabled =
      this.get("bridge-compare").disabled =
        !live;
    const obs = live && this.app.live?.weather;
    this.get("sky-state").textContent =
      this.weather.value !== "live"
        ? "Visual override only"
        : obs
          ? (obs.desc || "Local observation") + " · " + (obs.rain ?? "—") + " mm/h"
          : "No current weather observation";
    if (this.tab !== "ride") return;
    const vehicles = this.services()
      .slice()
      .sort((a, b) => this.collator.compare(a.label, b.label));
    this.get("service-title").textContent =
      (live ? "Live" : this.app.mode === "sim" ? "Simulated" : "Archived") + " services · " + vehicles.length;
    const identifier = (v: Pose) =>
      v.key.startsWith("sim:")
        ? v.key.slice(4)
        : v.key.startsWith("external:")
          ? v.key.split(":").at(-1)
          : v.key.split(":")[0];
    const key = this.app.mode + vehicles.map((v) => v.key + v.label + v.destination).join("|");
    if (key !== this.serviceKey) {
      this.serviceKey = key;
      const previous = this.service.value;
      this.service.replaceChildren(
        ...vehicles.map(
          (v) =>
            new Option(v.label + (v.destination ? " · " + v.destination : "") + "  /  " + identifier(v), v.key),
        ),
      );
      if (vehicles.some((v) => v.key === previous)) this.service.value = previous;
      if (!vehicles.length) this.service.add(new Option("No active services", ""));
    }
    this.get("ride-cab").disabled = this.get("ride-track").disabled = this.service.disabled = !vehicles.length;
    const v = this.metro();
    this.get("ride-metro").textContent = v
      ? "Ride metro " + v.path?.ref + " · Maas crossing ↗"
      : this.app.simAvailable
        ? "Simulate a metro ride ↗"
        : "See the Maas tunnel ↗";
    this.get("metro-note").textContent = v
      ? "Follow the nearest " + (live ? "reported" : "simulated") + " D or E service."
      : "No matching service in this view.";
  }
  update(now: number, daylight: number) {
    const { app } = this,
      view = app.scene,
      live = app.mode === "live";
    const map = app.page === "map";
    if (!map && !this.panel.hidden) this.show(false);
    const pose = this.ride.pose();
    const camera = this.ride.update(now, pose);
    const cut = this.cut.checked || !!(pose && pose.elevation < -0.8);
    this.fleet.delayColors = live && this.delays.checked;
    this.fleet.road.visible = !camera && view.distance > 640;
    this.roads.update(now, this.signs.checked, !!camera);
    this.models.update(
      this.fleet,
      app.layers.transit,
      camera?.position ?? view.controls.target,
      camera ? 400 : view.distance,
      cut,
      !!camera,
      this.ride.selector.value === "cab" ? pose?.key : undefined,
    );
    this.world.update(
      camera ?? view.camera,
      now,
      daylight,
      cut,
      this.real,
      this.time.value,
      this.weather.value,
    );
    if (!this.panel.hidden && now >= this.next) {
      this.next = now + 2000;
      this.refresh();
    }
    return camera;
  }
}
