import { mountIntelligenceChrome } from "./chrome";
import { fetchCityBuffer, fetchCityJson } from "../data/city-assets";

import { currentLiveSnapshot, type LiveFeed, type LiveSnapshot } from "../data/live";
import { loadPublishedData } from "../data/public-snapshot";
import type { ExperimentResultMsg, InitMsg } from "../sim/protocol";
import { qualityRows, heldoutStations, validateHoldout } from "./model";
import { calculateHospitalAccess, HOSPITALS, type AccessRow } from "./routing";
import { corridorOf, verdict, type ValidationReport } from "./validation";
import { beyondNoise, compareWhatIf, type Change, type WhatIfResult } from "./whatif";
import type { StudySelection } from "../study/context";
import { mountCorridorEvidence } from "../study/evidence";
import { corridorHistory } from "../study/history";
import { collectionSummary, loadCollectionHealth, type CollectionHealth } from "../data/collection-health";
import collection from "../../collection.config.json";

export function mountIntelligence(root: HTMLElement, feed: LiveFeed, dataBase: string, selection?: StudySelection) {
  mountIntelligenceChrome(root);
  const evidence = selection ? mountCorridorEvidence(root, selection) : null;

  const $ = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  $("#cbs-data-link").setAttribute("href", `${collection.origin}/data/cbs-neighborhoods.json`);
  const format = (value: number | null | undefined, suffix = "") => value === null || value === undefined ? "—" : `${value.toLocaleString("en-GB")}${suffix}`;
  const when = (value: string | null | undefined) => {
    if (!value) return "Not available";
    const time = new Date(value);
    return Number.isFinite(time.getTime()) ? time.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Amsterdam" }) : value;
  };
  const escape = (value: string) => value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

  interface Meta { districts: { name: string; x: number; y: number }[] }
  interface Exposure { retrievedAt: string; source: string; method: string; exposedEdges: number[]; erasmusBridgeEdges: number[]; districts: { name: string; roadKm: number; floodModelRoadKm: number; exposurePct: number | null; sampledEdges: number }[] }
  interface Cbs { retrievedAt: string | null; source: string; caveat: string; neighborhoods: { code: string; name: string; residents: number; age65Plus: number | null; households: number | null; lowIncomeHouseholdsPct: number | null }[] }
  interface Ndw { stations: { edge: number; flow: number; name: string; cls: number }[] }
  const load = <T>(path: string): Promise<T> => fetchCityJson<T>(dataBase, path);
  let graphPromise: Promise<ArrayBuffer> | null = null;
  function loadGraph(): Promise<ArrayBuffer> {
    graphPromise ??= fetchCityBuffer(dataBase, "graph.bin")
      .catch((error) => { graphPromise = null; throw error; });
    return graphPromise;
  }
  let latest: LiveSnapshot | null = null;
  let collectionHealth: CollectionHealth | null = null;
  let healthPending = false, healthCheckedAt = 0, healthFailed = false;
  const healthLine = document.createElement("p");
  healthLine.id = "collection-health"; healthLine.className = "source-note"; healthLine.setAttribute("role", "status");
  $("#source-cards").before(healthLine);
  const renderCollection = () => {
    healthLine.textContent = collectionHealth ? collectionSummary(collectionHealth).text : "Checking archive collection…";
    if (healthFailed) healthLine.textContent = "Collection status unavailable. Archive coverage could not be verified.";
  };
  const refreshCollection = async () => {
    renderCollection();
    if (healthPending || Date.now() - healthCheckedAt < 60_000) return;
    healthPending = true; healthCheckedAt = Date.now();
    try { collectionHealth = await loadCollectionHealth(); healthFailed = false; }
    catch { healthFailed = true; }
    finally { healthPending = false; renderCollection(); }
  };
  let active = !root.hidden;
  let meta: Meta | null = null;
  let exposure: Exposure | null = null;
  let cbs: Cbs | null = null;
  let ndw: Ndw | null = null;
  let validation: ValidationReport | null = null;
  let lastTrial: { runAt: string; seed: number; clockMin: number; observedAt: string | null; results: ExperimentResultMsg[] } | null = null;
  const refreshLive = () => {
    if (active && !document.hidden) { renderSources(); renderConditions(); renderBridgeOptions(); void refreshCollection(); }
  };
  feed.subscribe((snapshot) => { latest = snapshot; refreshLive(); });
  const refresh = document.createElement("button"); refresh.type = "button"; refresh.id = "intelligence-refresh";
  refresh.textContent = "Refresh observations";
  $("#snapshot-status").after(refresh);
  refresh.onclick = () => { void feed.refresh(); void corridorHistory.refresh(true); healthCheckedAt = 0; void refreshCollection(); };
  const refreshStatus = () => {
    refresh.disabled = feed.refreshing || corridorHistory.refreshing;
    refresh.textContent = refresh.disabled ? "Refreshing…" : "Refresh observations"; refreshLive();
  };
  feed.subscribeStatus(refreshStatus);
  corridorHistory.subscribe(refreshStatus);

  function renderSources() {
    const status = $("#snapshot-status");
    status.textContent = latest ? `Snapshot ${when(latest.t)} · delivery: ${feed.source === "service" ? "observation service" : feed.source === "branch" ? "independent collector" : "packaged fallback"}` : "No observation snapshot yet";
    const cards = $("#source-cards");
    cards.replaceChildren();
    for (const row of qualityRows(latest)) {
      const card = document.createElement("article");
      card.className = "card";
      card.innerHTML = `<h3>${escape(row.label)} <span class="pill ${row.status}">${row.status.toUpperCase()}</span></h3><dl><dt>Publisher</dt><dd>${escape(row.source)}</dd><dt>Observed</dt><dd>${escape(when(row.observedAt))}</dd><dt>Age</dt><dd>${row.ageMin === null ? "Unknown" : `${row.ageMin} min`}</dd><dt>Coverage</dt><dd>${format(row.count)} ${row.count === 1 ? "reading" : "readings"}</dd><dt>Reuse</dt><dd>${escape(row.licence)}</dd></dl><p>Uncertainty not quantified. ${escape(row.caveat)}</p>`;
      cards.append(card);
    }
  }
  function renderConditions() {
    const box = $("#conditions");
    const rows = qualityRows(latest);
    const recent = (id: string) => {
      const row = rows.find((item) => item.id === id);
      return row && (row.status === "current" || row.status === "late") ? ` · ${row.ageMin} min old` : null;
    };
    const conditions = [
      ["Reported open bridges", recent("bridges") ? `${latest?.bridges?.length ?? 0}${recent("bridges")}` : "No recent report"],
      ["Observed rain", recent("weather") && latest?.weather ? `${format(latest.weather.rain)} mm/h${recent("weather")}` : "No recent reading"],
      [`${latest?.water?.station ?? "Maas"} river gauge`, recent("water") && latest?.water ? `${format(latest.water.cm)} cm${recent("water")}` : "No recent reading"],
      ["Transit vehicle fixes", recent("transit") && latest?.vehicles ? `${latest.vehicles.v.length}${recent("transit")}` : "No recent fixes"],
    ];
    box.replaceChildren(...conditions.map(([label, value]) => {
      const item = document.createElement("div"); item.className = "condition";
      item.innerHTML = `<span>${escape(label)}</span><strong>${escape(value)}</strong>`;
      return item;
    }));
  }
  function renderBridgeOptions() {
    const select = $("#bridge-select") as HTMLSelectElement;
    const requested = root.dataset.exploreBridge;
    const previous = select.selectedOptions[0]?.textContent;
    select.replaceChildren(new Option("Erasmusbrug — hypothetical", "erasmus"));
    const current = latest ? currentLiveSnapshot(latest).bridges ?? [] : [];
    for (const [index, bridge] of (latest?.bridges ?? []).entries()) if (current.includes(bridge)) select.add(new Option(`${bridge.name} — currently reported open`, `live:${index}`));
    // Retain a bridge by name as openings appear, expire or change order.
    const option = [...select.options].find(o => requested !== undefined
      ? (requested ? o.textContent === requested + " — currently reported open" : o.value === "erasmus")
      : o.textContent === previous);
    if (option) select.value = option.value;
    if (requested !== undefined && latest) {
      delete root.dataset.exploreBridge;
      if (!option) $("#scenario-status").textContent = "The selected opening expired. Erasmusbrug is a hypothetical closure.";
    }
  }

  function table(headers: { text: string; numeric?: boolean }[], rows: (string | number | null)[][]): HTMLElement {
    const wrap = document.createElement("div"); wrap.className = "table-scroll";
    wrap.tabIndex = 0; wrap.setAttribute("role", "region");
    wrap.setAttribute("aria-label", `${headers[0].text} results table`);
    const table = document.createElement("table");
    const thead = table.createTHead(), tr = thead.insertRow();
    for (const heading of headers) {
      const th = document.createElement("th"); th.scope = "col"; th.textContent = heading.text;
      if (heading.numeric) th.className = "num"; tr.append(th);
    }
    const tbody = table.createTBody();
    for (const values of rows) {
      const row = tbody.insertRow();
      values.forEach((value, i) => {
        const cell = row.insertCell(); cell.textContent = value === null ? "—" : String(value);
        if (headers[i].numeric) cell.className = "num";
      });
    }
    wrap.append(table); return wrap;
  }
  function renderCbs() {
    const status = $("#cbs-status");
    const results = $("#neighborhood-results");
    if (!cbs || !cbs.neighborhoods.length) {
      status.textContent = "The CBS import is unavailable in this build. No neighborhood figures are inferred or substituted.";
      results.replaceChildren(); return;
    }
    const query = ($("#neighborhood-search") as HTMLInputElement).value.trim().toLocaleLowerCase();
    const rows = cbs.neighborhoods.filter((row) => `${row.name} ${row.code}`.toLocaleLowerCase().includes(query));
    const viaBuurtzicht = cbs.source.startsWith("https://buurtzicht.nl/");
    status.textContent = `${rows.length} of ${cbs.neighborhoods.length} Rotterdam neighborhoods · CBS KWB 2025${viaBuurtzicht ? " via BuurtZicht" : ""} · retrieved ${when(cbs.retrievedAt)}`;
    const hasIncome = cbs.neighborhoods.some((row) => row.lowIncomeHouseholdsPct != null);
    results.replaceChildren(table([
      { text: "Neighborhood" }, { text: "CBS code" }, { text: "Residents", numeric: true },
      { text: "Age 65+", numeric: true }, { text: "Households", numeric: true },
      ...(hasIncome ? [{ text: "Lower-income households", numeric: true }] : []),
    ], rows.map((row) => [row.name, row.code, format(row.residents), format(row.age65Plus), format(row.households), ...(hasIncome ? [format(row.lowIncomeHouseholdsPct, "%")] : [])])));
  }
  function renderExposure() {
    if (!exposure) return;
    $("#exposure-results").replaceChildren(table([
      { text: "Simulation district" }, { text: "Road sample", numeric: true },
      { text: "Modelled exposure", numeric: true }, { text: "Share", numeric: true },
    ], exposure.districts.map((row) => [row.name, `${format(row.roadKm)} km`, `${format(row.floodModelRoadKm)} km`, format(row.exposurePct, "%")])));
  }

  /** The closure, rain and flood choices in the scenario form, as road edges. */
  function scenarioInputs(model: Exposure) {
    const rain = Number(($("#rain-input") as HTMLInputElement).value);
    const flood = ($("#flood-input") as HTMLInputElement).checked;
    const bridgeValue = ($("#bridge-select") as HTMLSelectElement).value;
    const bridge = bridgeValue.startsWith("live:") ? latest?.bridges?.[Number(bridgeValue.slice(5))] : null;
    const closed = new Set<number>(flood ? model.exposedEdges : []);
    if (bridge) bridge.edges.forEach((edge) => closed.add(edge));
    else model.erasmusBridgeEdges.forEach((edge) => closed.add(edge));
    const wetSpeedFactor = 1 - Math.min(0.30, rain * 0.012);
    return { bridge: bridge?.name ?? "Erasmusbrug", rain, flood, closed, wetSpeedFactor };
  }

  async function scenario(event: Event) {
    event.preventDefault();
    const status = $("#scenario-status");
    if (!meta || !exposure) { status.textContent = "Road and model data are unavailable."; return; }
    status.textContent = "Calculating road access on the city graph…";
    const button = $("#scenario-form button") as HTMLButtonElement; button.disabled = true;
    try {
      const { bridge, rain, flood, closed, wetSpeedFactor } = scenarioInputs(exposure);
      const graph = await loadGraph();
      const access = calculateHospitalAccess(graph, meta.districts, closed, wetSpeedFactor);
      renderScenarioResult(access, { bridge, rain, flood, closed: closed.size, wetSpeedFactor });
      status.textContent = `Calculated ${access.length} district-to-hospital estimates. Model assumptions and limits are shown below.`;
    } catch (error) { status.textContent = `Scenario could not run: ${error instanceof Error ? error.message : "unknown error"}`; }
    finally { button.disabled = false; }
  }
  function renderScenarioResult(rows: AccessRow[], assumptions: { bridge: string; rain: number; flood: boolean; closed: number; wetSpeedFactor: number }) {
    const container = $("#scenario-results");
    const summary = document.createElement("p");
    summary.className = "minor";
    summary.textContent = `${assumptions.bridge} closed; ${assumptions.rain} mm/h rain stress; wet-road speed factor ${assumptions.wetSpeedFactor.toFixed(2)}; ${assumptions.closed.toLocaleString()} road segments blocked${assumptions.flood ? " including sampled modelled water exposure" : ""}. Free-flow car routing to the nearest of ${HOSPITALS.length} sample hospitals; no congestion, ambulance priority, hospital capacity, transit delay or flood-depth forecast. A disconnected result means this graph scenario has no car route.`;
    const transit = document.createElement("p"); transit.className = "minor";
    const selected = (latest?.bridges ?? []).find((bridge) => bridge.name === assumptions.bridge);
    const [bx, by] = selected ? [selected.x, selected.y] : [446, -1254];
    const transitQuality = qualityRows(latest).find((row) => row.id === "transit");
    const recentTransit = transitQuality?.status === "current" || transitQuality?.status === "late";
    const nearby = recentTransit ? (latest?.vehicles?.v ?? []).filter(([x, y]) => (x - bx) ** 2 + (y - by) ** 2 < 1500 ** 2) : [];
    transit.textContent = recentTransit && latest?.vehicles
      ? `${nearby.length} observed transit vehicles were within 1.5 km of the selected bridge at the ${transitQuality?.ageMin}-minute-old fix. This is exposure context; delays and route changes are not forecast.`
      : "Current transit fixes are unavailable; no transit exposure count is shown.";
    container.replaceChildren(summary, transit, table([
      { text: "District" }, { text: "Baseline", numeric: true }, { text: "Stress test", numeric: true }, { text: "Change", numeric: true },
    ], rows.map((row) => [row.district, format(row.baseMin, " min"), format(row.stressMin, " min"), format(row.changeMin, " min")])));
  }

  function renderValidation() {
    const status = $("#validation-status");
    const results = $("#validation-results");
    if (!validation?.slots.length) {
      status.textContent = "No published model check in this build. Run scripts/validate-model.mjs against the archive to produce one.";
      results.replaceChildren(); return;
    }
    const report = validation;
    status.textContent = `Checked ${when(report.generatedAt)} against ${report.window.weekdays} archived weekdays (${when(report.window.from)} to ${when(report.window.to)}); ${report.runs.seeds.length} seeds per time slot.`;
    const clock = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
    const pct = (value: number | null) => format(value, "%");
    const kmh = (value: number | null) => value === null ? "—" : `${value > 0 ? "+" : ""}${value} km/h`;
    const summary = document.createElement("p"); summary.className = "verdict";
    summary.textContent = verdict(report.slots[0].heldOut);
    const overview = table([
      { text: "Time slot" }, { text: "Days", numeric: true }, { text: "Held-out sensors", numeric: true },
      { text: "Flow error", numeric: true }, { text: "GEH < 5", numeric: true }, { text: "Rank match", numeric: true },
      { text: "Speed error", numeric: true }, { text: "Speed bias", numeric: true },
    ], report.slots.map((slot) => [`${slot.label} ${clock(slot.clockMin)}`, format(slot.observedDays), format(slot.heldOut.stations),
      pct(slot.heldOut.flowWmapePct), pct(slot.heldOut.gehUnder5Pct), format(slot.heldOut.rankCorrelation),
      slot.heldOut.speedMaeKmh === null ? "—" : `${slot.heldOut.speedMaeKmh} km/h`, kmh(slot.heldOut.speedBiasKmh)]));
    const pick = document.createElement("label"); pick.className = "search-label";
    pick.textContent = "Corridors at ";
    const select = document.createElement("select");
    report.slots.forEach((slot, index) => select.add(new Option(`${slot.label} ${clock(slot.clockMin)}`, String(index))));
    pick.append(select);
    const corridors = document.createElement("div");
    const renderCorridors = () => {
      const slot = report.slots[Number(select.value)];
      corridors.replaceChildren(table([
        { text: "Corridor" }, { text: "Sensors", numeric: true }, { text: "Flow error", numeric: true }, { text: "Rank match", numeric: true },
        { text: "Speed error", numeric: true }, { text: "Speed bias", numeric: true },
      ], slot.corridors.map((row) => [row.corridor, format(row.stations), pct(row.flowWmapePct), format(row.rankCorrelation),
        row.speedMaeKmh === null ? "—" : `${row.speedMaeKmh} km/h`, kmh(row.speedBiasKmh)])));
    };
    select.addEventListener("change", renderCorridors); renderCorridors();
    const how = document.createElement("p"); how.className = "minor";
    how.textContent = `Flow error is the weighted absolute percentage error after one city-wide scale (the simulation drives a sample of traffic). GEH < 5 is the share of sensors within the usual calibration tolerance; guidance asks for 85%. Rank match is the Spearman correlation between simulated and measured flows: 1 means the busiest roads line up. ${report.method}`;
    const limits = document.createElement("ul"); limits.className = "minor";
    for (const text of report.limitations) { const item = document.createElement("li"); item.textContent = text; limits.append(item); }
    const refs = document.createElement("p"); refs.className = "minor";
    refs.append("References: ");
    report.references.forEach((ref, index) => {
      const link = document.createElement("a"); link.href = ref.url; link.textContent = ref.label;
      refs.append(...(index ? ["; ", link] : [link]));
    });
    results.replaceChildren(summary, overview, pick, corridors, how, limits, refs);
  }

  type Experiment = NonNullable<InitMsg["experiment"]>;
  async function runArm(experiment: Experiment, statusEl: HTMLElement, label: string = experiment.program): Promise<ExperimentResultMsg> {
    // Workers take ownership of transferred buffers; keep the cached source for
    // later arms and scenario checks, and transfer only a copy to this worker.
    const graph = (await loadGraph()).slice(0);
    const worker = new Worker(new URL("../sim/worker.ts", import.meta.url), { type: "module" });
    return new Promise((resolve, reject) => {
      const timeout = window.setTimeout(() => { worker.terminate(); reject(new Error(`${label} run exceeded three minutes`)); }, 180_000);
      worker.onmessage = (event: MessageEvent) => {
        const message = event.data;
        if (message?.type === "experimentProgress") statusEl.textContent = `${label}: ${message.stage} ${Math.round(100 * message.doneSec / message.totalSec)}%`;
        if (message?.type === "experimentResult") { clearTimeout(timeout); worker.terminate(); resolve(message as ExperimentResultMsg); }
      };
      worker.onerror = (event) => { clearTimeout(timeout); worker.terminate(); reject(new Error(event.message || "Simulation worker failed")); };
      worker.postMessage({ type: "init", graphBuffer: graph, districtCount: meta!.districts.length,
        districts: meta!.districts, experiment }, [graph]);
    });
  }
  async function trial() {
    const button = $("#trial-run") as HTMLButtonElement;
    const status = $("#trial-status");
    if (!meta) { status.textContent = "Road metadata unavailable."; return; }
    const seed = Number(($("#trial-seed") as HTMLInputElement).value);
    if (!Number.isInteger(seed) || seed < 1 || seed > 2147483647) { status.textContent = "Enter a random seed between 1 and 2,147,483,647."; return; }
    button.disabled = true; ($("#trial-export") as HTMLButtonElement).disabled = true;
    const clockMin = latest?.traffic?.todMin ?? 8 * 60 + 12;
    const freshTraffic = latest?.traffic && Date.now() - Date.parse(latest.traffic.t) < 20 * 60_000 ? latest.traffic : null;
    const stations = freshTraffic && ndw ? heldoutStations(freshTraffic.s.map(([index, flow]) => ({ edge: ndw!.stations[index]?.edge ?? -1, flow }))) : [];
    try {
      const results: ExperimentResultMsg[] = [];
      for (const program of ["actuated", "coordinated", "fixed"] as const) {
        status.textContent = `Preparing ${program} run…`;
        results.push(await runArm({ seed, program, clockMin, density: 1200, warmupSec: 45, measureSec: 120, stations }, status));
      }
      lastTrial = { runAt: new Date().toISOString(), seed, clockMin, observedAt: freshTraffic?.t ?? null, results };
      const tableRows = results.map((result) => {
        const check = validateHoldout(result);
        return [result.program, format(result.metrics.throughputMin, "/min"), format(result.metrics.avgSpeedKmh, " km/h"), format(result.metrics.avgWaitSec, " s"), format(result.metrics.queued), format(check.matched), format(check.wmapePct, "%")];
      });
      const intro = document.createElement("p"); intro.className = "minor";
      intro.textContent = `${freshTraffic ? `Held-out NDW observation: ${when(freshTraffic.t)}. ${stations.length} matched sensors.` : "No fresh NDW traffic was available, so observed error is not reported."} Same seed ${seed}, 45 s common actuated warmup, 120 s measurement per program, 1,200 target cars at peak. WMAPE is absolute station-flow error divided by observed flow; it does not establish causation or safety.`;
      $("#trial-results").replaceChildren(intro, table([
        { text: "Signals" }, { text: "Completed", numeric: true }, { text: "Speed", numeric: true }, { text: "Wait", numeric: true }, { text: "Queued", numeric: true }, { text: "Held-out sensors", numeric: true }, { text: "Flow error", numeric: true },
      ], tableRows));
      const errors = results.map((result) => validateHoldout(result).wmapePct).filter((value): value is number => value !== null);
      status.textContent = errors.length && Math.min(...errors) > 30
        ? `Comparison complete. Held-out flow error is ${Math.min(...errors)}–${Math.max(...errors)}%; this model is not validated for operational decisions. Download the raw results.`
        : "Comparison complete. Download the configuration and raw station results to reproduce or review it.";
      ($("#trial-export") as HTMLButtonElement).disabled = false;
    } catch (error) { status.textContent = `Comparison could not finish: ${error instanceof Error ? error.message : "unknown error"}`; }
    finally { button.disabled = false; }
  }
  const WHATIF_SEEDS = [11, 12];
  async function whatIf() {
    const button = $("#whatif-run") as HTMLButtonElement;
    const status = $("#whatif-status");
    if (!meta || !exposure || !ndw) { status.textContent = "Road, sensor or model data are unavailable."; return; }
    button.disabled = true;
    try {
      const inputs = scenarioInputs(exposure);
      const clockMin = latest?.traffic?.todMin ?? 8 * 60 + 12;
      const freshTraffic = latest?.traffic && Date.now() - Date.parse(latest.traffic.t) < 20 * 60_000 ? latest.traffic : null;
      const measured = new Map<number, number>();
      for (const [index, flow] of freshTraffic?.s ?? []) { const edge = ndw.stations[index]?.edge; if (edge !== undefined && edge >= 0) measured.set(edge, flow); }
      const stations = ndw.stations.filter((s) => s.edge >= 0).map((s) => ({ edge: s.edge, flow: measured.get(s.edge) ?? 0 }));
      const base: Omit<Experiment, "seed"> = { program: "actuated", clockMin, density: 2400, warmupSec: 90, measureSec: 180, stations };
      const program = $<HTMLSelectElement>("#whatif-program").value;
      const baseline: ExperimentResultMsg[] = [], closure: ExperimentResultMsg[] = [], alternate: ExperimentResultMsg[] = [];
      for (const [i, seed] of WHATIF_SEEDS.entries()) {
        baseline.push(await runArm({ ...base, seed }, status, `Baseline run ${i + 1} of ${WHATIF_SEEDS.length}`));
        const stress = { ...base, seed, closedEdges: [...inputs.closed], speedFactor: inputs.wetSpeedFactor };
        closure.push(await runArm(stress, status, `Closure run ${i + 1} of ${WHATIF_SEEDS.length}`));
        if (program === "coordinated" || program === "fixed") {
          alternate.push(await runArm({ ...stress, program }, status, `${program} signals · run ${i + 1} of ${WHATIF_SEEDS.length}`));
        }
      }
      const info = new Map(ndw.stations.map((s) => [s.edge, { label: corridorOf(s.name, "", s.cls === 0), measuredVehH: measured.get(s.edge) ?? null }]));
      renderWhatIf(compareWhatIf(baseline, closure, meta.districts.map((d) => d.name), info, { closed: inputs.closed }), inputs, clockMin, freshTraffic?.t ?? null);
      if (alternate.length) {
        const trial = compareWhatIf(closure, alternate, meta.districts.map(d => d.name), info, {closed: inputs.closed});
        const heading = document.createElement("h3");
        heading.textContent = `During the same closure · actuated vs ${program} signals`;
        const note = document.createElement("p");
        note.className = "minor";
        note.textContent = "Road closures, weather, seeds and warmup stay fixed. Noise is the spread across the actuated runs. This is a model comparison only.";
        const change = (label: string, c: Change) =>
          [label, format(c.baseline), format(c.closure), format(c.change), "±" + format(c.noise), beyondNoise(c) ? "Yes" : "Within noise"];
        $("#whatif-results").append(heading, note, table([
          {text:"Network"}, {text:"Actuated",numeric:true}, {text:program,numeric:true}, {text:"Change",numeric:true},
          {text:"Noise",numeric:true}, {text:"Beyond noise"}
        ], [
          change("Mean car speed (km/h)", trial.speedKmh), change("Mean wait (s)", trial.waitSec),
          change("Trips per minute", trial.throughputMin), change("Cars standing still", trial.queued)
        ]));
      }
      status.textContent = "Simulation complete. Read the changes against the noise column before drawing conclusions.";
    } catch (error) { status.textContent = `Simulation could not finish: ${error instanceof Error ? error.message : "unknown error"}`; }
    finally { button.disabled = false; }
  }
  function renderWhatIf(result: WhatIfResult, inputs: ReturnType<typeof scenarioInputs>, clockMin: number, observedAt: string | null) {
    const clock = `${String(Math.floor(clockMin / 60)).padStart(2, "0")}:${String(clockMin % 60).padStart(2, "0")}`;
    const summary = document.createElement("p"); summary.className = "minor";
    summary.textContent = `${inputs.bridge} closed${inputs.flood ? " with modelled flood roads blocked" : ""}, ${inputs.rain} mm/h rain (speed factor ${inputs.wetSpeedFactor.toFixed(2)}), at ${clock}. ${WHATIF_SEEDS.length} seeds per arm, 2,400 target cars at peak, 90 s warmup, 180 s measured. The baseline is a dry day with every road open, so each change combines the closure${inputs.flood ? ", the flood-blocked roads" : ""} and the wet-road speeds. Modelled traffic, not a forecast.`;
    const row = (label: string, value: Change, unit: string) => [label, `${format(value.baseline)}${unit}`, `${format(value.closure)}${unit}`,
      `${value.change > 0 ? "+" : ""}${format(value.change)}${unit}`, `±${format(value.noise)}${unit}`, beyondNoise(value) ? "Yes" : "Within noise"];
    const network = table([{ text: "Network" }, { text: "Baseline", numeric: true }, { text: "Closure", numeric: true }, { text: "Change", numeric: true }, { text: "Noise", numeric: true }, { text: "Beyond noise" }], [
      row("Mean car speed", result.speedKmh, " km/h"), row("Mean wait per trip", result.waitSec, " s"),
      row("Trips completed", result.throughputMin, "/min"), row("Cars standing still", result.queued, ""),
    ]);
    const districts = table([{ text: "District" }, { text: "Baseline", numeric: true }, { text: "Closure", numeric: true }, { text: "Change", numeric: true }],
      result.districts.slice(0, 6).map((d) => [d.district, `${format(d.baselineKmh)} km/h`, `${format(d.closureKmh)} km/h`, `${d.changeKmh > 0 ? "+" : ""}${format(d.changeKmh)} km/h`]));
    const shiftNote = document.createElement("p"); shiftNote.className = "minor";
    shiftNote.textContent = `Sensor locations where simulated traffic shifts most. Measured flow is the ${observedAt ? `NDW reading at ${when(observedAt)}` : "NDW reading when fresh (none available now)"}, shown for scale; the simulation drives a sample of traffic, so compare its percentages, not its counts. Sensors on the closed roads themselves are left out.`;
    const shifts = table([{ text: "Sensor road" }, { text: "Measured now", numeric: true }, { text: "Sim. baseline", numeric: true }, { text: "Sim. closure", numeric: true }, { text: "Change", numeric: true }],
      result.shifts.map((s) => [s.label, s.measuredVehH === null ? "—" : `${format(s.measuredVehH)} veh/h`, `${format(s.baselineVehH)} veh/h`, `${format(s.closureVehH)} veh/h`, `${s.changePct > 0 ? "+" : ""}${s.changePct}%`]));
    const districtTitle = document.createElement("p"); districtTitle.className = "minor"; districtTitle.textContent = "Districts with the largest simulated speed change:";
    $("#whatif-results").replaceChildren(summary, network, districtTitle, districts, shiftNote, shifts);
  }

  function exportTrial() {
    if (!lastTrial) return;
    const blob = new Blob([JSON.stringify({ ...lastTrial, method: "same fixed seed and actuated warmup for all arms; held-out NDW stations selected by stable edge hash; 1,200 peak density; short one-seed run", limitations: "Experimental. No parameter fitting, transit validation or authorized iVRI observations. Station flows may aggregate multiple lanes; results are not operational forecasts." }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob), link = document.createElement("a");
    link.href = url; link.download = "rotterdam-model-check.json"; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }

  $("#rain-input").addEventListener("input", () => { $("#rain-output").textContent = ($("#rain-input") as HTMLInputElement).value; });
  $("#scenario-form").addEventListener("submit", (event) => void scenario(event));
  $("#neighborhood-search").addEventListener("input", renderCbs);
  $("#trial-run").addEventListener("click", () => void trial());
  $("#whatif-run").addEventListener("click", () => void whatIf());
  $("#trial-export").addEventListener("click", exportTrial);
  renderSources(); renderConditions(); if (active) void refreshCollection();
  void Promise.allSettled([load<Meta>("meta.json"), load<Exposure>("exposure.json"), loadPublishedData<Cbs>("cbs-neighborhoods.json", (value) => typeof value?.source === "string" && Array.isArray(value.neighborhoods) && value.neighborhoods.length > 0), load<Ndw>("ndw.json"), load<ValidationReport>("model-validation.json")]).then((results) => {
    if (results[0].status === "fulfilled") meta = results[0].value;
    if (results[1].status === "fulfilled") exposure = results[1].value;
    if (results[2].status === "fulfilled") cbs = results[2].value;
    if (results[3].status === "fulfilled") ndw = results[3].value;
    if (results[4].status === "fulfilled") validation = results[4].value;
    renderCbs(); renderExposure(); renderValidation();
  });

  // Keep the shared header and source ages honest between feed publications.
  window.setInterval(refreshLive, 60_000);
  document.addEventListener("visibilitychange", refreshLive);

  return { setActive(next: boolean) { if (active !== next) { active = next; refreshLive(); if (active) { evidence?.refresh(); void corridorHistory.refresh(); } } } };
}
