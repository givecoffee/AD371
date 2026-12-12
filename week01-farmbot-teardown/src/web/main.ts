import "./zod-config.ts"; // must stay the first import (see the file)
import { LIMITS, METRICS, type Metric } from "../shared/readings.ts";
import { rangeOf, statusOf, type Device, type Status } from "../shared/thresholds.ts";
import { api, type DeviceRow, type Rejected } from "./api.ts";
import { $, ago, h, timeOf } from "./dom.ts";
import { openEditor } from "./form.ts";
import { sparkline, type Point } from "./sparkline.ts";

const STALE_MS = 30_000;
const DIGITS: Record<Metric, number> = { ph: 2, ec: 2, temp_c: 1 };
const STATUS_TEXT: Record<Status, string> = { ok: "In range", low: "Low", high: "High" };

interface Sample {
  t: number;
  ph: number;
  ec: number;
  temp_c: number;
}
interface Tank {
  device: Device;
  series: Sample[];
  lastAt: number | null;
  refs: {
    card: HTMLElement;
    title: HTMLElement;
    fresh: HTMLElement;
    metrics: Record<Metric, { box: HTMLElement; num: HTMLElement; status: HTMLElement; svg: SVGSVGElement }>;
  };
}

const tanks = new Map<string, Tank>();
let windowMin = 15;
// Set from the API on first load. A public deployment hides the threshold editor;
// the API refuses edits there anyway, so this is presentation only.
let readOnly = false;
let lastAlerts = new Set<string>();

// ---------- tank cards (built once, then updated in place so focus survives) ----------

function buildCard(device: Device): Tank["refs"] {
  const titleId = `tank-${device.id}-name`;
  const title = h("h3", { id: titleId });
  const fresh = h("p", { class: "fresh" });
  const metrics = {} as Tank["refs"]["metrics"];
  const list = h("dl", { class: "metrics" });

  for (const m of METRICS) {
    const num = h("span", { class: "num" }, "–");
    const status = h("dd", { class: "status" });
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("role", "img");
    svg.classList.add("spark");
    const box = h(
      "div",
      { class: "metric", "data-status": "none" },
      h("dt", {}, LIMITS[m].label),
      h("dd", { class: "value" }, num, LIMITS[m].unit ? h("span", { class: "unit" }, ` ${LIMITS[m].unit}`) : null),
      status,
      h("dd", { class: "chart" }, svg),
    );
    list.append(box);
    metrics[m] = { box, num, status, svg };
  }

  let foot: HTMLElement | null = null;
  if (!readOnly) {
    const edit = h("button", { class: "btn ghost small", type: "button" }, "Edit thresholds");
    edit.addEventListener("click", () => {
      const tank = tanks.get(device.id);
      if (tank) openEditor(tank.device, onSaved, edit);
    });
    foot = h("footer", { class: "tank-foot" }, edit);
  }

  const card = h(
    "article",
    { class: "tank", "aria-labelledby": titleId, "data-fresh": "never" },
    h("header", { class: "tank-head" }, h("div", {}, title, h("p", { class: "tank-id" }, device.id)), fresh),
    list,
    foot,
  );
  return { card, title, fresh, metrics };
}

function renderTank(tank: Tank) {
  const { device, refs } = tank;
  refs.title.textContent = device.name;
  const latest = tank.series[tank.series.length - 1];
  const now = Date.now();

  for (const m of METRICS) {
    const r = refs.metrics[m];
    const [lo, hi] = rangeOf(device, m);
    const value = latest?.[m];
    const range = `${lo}–${hi}${LIMITS[m].unit ? ` ${LIMITS[m].unit}` : ""}`;
    if (value === undefined) {
      r.num.textContent = "–";
      r.status.textContent = `No data · target ${range}`;
      r.box.dataset.status = "none";
    } else {
      const st = statusOf(device, m, value);
      r.num.textContent = value.toFixed(DIGITS[m]);
      r.status.textContent = `${STATUS_TEXT[st]} · target ${range}`;
      r.box.dataset.status = st;
    }
    const points: Point[] = tank.series.map((p) => ({ t: p.t, v: p[m] }));
    sparkline(r.svg, points, [lo, hi], windowMin * 60_000, now);
    const vals = points.map((p) => p.v);
    r.svg.setAttribute(
      "aria-label",
      vals.length
        ? `${LIMITS[m].label}, last ${windowLabel()}: low ${Math.min(...vals).toFixed(DIGITS[m])}, high ${Math.max(...vals).toFixed(DIGITS[m])}, target ${range}`
        : `${LIMITS[m].label}: no readings in the last ${windowLabel()}`,
    );
  }
  renderFreshness(tank, now);
}

function renderFreshness(tank: Tank, now = Date.now()) {
  const { refs, lastAt } = tank;
  if (lastAt === null) {
    refs.card.dataset.fresh = "never";
    refs.fresh.textContent = "No data yet";
    return;
  }
  const age = now - lastAt;
  const stale = age > STALE_MS;
  refs.card.dataset.fresh = stale ? "stale" : "live";
  refs.fresh.textContent = stale ? `Stale · last reading ${ago(age)}` : `Updated ${ago(age)}`;
}

const windowLabel = () => $<HTMLSelectElement>("window").selectedOptions[0]?.textContent?.toLowerCase().replace("last ", "") ?? "";

// ---------- alerts ----------

function renderAlerts() {
  const items: Array<{ key: string; text: string; kind: "stale" | "range" }> = [];
  const now = Date.now();
  for (const tank of tanks.values()) {
    const { device, series, lastAt } = tank;
    if (lastAt !== null && now - lastAt > STALE_MS) {
      items.push({ key: `${device.id}:stale`, kind: "stale", text: `${device.name}: no data for ${ago(now - lastAt).replace(" ago", "")}. Check the sensor or the farm's connection.` });
    }
    const latest = series[series.length - 1];
    if (!latest) continue;
    for (const m of METRICS) {
      const st = statusOf(device, m, latest[m]);
      if (st !== "ok") {
        const [lo, hi] = rangeOf(device, m);
        items.push({
          key: `${device.id}:${m}:${st}`,
          kind: "range",
          text: `${device.name}: ${LIMITS[m].label} ${st} at ${latest[m].toFixed(DIGITS[m])} (target ${lo}–${hi})`,
        });
      }
    }
  }

  const list = $("alerts");
  list.replaceChildren(
    ...(items.length
      ? items.map((i) => h("li", { "data-kind": i.kind }, i.text))
      : [h("li", { class: "ok" }, "All tanks reporting and in range.")]),
  );

  // Announce only new problems, so screen readers aren't flooded every tick.
  const keys = new Set(items.map((i) => i.key));
  const fresh = items.filter((i) => !lastAlerts.has(i.key));
  if (fresh.length) $("alert-announcer").textContent = fresh.map((i) => i.text).join(". ");
  lastAlerts = keys;
}

// ---------- rejected readings ----------

function renderRejected(rows: Rejected[]) {
  const body = $("rejected-body");
  if (!rows.length) {
    body.replaceChildren(h("tr", {}, h("td", { colspan: 4, class: "muted" }, "None yet.")));
    return;
  }
  body.replaceChildren(
    ...rows.map((r) =>
      h(
        "tr",
        {},
        h("td", { class: "mono" }, timeOf(r.received_at)),
        h("td", {}, r.device_id ?? "unknown"),
        h("td", {}, h("code", {}, r.reason)),
        h("td", { class: "excerpt" }, h("code", {}, r.raw_excerpt ?? "")),
      ),
    ),
  );
}

let rejectedTimer: number | undefined;
function refreshRejectedSoon() {
  clearTimeout(rejectedTimer);
  rejectedTimer = window.setTimeout(() => api.rejected().then((r) => renderRejected(r.rejected)).catch(() => {}), 800);
}

// ---------- data loading ----------

async function loadAll() {
  const { devices, read_only } = await api.devices();
  if (read_only && !readOnly) {
    readOnly = true;
    $("readonly-note").hidden = false;
  }
  const container = $("tanks");
  const histories = await Promise.all(devices.map((d) => api.history(d.id, windowMin)));

  if (tanks.size === 0) container.replaceChildren();
  devices.forEach((row: DeviceRow, i) => {
    const device: Device = {
      id: row.id, name: row.name,
      ph_min: row.ph_min, ph_max: row.ph_max, ec_min: row.ec_min, ec_max: row.ec_max,
      temp_min: row.temp_min, temp_max: row.temp_max,
    };
    const series: Sample[] = (histories[i]?.points ?? []).map((p) => ({ t: Date.parse(p.t), ph: p.ph, ec: p.ec, temp_c: p.temp_c }));
    // The bucketed history may lag the very latest reading; make sure it's last.
    if (row.last_measured_at && row.last_ph !== null && row.last_ec !== null && row.last_temp_c !== null) {
      const t = Date.parse(row.last_measured_at);
      if (!series.length || series[series.length - 1]!.t < t) series.push({ t, ph: row.last_ph, ec: row.last_ec, temp_c: row.last_temp_c });
    }
    const lastAt = row.last_measured_at ? Date.parse(row.last_measured_at) : null;
    let tank = tanks.get(row.id);
    if (!tank) {
      tank = { device, series, lastAt, refs: buildCard(device) };
      tanks.set(row.id, tank);
      container.append(tank.refs.card);
    } else {
      Object.assign(tank, { device, series, lastAt });
    }
    renderTank(tank);
  });
  renderAlerts();
  renderRejected((await api.rejected()).rejected);
}

function onSaved(device: Device) {
  const tank = tanks.get(device.id);
  if (!tank) return;
  tank.device = device;
  renderTank(tank);
  renderAlerts();
  toast(`Saved thresholds for ${device.name}.`);
}

function toast(text: string) {
  const el = $("toast");
  el.textContent = text;
  el.dataset.show = "true";
  window.setTimeout(() => (el.dataset.show = "false"), 3500);
}

// ---------- live stream ----------

function setConn(state: "connecting" | "live" | "reconnecting" | "degraded", text: string) {
  const el = $("conn");
  el.dataset.state = state;
  $("conn-text").textContent = text;
}

let frame = 0;
const dirty = new Set<string>();
function scheduleRender(id: string) {
  dirty.add(id);
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    for (const d of dirty) {
      const t = tanks.get(d);
      if (t) renderTank(t);
    }
    dirty.clear();
    renderAlerts();
  });
}

function connect() {
  const es = new EventSource("/api/stream");
  let hadError = false;

  es.addEventListener("open", () => {
    setConn("live", "Live");
    if (hadError) void loadAll().catch(() => {}); // resync anything missed while away
    hadError = false;
  });
  es.addEventListener("error", () => {
    hadError = true;
    setConn("reconnecting", "Reconnecting…");
  });
  es.addEventListener("status", (e) => {
    const { stream } = JSON.parse((e as MessageEvent).data) as { stream: string };
    if (stream === "down") setConn("degraded", "Live updates paused");
    else setConn("live", "Live");
  });
  es.addEventListener("reading", (e) => {
    const r = JSON.parse((e as MessageEvent).data) as { device_id: string; measured_at: string; ph: number; ec: number; temp_c: number };
    const tank = tanks.get(r.device_id);
    if (!tank) return;
    const t = Date.parse(r.measured_at);
    tank.series.push({ t, ph: r.ph, ec: r.ec, temp_c: r.temp_c });
    const cutoff = Date.now() - windowMin * 60_000;
    while (tank.series.length && tank.series[0]!.t < cutoff) tank.series.shift();
    tank.lastAt = Math.max(tank.lastAt ?? 0, t);
    scheduleRender(r.device_id);
  });
  es.addEventListener("rejected", refreshRejectedSoon);
}

// ---------- start ----------

$<HTMLSelectElement>("window").addEventListener("change", (e) => {
  windowMin = Number((e.target as HTMLSelectElement).value);
  void loadAll().catch(() => toast("Couldn't load history. Try again."));
});

// Freshness and staleness are about time passing, not new data: tick every second.
window.setInterval(() => {
  for (const t of tanks.values()) renderFreshness(t);
  renderAlerts();
}, 1000);

loadAll()
  .catch(() => {
    $("tanks").replaceChildren(h("p", { class: "form-error" }, "Couldn't reach the API. Is the stack running?"));
  })
  .finally(connect);
