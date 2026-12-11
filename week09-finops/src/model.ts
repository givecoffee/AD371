// The cost model. Pure functions only: no DOM, no globals, so every formula is unit-tested.
// Money is summed in whole cents (integers), so Optimized + Savings = Baseline holds exactly.

import {
  CLOUDFRONT,
  DB_CLASSES,
  HOURS_PER_MONTH,
  INSTANCES,
  NETWORK,
  RDS_GP3,
  S3,
  type ComputePricing,
  type DbClass,
  type DbPricing,
  type InstanceType,
} from "./prices";

export type Category = "Compute" | "Database" | "Network" | "Storage";
export type S3ColdTier = "standard-ia" | "glacier-ir";

/** The workload, which every scenario shares. */
export interface Workload {
  dailyActiveUsers: number;
  apiRequestsPerMonth: number;
  /** Average CPU across the baseline fleet (4x t3.xlarge), 0-100. Sets the demand to fit. */
  baselineCpuPercent: number;
  natProcessedGb: number;
  /** Share of NAT traffic bound for S3 in the same region, 0-100. */
  natToS3Percent: number;
  internetEgressGb: number;
  /** Share of internet egress that is cacheable media, 0-100. */
  cacheableEgressPercent: number;
  /** App-to-database traffic that crosses an AZ boundary. */
  interAzGb: number;
  s3StoredGb: number;
  s3PutRequests: number;
  s3GetRequests: number;
  dbStorageGb: number;
  dbIops: number;
  dbThroughputMibps: number;
}

/** The levers. The baseline is one setting of these. */
export interface Levers {
  instanceType: InstanceType;
  instanceCount: number;
  computePricing: ComputePricing;
  dbClass: DbClass;
  dbPricing: DbPricing;
  s3GatewayEndpoint: boolean;
  cdn: boolean;
  cdnHitPercent: number;
  lifecycle: boolean;
  /** Share of stored objects older than the transition age, 0-100. */
  coldPercent: number;
  coldTier: S3ColdTier;
  coldReadGb: number;
  natGateways: number;
  freeAllowances: boolean;
}

export interface LineItem {
  id: string;
  category: Category;
  label: string;
  detail: string;
  cents: number;
}

export interface Scenario {
  items: LineItem[];
  totalCents: number;
  byCategory: Record<Category, number>;
  compute: ComputeHealth;
  notes: string[];
}

export interface ComputeHealth {
  /** Average CPU per instance after fitting the baseline demand onto the chosen fleet, 0-1. */
  utilization: number;
  /** The same with one instance lost, 0-1, or Infinity when there is only one. */
  utilizationAfterOneLoss: number;
  /** Above the burst baseline, so unlimited-mode credits are billed. */
  overBaseline: boolean;
  /** Warnings that an SLA-minded reviewer would raise. */
  risks: string[];
  /** Work the change needs that is not a risk to availability. */
  info: string[];
}

export const BASELINE_WORKLOAD: Workload = {
  dailyActiveUsers: 50_000,
  apiRequestsPerMonth: 15_000_000,
  baselineCpuPercent: 18,
  natProcessedGb: 3 * 1024,
  natToS3Percent: 60,
  internetEgressGb: 2 * 1024,
  cacheableEgressPercent: 80,
  interAzGb: 500,
  s3StoredGb: 5 * 1024,
  s3PutRequests: 500_000,
  s3GetRequests: 2_000_000,
  dbStorageGb: 500,
  dbIops: 2000,
  dbThroughputMibps: 125,
};

export const BASELINE_LEVERS: Levers = {
  instanceType: "t3.xlarge",
  instanceCount: 4,
  computePricing: "on-demand",
  dbClass: "db.m5.large",
  dbPricing: "on-demand",
  s3GatewayEndpoint: false,
  cdn: false,
  cdnHitPercent: 85,
  lifecycle: false,
  coldPercent: 60,
  coldTier: "glacier-ir",
  coldReadGb: 50,
  natGateways: 1,
  freeAllowances: true,
};

/** The plan the README recommends: every lever on, availability kept. */
export const RECOMMENDED_LEVERS: Levers = {
  ...BASELINE_LEVERS,
  instanceType: "t4g.large",
  instanceCount: 4,
  computePricing: "compute-sp-1yr",
  dbClass: "db.m6g.large",
  dbPricing: "reserved-1yr",
  s3GatewayEndpoint: true,
  cdn: true,
  lifecycle: true,
};

// ---- Input hygiene ---------------------------------------------------------------------------

export const LIMITS = {
  maxCount: 1000,
  maxGb: 1e9,
  maxRequests: 1e12,
  maxUsers: 1e10,
} as const;

/** Any input becomes a finite number in [min, max]; junk, NaN and negatives become min. */
export function clamp(value: unknown, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

export function sanitizeWorkload(w: Partial<Record<keyof Workload, unknown>>): Workload {
  const b = BASELINE_WORKLOAD;
  const pct = (v: unknown, d: number) => clamp(v ?? d, 0, 100);
  const gb = (v: unknown, d: number) => clamp(v ?? d, 0, LIMITS.maxGb);
  const req = (v: unknown, d: number) => Math.round(clamp(v ?? d, 0, LIMITS.maxRequests));
  return {
    dailyActiveUsers: Math.round(
      clamp(w.dailyActiveUsers ?? b.dailyActiveUsers, 0, LIMITS.maxUsers),
    ),
    apiRequestsPerMonth: req(w.apiRequestsPerMonth, b.apiRequestsPerMonth),
    baselineCpuPercent: pct(w.baselineCpuPercent, b.baselineCpuPercent),
    natProcessedGb: gb(w.natProcessedGb, b.natProcessedGb),
    natToS3Percent: pct(w.natToS3Percent, b.natToS3Percent),
    internetEgressGb: gb(w.internetEgressGb, b.internetEgressGb),
    cacheableEgressPercent: pct(w.cacheableEgressPercent, b.cacheableEgressPercent),
    interAzGb: gb(w.interAzGb, b.interAzGb),
    s3StoredGb: gb(w.s3StoredGb, b.s3StoredGb),
    s3PutRequests: req(w.s3PutRequests, b.s3PutRequests),
    s3GetRequests: req(w.s3GetRequests, b.s3GetRequests),
    dbStorageGb: clamp(
      w.dbStorageGb ?? b.dbStorageGb,
      RDS_GP3.minStorageGiB,
      RDS_GP3.maxStorageGiB,
    ),
    dbIops: clamp(w.dbIops ?? b.dbIops, 0, RDS_GP3.maxIops),
    dbThroughputMibps: clamp(w.dbThroughputMibps ?? b.dbThroughputMibps, 0, RDS_GP3.maxMibps),
  };
}

export function sanitizeLevers(l: Levers): Levers {
  return {
    ...l,
    instanceType: l.instanceType in INSTANCES ? l.instanceType : BASELINE_LEVERS.instanceType,
    instanceCount: Math.round(clamp(l.instanceCount, 1, LIMITS.maxCount)),
    dbClass: l.dbClass in DB_CLASSES ? l.dbClass : BASELINE_LEVERS.dbClass,
    cdnHitPercent: clamp(l.cdnHitPercent, 0, 100),
    coldPercent: clamp(l.coldPercent, 0, 100),
    coldReadGb: clamp(l.coldReadGb, 0, LIMITS.maxGb),
    natGateways: Math.round(clamp(l.natGateways, 1, 6)),
  };
}

// ---- Pricing helpers -------------------------------------------------------------------------

export const toCents = (usd: number): number => Math.round(usd * 100);

/** Cost of `gb` through cumulative tiers ({ upToGb, usd }), in dollars. */
export function tiered(gb: number, tiers: readonly { upToGb: number; usd: number }[]): number {
  let remaining = Math.max(0, gb);
  let floor = 0;
  let usd = 0;
  for (const tier of tiers) {
    if (remaining <= 0) break;
    const band = Math.min(remaining, tier.upToGb - floor);
    usd += band * tier.usd;
    remaining -= band;
    floor = tier.upToGb;
  }
  return usd;
}

/** gp3 IOPS and throughput actually billed: only what is above the included baseline. */
export function rdsGp3Extras(storageGb: number, iops: number, mibps: number) {
  const striped = storageGb >= RDS_GP3.stripeThresholdGiB;
  const base = striped ? RDS_GP3.baselineStriped : RDS_GP3.baselineSmall;
  // Below the stripe threshold performance cannot be raised, so nothing extra is billable.
  const billableIops = striped ? Math.max(0, iops - base.iops) : 0;
  const billableMibps = striped ? Math.max(0, mibps - base.mibps) : 0;
  return { striped, base, billableIops, billableMibps };
}

// ---- Compute fit -----------------------------------------------------------------------------

/** vCPU-equivalents busy on average, measured on the baseline fleet (4x t3.xlarge). */
export function cpuDemand(w: Workload): number {
  const b = INSTANCES[BASELINE_LEVERS.instanceType];
  return BASELINE_LEVERS.instanceCount * b.vcpu * (w.baselineCpuPercent / 100);
}

export function computeHealth(w: Workload, l: Levers): ComputeHealth {
  const spec = INSTANCES[l.instanceType];
  const demand = cpuDemand(w);
  const capacity = l.instanceCount * spec.vcpu;
  // Demand above capacity can't be served at any price; report it and bill at most 100%.
  const utilization = Math.min(1, demand / capacity);
  const utilizationAfterOneLoss =
    l.instanceCount > 1
      ? Math.min(1, demand / ((l.instanceCount - 1) * spec.vcpu))
      : Number.POSITIVE_INFINITY;
  const risks: string[] = [];
  if (demand > capacity)
    risks.push(
      `The fleet is too small: the workload needs about ${fmt(demand)} vCPU and this fleet has ${capacity}.`,
    );
  if (l.instanceCount < 2)
    risks.push("One instance is a single point of failure; keep at least two across two AZs.");
  if (utilizationAfterOneLoss > 0.8 && l.instanceCount >= 2)
    risks.push("Losing one instance would push the rest above 80% CPU.");
  if (utilization > 0.7)
    risks.push("Average CPU above 70% leaves little room for a traffic spike.");
  const info: string[] = [];
  if (spec.arch === "arm64")
    info.push("Graviton (arm64) needs arm64 container images and a test pass.");
  return {
    utilization,
    utilizationAfterOneLoss,
    overBaseline: utilization > spec.baselinePerVcpu,
    risks,
    info,
  };
}

// ---- The scenario ----------------------------------------------------------------------------

export function scenario(workloadIn: Workload, leversIn: Levers): Scenario {
  const w = sanitizeWorkload(workloadIn as unknown as Partial<Record<keyof Workload, unknown>>);
  const l = sanitizeLevers(leversIn);
  const items: LineItem[] = [];
  const notes: string[] = [];
  const add = (id: string, category: Category, label: string, detail: string, usd: number) =>
    items.push({ id, category, label, detail, cents: toCents(usd) });

  // Compute
  const spec = INSTANCES[l.instanceType];
  const rate = spec.hourly[l.computePricing].usd;
  add(
    "ec2",
    "Compute",
    `EC2 ${l.instanceCount}x ${l.instanceType}`,
    `${l.instanceCount} x $${rate}/hr x ${HOURS_PER_MONTH} hr (${pricingLabel(l.computePricing)})`,
    l.instanceCount * rate * HOURS_PER_MONTH,
  );
  const health = computeHealth(w, l);
  const surplusPerVcpu = Math.max(0, health.utilization - spec.baselinePerVcpu);
  const creditHours = surplusPerVcpu * spec.vcpu * HOURS_PER_MONTH * l.instanceCount;
  add(
    "ec2-credits",
    "Compute",
    "Burst credits (unlimited mode)",
    surplusPerVcpu > 0
      ? `${fmt(health.utilization * 100)}% avg vs ${fmt(spec.baselinePerVcpu * 100)}% baseline: ${fmt(creditHours)} vCPU-hr x $${spec.creditPerVcpuHour.usd}`
      : `${fmt(health.utilization * 100)}% avg is under the ${fmt(spec.baselinePerVcpu * 100)}% baseline, so none`,
    creditHours * spec.creditPerVcpuHour.usd,
  );

  // Database
  const db = DB_CLASSES[l.dbClass];
  const dbRate = db.hourlyMultiAz[l.dbPricing].usd;
  add(
    "rds",
    "Database",
    `RDS PostgreSQL ${l.dbClass} Multi-AZ`,
    `$${dbRate}/hr x ${HOURS_PER_MONTH} hr (${l.dbPricing === "on-demand" ? "On-Demand" : "1-yr reserved, no upfront"})`,
    dbRate * HOURS_PER_MONTH,
  );
  add(
    "rds-storage",
    "Database",
    "gp3 storage, Multi-AZ",
    `${fmt(w.dbStorageGb)} GB x $${RDS_GP3.storageMultiAzPerGbMonth.usd}`,
    w.dbStorageGb * RDS_GP3.storageMultiAzPerGbMonth.usd,
  );
  const gp3 = rdsGp3Extras(w.dbStorageGb, w.dbIops, w.dbThroughputMibps);
  add(
    "rds-iops",
    "Database",
    "gp3 IOPS and throughput above baseline",
    gp3.billableIops + gp3.billableMibps > 0
      ? `${fmt(gp3.billableIops)} IOPS x $${RDS_GP3.iopsMultiAzPerMonth.usd} + ${fmt(gp3.billableMibps)} MiB/s x $${RDS_GP3.throughputMultiAzPerMiBpsMonth.usd}`
      : `${fmt(w.dbIops)} IOPS is within the included ${fmt(gp3.base.iops)}`,
    gp3.billableIops * RDS_GP3.iopsMultiAzPerMonth.usd +
      gp3.billableMibps * RDS_GP3.throughputMultiAzPerMiBpsMonth.usd,
  );
  if (!gp3.striped && w.dbIops > gp3.base.iops)
    notes.push(
      `gp3 under ${RDS_GP3.stripeThresholdGiB} GB is fixed at ${gp3.base.iops} IOPS; the extra IOPS can't be provisioned.`,
    );

  // Network
  add(
    "nat-hours",
    "Network",
    `NAT Gateway hours (${l.natGateways})`,
    `${l.natGateways} x $${NETWORK.natHour.usd}/hr x ${HOURS_PER_MONTH} hr`,
    l.natGateways * NETWORK.natHour.usd * HOURS_PER_MONTH,
  );
  add(
    "nat-ipv4",
    "Network",
    "NAT public IPv4 address",
    `${l.natGateways} x $${NETWORK.publicIpv4Hour.usd}/hr x ${HOURS_PER_MONTH} hr`,
    l.natGateways * NETWORK.publicIpv4Hour.usd * HOURS_PER_MONTH,
  );
  const natGb = l.s3GatewayEndpoint
    ? w.natProcessedGb * (1 - w.natToS3Percent / 100)
    : w.natProcessedGb;
  add(
    "nat-gb",
    "Network",
    "NAT Gateway data processing",
    `${fmt(natGb)} GB x $${NETWORK.natPerGb.usd}${l.s3GatewayEndpoint ? " (S3 traffic moved to a free gateway endpoint)" : ""}`,
    natGb * NETWORK.natPerGb.usd,
  );
  add(
    "inter-az",
    "Network",
    "Cross-AZ traffic",
    `${fmt(w.interAzGb)} GB x $${NETWORK.interAzPerGbEachWay.usd} x 2 (billed out and in)`,
    w.interAzGb * NETWORK.interAzPerGbEachWay.usd * 2,
  );

  const cdnGb = l.cdn ? w.internetEgressGb * (w.cacheableEgressPercent / 100) : 0;
  const directGb = w.internetEgressGb - cdnGb;
  const directFree = l.freeAllowances ? NETWORK.internetEgressFreeGb : 0;
  const directBillable = Math.max(0, directGb - directFree);
  add(
    "egress",
    "Network",
    "Internet egress from the region",
    `${fmt(directGb)} GB${directFree ? `, first ${directFree} GB free` : ""}, then $${NETWORK.internetEgressTiers[0]!.usd}/GB tiered`,
    tiered(directBillable, NETWORK.internetEgressTiers),
  );

  const getsAtOrigin = l.cdn ? w.s3GetRequests * (1 - l.cdnHitPercent / 100) : w.s3GetRequests;
  if (l.cdn) {
    const cfFreeGb = l.freeAllowances ? CLOUDFRONT.freeGb : 0;
    const cfBillableGb = Math.max(0, cdnGb - cfFreeGb);
    add(
      "cdn-egress",
      "Network",
      "CloudFront data out (US)",
      `${fmt(cdnGb)} GB${cfFreeGb ? `, first ${fmt(cfFreeGb)} GB free` : ""}, then $${CLOUDFRONT.egressTiers[0]!.usd}/GB tiered; origin fetch free`,
      tiered(cfBillableGb, CLOUDFRONT.egressTiers),
    );
    const cfFreeReq = l.freeAllowances ? CLOUDFRONT.freeRequests : 0;
    const cfBillableReq = Math.max(0, w.s3GetRequests - cfFreeReq);
    add(
      "cdn-requests",
      "Network",
      "CloudFront HTTPS requests",
      `${fmt(w.s3GetRequests)} requests${cfFreeReq ? `, first ${fmt(cfFreeReq)} free` : ""}, then $${usd(CLOUDFRONT.httpsPerRequest.usd * 10_000)} per 10,000`,
      cfBillableReq * CLOUDFRONT.httpsPerRequest.usd,
    );
  }

  // Storage
  const coldGb = l.lifecycle ? w.s3StoredGb * (l.coldPercent / 100) : 0;
  const hotGb = w.s3StoredGb - coldGb;
  add(
    "s3-standard",
    "Storage",
    "S3 Standard storage",
    `${fmt(hotGb)} GB, first 50 TB at $${S3.standardTiers[0]!.usd}`,
    tiered(hotGb, S3.standardTiers),
  );
  if (l.lifecycle) {
    const ia = l.coldTier === "standard-ia";
    const store = ia ? S3.standardIaPerGbMonth : S3.glacierIrPerGbMonth;
    const retrieval = ia ? S3.standardIaRetrievalPerGb : S3.glacierIrRetrievalPerGb;
    const readGb = Math.min(l.coldReadGb, coldGb);
    add(
      "s3-cold",
      "Storage",
      `S3 ${ia ? "Standard-IA" : "Glacier Instant Retrieval"} storage`,
      `${fmt(coldGb)} GB x $${store.usd}`,
      coldGb * store.usd,
    );
    add(
      "s3-retrieval",
      "Storage",
      "Cold-tier retrieval",
      `${fmt(readGb)} GB read back x $${retrieval.usd}`,
      readGb * retrieval.usd,
    );
  }
  add(
    "s3-put",
    "Storage",
    "S3 PUT requests",
    `${fmt(w.s3PutRequests)} x $${usd(S3.putPerRequest.usd * 1000)} per 1,000`,
    w.s3PutRequests * S3.putPerRequest.usd,
  );
  add(
    "s3-get",
    "Storage",
    "S3 GET requests",
    `${fmt(getsAtOrigin)} x $${usd(S3.getPerRequest.usd * 1000)} per 1,000${l.cdn ? ` (${fmt(l.cdnHitPercent)}% served from the edge)` : ""}`,
    getsAtOrigin * S3.getPerRequest.usd,
  );

  const byCategory: Record<Category, number> = { Compute: 0, Database: 0, Network: 0, Storage: 0 };
  let totalCents = 0;
  for (const it of items) {
    byCategory[it.category] += it.cents;
    totalCents += it.cents;
  }
  return { items, totalCents, byCategory, compute: health, notes };
}

export interface Comparison {
  baseline: Scenario;
  optimized: Scenario;
  savingsCents: number;
  /** Savings as a share of baseline, 0-1; 0 when the baseline is $0. */
  savedShare: number;
  unit: {
    baselinePerUser: number | null;
    optimizedPerUser: number | null;
    baselinePer10kRequests: number | null;
    optimizedPer10kRequests: number | null;
  };
}

export function compare(workload: Workload, levers: Levers): Comparison {
  const w = sanitizeWorkload(workload as unknown as Partial<Record<keyof Workload, unknown>>);
  const baseline = scenario(w, { ...BASELINE_LEVERS, freeAllowances: levers.freeAllowances });
  const optimized = scenario(w, levers);
  const savingsCents = baseline.totalCents - optimized.totalCents;
  const per = (cents: number, n: number, scale = 1) => (n > 0 ? (cents / 100 / n) * scale : null);
  return {
    baseline,
    optimized,
    savingsCents,
    savedShare: baseline.totalCents > 0 ? savingsCents / baseline.totalCents : 0,
    unit: {
      baselinePerUser: per(baseline.totalCents, w.dailyActiveUsers),
      optimizedPerUser: per(optimized.totalCents, w.dailyActiveUsers),
      baselinePer10kRequests: per(baseline.totalCents, w.apiRequestsPerMonth, 10_000),
      optimizedPer10kRequests: per(optimized.totalCents, w.apiRequestsPerMonth, 10_000),
    },
  };
}

function pricingLabel(p: ComputePricing): string {
  return p === "on-demand"
    ? "On-Demand"
    : p === "compute-sp-1yr"
      ? "Compute Savings Plan, 1 yr"
      : "EC2 Instance Savings Plan, 1 yr";
}

/** A unit price as people write it: products of float prices print as 0.0004, not 0.00039999999999999996. */
export function usd(n: number): string {
  return String(Number(n.toPrecision(6)));
}

function fmt(n: number): string {
  return Number.isFinite(n) ? n.toLocaleString("en-US", { maximumFractionDigits: 1 }) : "∞";
}
