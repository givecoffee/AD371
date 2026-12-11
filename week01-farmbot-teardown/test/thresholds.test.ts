import { describe, expect, it } from "vitest";
import { fieldErrors, statusOf, ThresholdUpdate, type Device } from "../src/shared/thresholds.ts";

const valid = { name: "Greenhouse lettuce", ph_min: 5.5, ph_max: 6.5, ec_min: 1.2, ec_max: 2, temp_min: 18, temp_max: 24 };
const errorsFor = (input: unknown) => {
  const r = ThresholdUpdate.safeParse(input);
  return r.success ? {} : fieldErrors(r.error);
};

describe("ThresholdUpdate (shared by form and API)", () => {
  it("accepts valid thresholds and trims the name", () => {
    const r = ThresholdUpdate.parse({ ...valid, name: "  Herbs  " });
    expect(r.name).toBe("Herbs");
  });

  it("requires a name (whitespace doesn't count)", () => {
    expect(errorsFor({ ...valid, name: "   " }).name).toBe("Name is required");
  });

  it("caps the name at 60 characters (the 500-character QA case)", () => {
    expect(errorsFor({ ...valid, name: "x".repeat(500) }).name).toMatch(/60 characters/);
  });

  it("rejects letters and empty fields", () => {
    expect(errorsFor({ ...valid, ph_min: "abc" }).ph_min).toMatch(/must be a number/);
    expect(errorsFor({ ...valid, ec_max: undefined }).ec_max).toMatch(/must be a number/);
  });

  it("rejects values outside physical limits", () => {
    expect(errorsFor({ ...valid, ph_max: 15 }).ph_max).toMatch(/can't be above 14/);
    expect(errorsFor({ ...valid, ph_min: -1 }).ph_min).toMatch(/can't be below 0/);
  });

  it("rejects min ≥ max, reported on the max field", () => {
    expect(errorsFor({ ...valid, ph_min: 6.5, ph_max: 6.5 }).ph_max).toBe("pH max must be greater than min");
    expect(errorsFor({ ...valid, temp_min: 30, temp_max: 20 }).temp_max).toMatch(/greater than min/);
  });

  it("reports min ≥ max even while another field is still invalid", () => {
    const errors = errorsFor({ ...valid, name: "", ec_min: 2, ec_max: 2 });
    expect(errors.name).toBe("Name is required");
    expect(errors.ec_max).toBe("EC max must be greater than min");
  });

  it("rejects unknown fields (no mass assignment of id)", () => {
    expect(ThresholdUpdate.safeParse({ ...valid, id: "tank-z" }).success).toBe(false);
  });
});

describe("statusOf", () => {
  const device: Device = { id: "tank-a", ...valid };
  it("flags low, ok and high against the tank's own thresholds", () => {
    expect(statusOf(device, "ph", 5.2)).toBe("low");
    expect(statusOf(device, "ph", 6.0)).toBe("ok");
    expect(statusOf(device, "ec", 2.4)).toBe("high");
  });
});
