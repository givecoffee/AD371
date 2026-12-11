// A grouped horizontal bar chart in plain SVG: baseline and optimized for each category.
// Bars carry their own value labels, so the chart reads without relying on colour.

import type { Category } from "./model";

const NS = "http://www.w3.org/2000/svg";
const CATEGORIES: Category[] = ["Compute", "Database", "Network", "Storage"];

function el<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
  text?: string,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (text !== undefined) node.textContent = text;
  return node;
}

const money = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});

export function renderChart(
  host: HTMLElement,
  baseline: Record<Category, number>,
  optimized: Record<Category, number>,
): void {
  const width = Math.max(280, Math.floor(host.clientWidth));
  const labelW = width < 420 ? 0 : 96; // on phones the category name sits above its bars
  const valueW = 64;
  const barH = 16;
  const gap = 4;
  const groupGap = width < 420 ? 34 : 22;
  const top = width < 420 ? 22 : 6;
  const max = Math.max(1, ...CATEGORIES.map((c) => Math.max(baseline[c], optimized[c])));
  const plotW = width - labelW - valueW - 8;
  const groupH = barH * 2 + gap;
  const height = top + CATEGORIES.length * (groupH + groupGap);

  const svg = el("svg", {
    width,
    height,
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    "aria-label": CATEGORIES.map(
      (c) =>
        `${c}: ${money.format(baseline[c] / 100)} baseline, ${money.format(optimized[c] / 100)} optimized`,
    ).join("; "),
  });

  CATEGORIES.forEach((cat, i) => {
    const y = top + i * (groupH + groupGap);
    if (labelW) {
      svg.append(
        el("text", { x: 0, y: y + groupH / 2, class: "cat", "dominant-baseline": "middle" }, cat),
      );
    } else {
      svg.append(el("text", { x: 0, y: y - 7, class: "cat" }, cat));
    }
    const bars: [number, string][] = [
      [baseline[cat], "bar base"],
      [optimized[cat], "bar opt"],
    ];
    bars.forEach(([cents, cls], j) => {
      const by = y + j * (barH + gap);
      const w = Math.max(cents > 0 ? 2 : 0, (cents / max) * plotW);
      svg.append(el("rect", { x: labelW, y: by, width: w, height: barH, rx: 3, class: cls }));
      svg.append(
        el(
          "text",
          { x: labelW + w + 6, y: by + barH / 2, class: "val", "dominant-baseline": "middle" },
          money.format(cents / 100),
        ),
      );
    });
  });

  host.replaceChildren(svg);
}
