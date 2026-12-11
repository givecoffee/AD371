// Wires the form to the model. All text goes in through textContent, never innerHTML.

import "./styles.css";
import { renderChart } from "./chart";
import {
  BASELINE_LEVERS,
  BASELINE_WORKLOAD,
  RECOMMENDED_LEVERS,
  compare,
  sanitizeLevers,
  sanitizeWorkload,
  type Comparison,
  type Levers,
  type Workload,
} from "./model";

const form = document.querySelector<HTMLFormElement>("#controls")!;
const $ = (id: string) => document.getElementById(id)!;

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const fine = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 4,
  maximumFractionDigits: 4,
});
const pct = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
const dollars = (cents: number) => money.format(cents / 100);
const signed = (cents: number) =>
  (cents > 0 ? "−" : cents < 0 ? "+" : "") + money.format(Math.abs(cents) / 100);

let workload: Workload = { ...BASELINE_WORKLOAD };
let levers: Levers = { ...BASELINE_LEVERS };

// ---- Form <-> state ----------------------------------------------------------------------------

type Field = HTMLInputElement | HTMLSelectElement;

function fields(): Field[] {
  return Array.from(form.querySelectorAll<Field>("input[name], select[name]"));
}

function readValue(el: Field): unknown {
  if (el instanceof HTMLInputElement) {
    if (el.type === "checkbox") return el.checked;
    if (el.type === "number" || el.type === "range")
      return el.value === "" ? Number.NaN : Number(el.value);
  }
  return el.value;
}

function writeForm(): void {
  for (const el of fields()) {
    const [scope, key] = el.name.startsWith("w.") ? ["w", el.name.slice(2)] : ["l", el.name];
    const value = scope === "w" ? workload[key as keyof Workload] : levers[key as keyof Levers];
    if (el instanceof HTMLInputElement && el.type === "checkbox") el.checked = Boolean(value);
    else el.value = String(value);
  }
  updateOutputs();
}

function readForm(): void {
  const w: Record<string, unknown> = { ...workload };
  const l: Record<string, unknown> = { ...levers };
  for (const el of fields()) {
    if (el.name.startsWith("w.")) w[el.name.slice(2)] = readValue(el);
    else l[el.name] = readValue(el);
  }
  workload = sanitizeWorkload(w);
  levers = sanitizeLevers(l as unknown as Levers);
}

function updateOutputs(): void {
  for (const out of form.querySelectorAll<HTMLOutputElement>("output[data-for]")) {
    const input = form.querySelector<HTMLInputElement>(`[name="${out.dataset.for}"]`);
    if (input) out.value = `${input.value}%`;
  }
  // Controls that only matter when their lever is on.
  const toggle = (name: string, on: boolean) => {
    const el = form.querySelector<Field>(`[name="${name}"]`);
    if (el) el.disabled = !on;
  };
  toggle("cdnHitPercent", levers.cdn);
  toggle("coldTier", levers.lifecycle);
  toggle("coldPercent", levers.lifecycle);
  toggle("coldReadGb", levers.lifecycle);
}

// ---- Rendering ---------------------------------------------------------------------------------

function render(c: Comparison): void {
  $("s-baseline").textContent = dollars(c.baseline.totalCents);
  $("s-optimized").textContent = dollars(c.optimized.totalCents);
  $("s-savings").textContent = dollars(c.savingsCents);
  $("s-savings-sub").textContent =
    c.savingsCents < 0 ? "per month (costs more)" : `${dollars(c.savingsCents * 12)} a year`;
  $("s-share").textContent = pct.format(c.savedShare);
  const holds = c.optimized.totalCents + c.savingsCents === c.baseline.totalCents;
  $("s-check").textContent = holds ? "optimized + savings = baseline ✓" : "totals do not reconcile";

  const unit = (a: number | null, b: number | null) =>
    a === null || b === null ? "—" : `${fine.format(a)} → ${fine.format(b)}`;
  $("u-user").textContent = unit(c.unit.baselinePerUser, c.unit.optimizedPerUser);
  $("u-req").textContent = unit(c.unit.baselinePer10kRequests, c.unit.optimizedPer10kRequests);

  renderItems(c);
  renderHealth(c);
  last = c;
  renderChart($("chart"), c.baseline.byCategory, c.optimized.byCategory);
}

let last: Comparison | null = null;
// The chart is drawn at the container's real width so its labels stay at their real size.
new ResizeObserver(() => {
  if (last) renderChart($("chart"), last.baseline.byCategory, last.optimized.byCategory);
}).observe($("chart"));

function renderItems(c: Comparison): void {
  const tbody = $("items");
  const ids: string[] = [];
  for (const it of [...c.baseline.items, ...c.optimized.items])
    if (!ids.includes(it.id)) ids.push(it.id);
  const rows = ids.map((id) => {
    const b = c.baseline.items.find((i) => i.id === id);
    const o = c.optimized.items.find((i) => i.id === id);
    const tr = document.createElement("tr");
    const th = document.createElement("th");
    th.scope = "row";
    const name = document.createElement("span");
    name.className = "item-name";
    name.textContent = (o ?? b)!.label;
    const tag = document.createElement("span");
    tag.className = "item-cat";
    tag.textContent = (o ?? b)!.category;
    const detail = document.createElement("span");
    detail.className = "item-detail";
    detail.textContent = (o ?? b)!.detail;
    th.append(name, tag, detail);
    const cell = (label: string, text: string, cls = "num") => {
      const td = document.createElement("td");
      td.className = cls;
      td.dataset["label"] = label;
      td.textContent = text;
      return td;
    };
    const bc = b?.cents ?? 0;
    const oc = o?.cents ?? 0;
    const delta = bc - oc;
    tr.append(
      th,
      cell("Baseline", b ? dollars(bc) : "—"),
      cell("Optimized", o ? dollars(oc) : "—"),
      cell(
        "Change",
        delta === 0 ? "" : signed(delta),
        delta > 0 ? "num down" : delta < 0 ? "num up" : "num",
      ),
    );
    return tr;
  });
  tbody.replaceChildren(...rows);
  $("t-base").textContent = dollars(c.baseline.totalCents);
  $("t-opt").textContent = dollars(c.optimized.totalCents);
  $("t-delta").textContent = signed(c.savingsCents);

  const notes = c.optimized.notes.map((n) => {
    const li = document.createElement("li");
    li.textContent = n;
    return li;
  });
  $("notes").replaceChildren(...notes);
}

function renderHealth(c: Comparison): void {
  const h = c.optimized.compute;
  const el = $("compute-health");
  const loss = Number.isFinite(h.utilizationAfterOneLoss)
    ? pct.format(h.utilizationAfterOneLoss)
    : "no survivor";
  const parts = [`Average CPU ${pct.format(h.utilization)}; with one instance lost, ${loss}.`];
  if (h.overBaseline) parts.push("Above the burst baseline, so credits are billed.");
  el.textContent = [...parts, ...h.risks, ...h.info].join(" ");
  el.classList.toggle("warn", h.risks.length > 0);
}

// ---- Events ------------------------------------------------------------------------------------

let queued = false;
function update(): void {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    readForm();
    updateOutputs();
    render(compare(workload, levers));
  });
}

form.addEventListener("input", update);
form.addEventListener("change", update);
form.addEventListener("submit", (e) => e.preventDefault());

// A number field left empty or out of range snaps to the value the model used, on blur.
// Read first: the frame that would have read this edit may not have run yet.
form.addEventListener("focusout", (e) => {
  if (e.target instanceof HTMLInputElement && e.target.type === "number") {
    readForm();
    writeForm();
    render(compare(workload, levers));
  }
});

$("reset").addEventListener("click", () => {
  workload = { ...BASELINE_WORKLOAD };
  levers = { ...BASELINE_LEVERS };
  writeForm();
  render(compare(workload, levers));
});

$("apply-plan").addEventListener("click", () => {
  levers = { ...RECOMMENDED_LEVERS, freeAllowances: levers.freeAllowances };
  writeForm();
  render(compare(workload, levers));
});

writeForm();
render(compare(workload, levers));
