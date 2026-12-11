import { describe, expect, it } from "vitest";
import {
  BASELINE_LEVERS,
  BASELINE_WORKLOAD,
  RECOMMENDED_LEVERS,
  clamp,
  compare,
  computeHealth,
  rdsGp3Extras,
  scenario,
  tiered,
  type Levers,
  type Workload,
} from "../src/model";
import { NETWORK } from "../src/prices";

const item = (s: ReturnType<typeof scenario>, id: string) =>
  s.items.find((i) => i.id === id)?.cents;

describe("baseline bill of materials (brief's sample profile, us-east-1)", () => {
  const base = scenario(BASELINE_WORKLOAD, BASELINE_LEVERS);

  it("prices each line from the price list", () => {
    expect(item(base, "ec2")).toBe(48589); // 4 x 0.1664 x 730 = 485.888
    expect(item(base, "ec2-credits")).toBe(0); // 18% < 40% baseline
    expect(item(base, "rds")).toBe(25988); // 0.356 x 730
    expect(item(base, "rds-storage")).toBe(11500); // 500 x 0.23
    expect(item(base, "rds-iops")).toBe(0); // 2000 IOPS is inside the 12,000 included at >= 400 GB
    expect(item(base, "nat-hours")).toBe(3285); // 0.045 x 730
    expect(item(base, "nat-ipv4")).toBe(365); // 0.005 x 730
    expect(item(base, "nat-gb")).toBe(13824); // 3072 x 0.045
    expect(item(base, "inter-az")).toBe(1000); // 500 x 0.01 x 2
    expect(item(base, "egress")).toBe(17532); // (2048 - 100) x 0.09
    expect(item(base, "s3-standard")).toBe(11776); // 5120 x 0.023
    expect(item(base, "s3-put")).toBe(250);
    expect(item(base, "s3-get")).toBe(80);
  });

  it("sums every line into the total", () => {
    const sum = base.items.reduce((s, i) => s + i.cents, 0);
    expect(base.totalCents).toBe(sum);
    expect(base.totalCents).toBe(134189);
  });

  it("charges the NAT twice over when there is no gateway endpoint: hours, address and every GB", () => {
    const network = base.byCategory.Network;
    expect(network).toBe(3285 + 365 + 13824 + 1000 + 17532);
  });
});

describe("recommended plan", () => {
  const c = compare(BASELINE_WORKLOAD, RECOMMENDED_LEVERS);

  it("keeps Optimized + Savings = Baseline exactly", () => {
    expect(c.optimized.totalCents + c.savingsCents).toBe(c.baseline.totalCents);
  });

  it("saves money without dropping below two instances or Multi-AZ", () => {
    expect(c.savingsCents).toBeGreaterThan(0);
    expect(RECOMMENDED_LEVERS.instanceCount).toBeGreaterThanOrEqual(2);
    expect(c.optimized.items.find((i) => i.id === "rds")?.label).toContain("Multi-AZ");
  });

  it("bills burst credits once the smaller fleet runs above its baseline", () => {
    // 2.88 busy vCPU over 4 x 2 vCPU = 36% per vCPU; t4g.large baseline is 30%.
    // 0.06 x 2 vCPU x 730 hr x 4 = 350.4 vCPU-hr x $0.04 = $14.016
    expect(item(c.optimized, "ec2-credits")).toBe(1402);
  });

  it("moves S3 traffic off the NAT and media egress to CloudFront", () => {
    expect(item(c.optimized, "nat-gb")).toBe(Math.round(3072 * 0.4 * 0.045 * 100));
    // 80% of 2048 GB = 1638.4 GB at the edge, first 1024 free, rest at $0.085
    expect(item(c.optimized, "cdn-egress")).toBe(Math.round((1638.4 - 1024) * 0.085 * 100));
    expect(item(c.optimized, "cdn-requests")).toBe(0); // 2M under the 10M free requests
  });

  it("reports unit economics per user and per 10,000 requests", () => {
    expect(c.unit.baselinePerUser).toBeCloseTo(1341.89 / 50_000, 6);
    expect(c.unit.baselinePer10kRequests).toBeCloseTo((1341.89 / 15_000_000) * 10_000, 6);
    expect(c.unit.optimizedPerUser!).toBeLessThan(c.unit.baselinePerUser!);
  });
});

describe("every single lever keeps the invariant", () => {
  const variants: Partial<Levers>[] = [
    { computePricing: "compute-sp-1yr" },
    { computePricing: "ec2-instance-sp-1yr" },
    { instanceType: "t3.large" },
    { instanceType: "t4g.xlarge", instanceCount: 2 },
    { dbClass: "db.m6g.large" },
    { dbPricing: "reserved-1yr" },
    { dbClass: "db.r6g.large" },
    { s3GatewayEndpoint: true },
    { cdn: true },
    { cdn: true, cdnHitPercent: 0 },
    { lifecycle: true, coldTier: "standard-ia" },
    { lifecycle: true, coldPercent: 100, coldReadGb: 1e9 },
    { natGateways: 2 },
    { freeAllowances: false },
  ];
  for (const v of variants) {
    it(JSON.stringify(v), () => {
      const c = compare(BASELINE_WORKLOAD, { ...BASELINE_LEVERS, ...v });
      expect(c.optimized.totalCents + c.savingsCents).toBe(c.baseline.totalCents);
      for (const i of c.optimized.items) expect(Number.isInteger(i.cents)).toBe(true);
    });
  }

  it("shows a lever that costs more as negative savings, not a clamp", () => {
    const c = compare(BASELINE_WORKLOAD, { ...BASELINE_LEVERS, natGateways: 2 });
    expect(c.savingsCents).toBe(-(3285 + 365));
  });
});

describe("edge-case inputs never produce NaN", () => {
  const extreme: Record<string, Partial<Record<keyof Workload, unknown>>> = {
    zero: Object.fromEntries(Object.keys(BASELINE_WORKLOAD).map((k) => [k, 0])),
    negative: Object.fromEntries(Object.keys(BASELINE_WORKLOAD).map((k) => [k, -500])),
    huge: {
      ...BASELINE_WORKLOAD,
      dailyActiveUsers: 10_000_000,
      apiRequestsPerMonth: 1e12,
      internetEgressGb: 1e9,
    },
    junk: {
      dailyActiveUsers: "abc",
      natProcessedGb: Number.NaN,
      s3StoredGb: Infinity,
      dbIops: undefined,
    },
  };
  for (const [name, w] of Object.entries(extreme)) {
    it(name, () => {
      for (const levers of [BASELINE_LEVERS, RECOMMENDED_LEVERS]) {
        const c = compare(w as unknown as Workload, levers);
        const nums = [c.baseline.totalCents, c.optimized.totalCents, c.savingsCents, c.savedShare];
        for (const n of nums) expect(Number.isFinite(n)).toBe(true);
        for (const u of Object.values(c.unit)) expect(u === null || Number.isFinite(u)).toBe(true);
        expect(c.optimized.totalCents).toBeGreaterThanOrEqual(0);
      }
    });
  }

  it("returns null unit costs instead of dividing by zero", () => {
    const c = compare(
      { ...BASELINE_WORKLOAD, dailyActiveUsers: 0, apiRequestsPerMonth: 0 },
      BASELINE_LEVERS,
    );
    expect(c.unit.baselinePerUser).toBeNull();
    expect(c.unit.baselinePer10kRequests).toBeNull();
    expect(c.savedShare).toBe(0);
  });

  it("clamps junk to the range", () => {
    expect(clamp("x", 0, 10)).toBe(0);
    expect(clamp(-3, 0, 10)).toBe(0);
    expect(clamp(99, 0, 10)).toBe(10);
    expect(clamp(Infinity, 0, 10)).toBe(0);
  });
});

describe("pricing helpers", () => {
  it("walks egress tiers in order", () => {
    expect(tiered(0, NETWORK.internetEgressTiers)).toBe(0);
    expect(tiered(10240, NETWORK.internetEgressTiers)).toBeCloseTo(921.6, 6);
    expect(tiered(10240 + 1000, NETWORK.internetEgressTiers)).toBeCloseTo(921.6 + 85, 6);
  });

  it("bills gp3 performance only above the included baseline", () => {
    expect(rdsGp3Extras(500, 2000, 125).billableIops).toBe(0);
    expect(rdsGp3Extras(500, 15000, 600)).toMatchObject({ billableIops: 3000, billableMibps: 100 });
    expect(rdsGp3Extras(200, 9000, 400)).toMatchObject({
      striped: false,
      billableIops: 0,
      billableMibps: 0,
    });
  });

  it("flags a single instance and a fleet that can't absorb a loss", () => {
    const one = computeHealth(BASELINE_WORKLOAD, { ...BASELINE_LEVERS, instanceCount: 1 });
    expect(one.risks.join(" ")).toMatch(/single point of failure/);
    const tight = computeHealth(
      { ...BASELINE_WORKLOAD, baselineCpuPercent: 40 },
      { ...BASELINE_LEVERS, instanceType: "t3.large", instanceCount: 2 },
    );
    expect(tight.risks.join(" ")).toMatch(/above 80%/);
  });
});

describe("line-item detail text", () => {
  it("prints unit prices without float noise", () => {
    const c = compare(BASELINE_WORKLOAD, RECOMMENDED_LEVERS);
    const text = c.optimized.items.map((i) => i.detail).join("\n");
    expect(text).toContain("$0.0004 per 1,000");
    expect(text).not.toMatch(/\d{8,}/);
  });
});

describe("compute fit", () => {
  it("never reports more than 100% CPU and says when the fleet is too small", () => {
    const h = computeHealth(
      { ...BASELINE_WORKLOAD, baselineCpuPercent: 100 },
      { ...BASELINE_LEVERS, instanceType: "t4g.large", instanceCount: 1 },
    );
    expect(h.utilization).toBe(1);
    expect(h.risks.join(" ")).toMatch(/too small/);
  });
});
