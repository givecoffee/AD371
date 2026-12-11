import { s } from "./dom.ts";

export interface Point {
  t: number; // epoch ms
  v: number;
}

const W = 240;
const H = 52;
const PAD = 4;

/**
 * Hand-built SVG sparkline: the line, the tank's acceptable band behind it, and
 * a dot on the latest value. No chart library: ~60 lines, no dependencies.
 */
export function sparkline(
  svg: SVGSVGElement,
  points: Point[],
  band: readonly [number, number],
  windowMs: number,
  now = Date.now(),
) {
  svg.replaceChildren();
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("preserveAspectRatio", "none");

  const values = points.map((p) => p.v);
  let lo = Math.min(band[0], ...values);
  let hi = Math.max(band[1], ...values);
  const span = hi - lo || 1;
  lo -= span * 0.12;
  hi += span * 0.12;

  const x = (t: number) => PAD + ((t - (now - windowMs)) / windowMs) * (W - PAD * 2);
  const y = (v: number) => H - PAD - ((v - lo) / (hi - lo)) * (H - PAD * 2);

  svg.append(
    s("rect", {
      class: "band",
      x: 0,
      width: W,
      y: y(band[1]),
      height: Math.max(1, y(band[0]) - y(band[1])),
    }),
  );

  if (points.length === 0) return;
  const d = points.map((p) => `${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
  svg.append(s("polyline", { class: "line", points: d, "vector-effect": "non-scaling-stroke" }));
  const last = points[points.length - 1]!;
  svg.append(s("circle", { class: "last", cx: x(last.t), cy: y(last.v), r: 2.6, "vector-effect": "non-scaling-stroke" }));
}
