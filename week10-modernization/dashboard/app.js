// Farm stand gateway dashboard. Every call goes to this page's own origin, so the
// gateway decides which service answers and the browser never needs CORS.

const MAX_ROWS = 40;
const SAMPLE_ORDER = { user_id: 1, lines: [{ sku: "SEED-HAB-4", qty: 1 }] };
const GETS = ["/api/users", "/api/orders", "/api/inventory"];

const OWNER_LABEL = {
  legacy: "Legacy monolith",
  modern: "Modern service",
  failed: "Gateway error",
  unknown: "Not checked yet",
};

const $ = (id) => document.getElementById(id);
const els = {
  origin: $("origin"),
  table: $("log-table"),
  body: $("log-body"),
  empty: $("empty"),
  announce: $("announce"),
  meta: $("detail-meta"),
  detail: $("detail-body"),
  watch: $("watch"),
};

/** @type {Array<{id:number,at:Date,method:string,path:string,status:number,owner:string,ms:number,headers:Record<string,string>,body:string}>} */
const entries = [];
const latencies = { legacy: [], modern: [] };
const counts = { legacy: 0, modern: 0, failed: 0 };
let nextId = 1;
let watchTimer;
let inFlight = false;

els.origin.textContent = location.host;

/** Map the gateway's answer to one of three owners. */
function ownerOf(res) {
  const servedBy = res.headers.get("x-served-by") ?? "";
  if (servedBy === "legacy-monolith") return "legacy";
  if (servedBy === "modern-inventory") return "modern";
  if (res.status >= 502 && res.status <= 504) return "failed";
  return "unknown";
}

async function send(method, path, body) {
  const started = performance.now();
  /** @type {RequestInit} */
  const init = { method, headers: { Accept: "application/json" }, cache: "no-store" };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let entry;
  try {
    const res = await fetch(path, init);
    const text = await res.text();
    const ms = performance.now() - started;
    const headers = {};
    for (const name of ["x-served-by", "x-upstream", "x-request-id", "content-type"]) {
      const v = res.headers.get(name);
      if (v) headers[name] = v;
    }
    entry = {
      method,
      path,
      status: res.status,
      owner: ownerOf(res),
      ms,
      headers,
      body: pretty(text),
    };
  } catch (error) {
    // The gateway itself is unreachable: nothing answered at all.
    entry = {
      method,
      path,
      status: 0,
      owner: "failed",
      ms: performance.now() - started,
      headers: {},
      body: `No answer from the gateway (${error instanceof Error ? error.message : "network error"}).`,
    };
  }
  record({ ...entry, id: nextId++, at: new Date() });
  return entry;
}

function pretty(text) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function record(entry) {
  entries.unshift(entry);
  if (entries.length > MAX_ROWS) entries.pop();
  if (entry.owner === "legacy" || entry.owner === "modern") {
    counts[entry.owner] += 1;
    latencies[entry.owner].push(entry.ms);
    if (latencies[entry.owner].length > 200) latencies[entry.owner].shift();
  } else if (entry.owner === "failed") {
    counts.failed += 1;
  }
  if (entry.method === "GET") markRoute(entry.path, entry.owner);
  renderStats();
  renderLog();
  els.announce.textContent = `${entry.method} ${entry.path}: ${entry.status || "no answer"}, ${OWNER_LABEL[entry.owner]}`;
}

function markRoute(path, owner) {
  const item = document.querySelector(`.route-list li[data-path="${path}"] .owner`);
  if (!item) return;
  item.dataset.owner = owner;
  item.textContent = OWNER_LABEL[owner];
}

function median(values) {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function renderStats() {
  for (const side of ["legacy", "modern"]) {
    $(`n-${side}`).textContent = String(counts[side]);
    const m = median(latencies[side]);
    $(`p-${side}`).textContent = m === undefined ? "median —" : `median ${Math.round(m)} ms`;
  }
  $("n-failed").textContent = String(counts.failed);
}

function cell(text, className) {
  const td = document.createElement("td");
  td.textContent = text;
  if (className) td.className = className;
  return td;
}

function renderLog() {
  els.empty.hidden = entries.length > 0;
  els.table.hidden = entries.length === 0;
  const slowest = Math.max(300, ...entries.map((e) => e.ms));
  const rows = entries.map((e) => {
    const tr = document.createElement("tr");
    tr.dataset.owner = e.owner;
    tr.dataset.id = String(e.id);
    tr.tabIndex = 0;
    tr.setAttribute("aria-selected", String(e.id === selectedId));

    tr.append(cell(e.at.toLocaleTimeString([], { hour12: false }), "time"));
    tr.append(cell(`${e.method} ${e.path}`, "req"));
    tr.append(
      cell(e.status ? String(e.status) : "—", e.status >= 400 || !e.status ? "status-bad" : ""),
    );

    const ownerCell = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = "owner";
    badge.dataset.owner = e.owner;
    badge.textContent = OWNER_LABEL[e.owner];
    ownerCell.append(badge);
    tr.append(ownerCell);

    const lat = document.createElement("td");
    lat.className = "lat";
    const wrap = document.createElement("div");
    wrap.className = "latency";
    const bar = document.createElement("div");
    bar.className = "bar";
    const fill = document.createElement("span");
    fill.style.width = `${Math.max(2, (e.ms / slowest) * 100).toFixed(1)}%`;
    bar.append(fill);
    const ms = document.createElement("span");
    ms.className = "ms";
    ms.textContent = `${Math.round(e.ms)} ms`;
    wrap.append(bar, ms);
    lat.append(wrap);
    tr.append(lat);
    return tr;
  });
  els.body.replaceChildren(...rows);
}

let selectedId;
function select(id) {
  const e = entries.find((x) => x.id === id);
  if (!e) return;
  selectedId = id;
  for (const tr of els.body.rows)
    tr.setAttribute("aria-selected", String(tr.dataset.id === String(id)));
  const parts = [
    `${e.method} ${e.path}`,
    e.status ? `status ${e.status}` : "no answer",
    OWNER_LABEL[e.owner],
  ];
  if (e.headers["x-upstream"]) parts.push(`upstream ${e.headers["x-upstream"]}`);
  if (e.headers["x-request-id"]) parts.push(`request id ${e.headers["x-request-id"]}`);
  els.meta.textContent = parts.join(" · ");
  els.detail.textContent = e.body;
}

els.body.addEventListener("click", (ev) => {
  const tr = ev.target instanceof Element ? ev.target.closest("tr") : null;
  if (tr) select(Number(tr.dataset.id));
});
els.body.addEventListener("keydown", (ev) => {
  if (ev.key !== "Enter" && ev.key !== " ") return;
  const tr = ev.target instanceof Element ? ev.target.closest("tr") : null;
  if (!tr) return;
  ev.preventDefault();
  select(Number(tr.dataset.id));
});

for (const btn of document.querySelectorAll("button[data-path]")) {
  btn.addEventListener("click", async () => {
    const entry = await send(
      btn.dataset.method,
      btn.dataset.path,
      btn.dataset.sample ? SAMPLE_ORDER : undefined,
    );
    select(entries.find((x) => x.path === entry.path && x.method === entry.method)?.id);
  });
}

async function runAll() {
  if (inFlight) return;
  inFlight = true;
  try {
    await Promise.all(GETS.map((p) => send("GET", p)));
  } finally {
    inFlight = false;
  }
}

$("run-all").addEventListener("click", runAll);
$("clear").addEventListener("click", () => {
  entries.length = 0;
  latencies.legacy.length = 0;
  latencies.modern.length = 0;
  counts.legacy = counts.modern = counts.failed = 0;
  selectedId = undefined;
  els.meta.textContent = "Select a row to see its headers and body.";
  els.detail.textContent = "";
  renderStats();
  renderLog();
});

els.watch.addEventListener("change", () => {
  clearInterval(watchTimer);
  if (els.watch.checked) {
    runAll();
    watchTimer = setInterval(runAll, 1000);
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden && els.watch.checked) {
    els.watch.checked = false;
    clearInterval(watchTimer);
  }
});
