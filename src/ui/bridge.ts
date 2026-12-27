import type { App } from "./app";
import type { Traffic } from "../render/traffic";

const fallback = { name: "Erasmusbrug", x: 425, y: -1200 };
const clock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Amsterdam",
  hour: "2-digit",
  minute: "2-digit",
});

export class BridgeReview {
  private select: HTMLSelectElement;
  private chart: HTMLElement;
  private slider: HTMLInputElement;
  private result: HTMLElement;
  private key = "";
  private request = 0;
  private rows: { t: number; speed: number | null }[] = [];
  constructor(
    panel: HTMLElement,
    private app: App,
    private traffic: Traffic,
    go: (x: number, z: number) => void,
  ) {
    this.select = panel.querySelector("#bridge-focus")!;
    this.chart = panel.querySelector("#bridge-chart")!;
    this.slider = panel.querySelector("#bridge-time")!;
    this.result = panel.querySelector("#bridge-value")!;
    this.slider.oninput = () => this.paint();
    this.select.onchange = () => this.refresh();
    panel.querySelector<HTMLButtonElement>("#bridge-zoom")!.onclick = () => {
      const b = this.selected() ?? fallback;
      go(b.x, -b.y);
    };
    panel.querySelector<HTMLButtonElement>("#bridge-compare")!.onclick = () => {
      const root = document.getElementById("page-intelligence");
      if (root) root.dataset.exploreBridge = this.selected()?.name ?? "";
      this.app.setPage("intelligence");
      requestAnimationFrame(() => root?.querySelector("#scenario")?.scrollIntoView({ block: "start" }));
    };
  }
  private selected() {
    return this.app.live?.bridges?.find((b) => b.name === this.select.value);
  }
  refresh() {
    const bridges = this.app.live?.bridges ?? [];
    const key = [
      ...bridges.map((b) => b.name),
      this.select.value,
      this.app.live?.traffic?.t,
      Math.floor(Date.now() / 300000),
    ].join("|");
    if (key === this.key) return;
    const prior = this.selected();
    const isNew = !this.key;
    this.select.replaceChildren(new Option("Erasmusbrug · hypothetical", ""));
    for (const b of bridges) this.select.add(new Option(b.name + " · open", b.name));
    this.select.value = prior?.name ?? (isNew ? bridges[0]?.name : undefined) ?? "";
    this.key = [
      ...bridges.map((b) => b.name),
      this.select.value,
      this.app.live?.traffic?.t,
      Math.floor(Date.now() / 300000),
    ].join("|");
    const b = this.selected() ?? fallback;
    const dist = (r: Traffic["readings"][number]) => Math.hypot(r.x - b.x, r.z + b.y);
    const closest = [...this.traffic.readings].sort((a, b) => dist(a) - dist(b))[0];
    const request = ++this.request;
    this.result.textContent = "";
    this.chart.replaceChildren();
    this.slider.disabled = true;
    const caption = this.chart.previousElementSibling!;
    const stations = this.app.data.ndw?.stations;
    if (!stations || !closest || dist(closest) > 2000) {
      caption.textContent = "No reporting speed sensor within 2 km.";
      return;
    }
    caption.textContent =
      "NDW · " + Math.round(dist(closest)) + " m away · now " + Math.round(closest.speed) + " km/h";
    this.result.textContent = "Loading the last 30 minutes…";
    void this.app.archive.recentSpeeds(closest.index, stations.length).then((rows) => {
      if (request !== this.request) return;
      this.rows = rows;
      this.slider.max = String(rows.length - 1);
      this.slider.value = this.slider.max;
      this.slider.disabled = false;
      this.paint();
    });
  }
  private paint() {
    const index = this.slider.valueAsNumber;
    const row = this.rows[index];
    if (!row) return;
    this.chart.replaceChildren(
      ...this.rows.map(({ speed }, i) => {
        const bar = document.createElement("span");
        bar.style.height = speed === null ? "2px" : Math.max(3, Math.min(32, speed * 0.3)) + "px";
        bar.classList.toggle("active", i === index);
        return bar;
      }),
    );
    this.result.textContent =
      clock.format(row.t) +
      " · " +
      (row.speed === null ? "No archived reading" : row.speed + " km/h") +
      " · 5 min intervals";
  }
}
