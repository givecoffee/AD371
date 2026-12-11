import { z } from "zod";
import { LIMITS, METRICS, type Metric } from "./readings.ts";

/**
 * Threshold edits from the dashboard. Imported by the browser form (inline
 * errors) and by the API (the actual enforcement), so the two can't drift.
 */
export const NAME_MAX = 60;

const bound = (m: Metric, side: "min" | "max") =>
  z
    .number({ error: `${LIMITS[m].label} ${side} must be a number` })
    .finite()
    .min(LIMITS[m].min, `${LIMITS[m].label} ${side} can't be below ${LIMITS[m].min}`)
    .max(LIMITS[m].max, `${LIMITS[m].label} ${side} can't be above ${LIMITS[m].max}`);

export const ThresholdUpdate = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, "Name is required")
      .max(NAME_MAX, `Name must be ${NAME_MAX} characters or fewer`),
    ph_min: bound("ph", "min"),
    ph_max: bound("ph", "max"),
    ec_min: bound("ec", "min"),
    ec_max: bound("ec", "max"),
    temp_min: bound("temp_c", "min"),
    temp_max: bound("temp_c", "max"),
  })
  .strict()
  // `when` makes each min < max check run as soon as both of its numbers are
  // valid, even if another field is still wrong, so the form shows every
  // problem at once instead of revealing them one round at a time.
  .refine((t) => t.ph_min < t.ph_max, pairRule("ph_min", "ph_max", "pH"))
  .refine((t) => t.ec_min < t.ec_max, pairRule("ec_min", "ec_max", "EC"))
  .refine((t) => t.temp_min < t.temp_max, pairRule("temp_min", "temp_max", "Water temp"));

function pairRule(lo: string, hi: string, label: string) {
  const ok = (v: unknown, k: string, m: "ph" | "ec" | "temp_c") => {
    const n = (v as Record<string, unknown> | undefined)?.[k];
    return typeof n === "number" && Number.isFinite(n) && n >= LIMITS[m].min && n <= LIMITS[m].max;
  };
  const metric = lo.startsWith("ph") ? "ph" : lo.startsWith("ec") ? "ec" : "temp_c";
  return {
    path: [hi],
    message: `${label} max must be greater than min`,
    when: (payload: { value: unknown }) => ok(payload.value, lo, metric) && ok(payload.value, hi, metric),
  };
}

export type ThresholdUpdate = z.infer<typeof ThresholdUpdate>;

/** Field → first error message. Shape shared by the API response and the form. */
export function fieldErrors(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = String(issue.path[0] ?? "form");
    out[key] ??= issue.message;
  }
  return out;
}

export interface Device {
  id: string;
  name: string;
  ph_min: number;
  ph_max: number;
  ec_min: number;
  ec_max: number;
  temp_min: number;
  temp_max: number;
}

const COLUMN: Record<Metric, readonly [keyof Device, keyof Device]> = {
  ph: ["ph_min", "ph_max"],
  ec: ["ec_min", "ec_max"],
  temp_c: ["temp_min", "temp_max"],
};

export type Status = "ok" | "low" | "high";

export function statusOf(device: Device, metric: Metric, value: number): Status {
  const [lo, hi] = COLUMN[metric];
  if (value < (device[lo] as number)) return "low";
  if (value > (device[hi] as number)) return "high";
  return "ok";
}

export function rangeOf(device: Device, metric: Metric): readonly [number, number] {
  const [lo, hi] = COLUMN[metric];
  return [device[lo] as number, device[hi] as number];
}

export { METRICS };
