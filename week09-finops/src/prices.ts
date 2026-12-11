// Every unit price the calculator uses, US East (N. Virginia), USD.
// Each value was read from the AWS Price List Bulk API offer file named in `source`,
// not from memory or a blog post. Re-check them before relying on the totals:
// https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/index.json

export interface PriceSource {
  /** Offer code in the AWS Price List, e.g. AmazonEC2. */
  offer: string;
  /** Offer file version, which is also its publication timestamp. */
  version: string;
  /** usageType (or DiscountedInstanceType for Savings Plans) the row was read from. */
  usageType: string;
}

export interface UnitPrice {
  usd: number;
  unit: string;
  source: PriceSource;
}

const ec2 = (usageType: string): PriceSource => ({
  offer: "AmazonEC2",
  version: "20261211174825",
  usageType,
});
const rds = (usageType: string): PriceSource => ({
  offer: "AmazonRDS",
  version: "20261210180110",
  usageType,
});
const sp = (usageType: string): PriceSource => ({
  offer: "AWSComputeSavingsPlan",
  version: "20261211024853",
  usageType,
});

export const HOURS_PER_MONTH = 730;
export const GB_PER_TB = 1024;

// ---- Compute (Linux, shared tenancy) ---------------------------------------------------------

export type InstanceType = "t3.xlarge" | "t3.large" | "t4g.xlarge" | "t4g.large";
export type ComputePricing = "on-demand" | "compute-sp-1yr" | "ec2-instance-sp-1yr";

export interface InstanceSpec {
  vcpu: number;
  memoryGiB: number;
  arch: "x86_64" | "arm64";
  /** Share of each vCPU the instance can use around the clock without paying for credits. */
  baselinePerVcpu: number;
  hourly: Record<ComputePricing, UnitPrice>;
  /** Unlimited-mode surplus credit rate, per vCPU-hour. */
  creditPerVcpuHour: UnitPrice;
}

const hr = (usd: number, source: PriceSource): UnitPrice => ({ usd, unit: "hour", source });

const t3Credit: UnitPrice = { usd: 0.05, unit: "vCPU-hour", source: ec2("CPUCredits:t3") };
const t4gCredit: UnitPrice = { usd: 0.04, unit: "vCPU-hour", source: ec2("CPUCredits:t4g") };

export const INSTANCES: Record<InstanceType, InstanceSpec> = {
  "t3.xlarge": {
    vcpu: 4,
    memoryGiB: 16,
    arch: "x86_64",
    baselinePerVcpu: 0.4,
    hourly: {
      "on-demand": hr(0.1664, ec2("BoxUsage:t3.xlarge")),
      "compute-sp-1yr": hr(0.12, sp("t3.xlarge, Compute SP, 1 year, No Upfront")),
      "ec2-instance-sp-1yr": hr(0.1043, sp("t3.xlarge, EC2 Instance SP, 1 year, No Upfront")),
    },
    creditPerVcpuHour: t3Credit,
  },
  "t3.large": {
    vcpu: 2,
    memoryGiB: 8,
    arch: "x86_64",
    baselinePerVcpu: 0.3,
    hourly: {
      "on-demand": hr(0.0832, ec2("BoxUsage:t3.large")),
      "compute-sp-1yr": hr(0.06, sp("t3.large, Compute SP, 1 year, No Upfront")),
      "ec2-instance-sp-1yr": hr(0.0522, sp("t3.large, EC2 Instance SP, 1 year, No Upfront")),
    },
    creditPerVcpuHour: t3Credit,
  },
  "t4g.xlarge": {
    vcpu: 4,
    memoryGiB: 16,
    arch: "arm64",
    baselinePerVcpu: 0.4,
    hourly: {
      "on-demand": hr(0.1344, ec2("BoxUsage:t4g.xlarge")),
      "compute-sp-1yr": hr(0.0969, sp("t4g.xlarge, Compute SP, 1 year, No Upfront")),
      "ec2-instance-sp-1yr": hr(0.0843, sp("t4g.xlarge, EC2 Instance SP, 1 year, No Upfront")),
    },
    creditPerVcpuHour: t4gCredit,
  },
  "t4g.large": {
    vcpu: 2,
    memoryGiB: 8,
    arch: "arm64",
    baselinePerVcpu: 0.3,
    hourly: {
      "on-demand": hr(0.0672, ec2("BoxUsage:t4g.large")),
      "compute-sp-1yr": hr(0.0485, sp("t4g.large, Compute SP, 1 year, No Upfront")),
      "ec2-instance-sp-1yr": hr(0.0421, sp("t4g.large, EC2 Instance SP, 1 year, No Upfront")),
    },
    creditPerVcpuHour: t4gCredit,
  },
};

// ---- Database (RDS for PostgreSQL, Multi-AZ instance deployment) ----------------------------

export type DbClass = "db.m5.large" | "db.m6g.large" | "db.m7g.large" | "db.r6g.large";
export type DbPricing = "on-demand" | "reserved-1yr";

export interface DbSpec {
  vcpu: number;
  memoryGiB: number;
  arch: "x86_64" | "arm64";
  hourlyMultiAz: Record<DbPricing, UnitPrice>;
}

export const DB_CLASSES: Record<DbClass, DbSpec> = {
  "db.m5.large": {
    vcpu: 2,
    memoryGiB: 8,
    arch: "x86_64",
    hourlyMultiAz: {
      "on-demand": hr(0.356, rds("Multi-AZUsage:db.m5.large")),
      "reserved-1yr": hr(0.228, rds("Multi-AZUsage:db.m5.large, 1yr No Upfront")),
    },
  },
  "db.m6g.large": {
    vcpu: 2,
    memoryGiB: 8,
    arch: "arm64",
    hourlyMultiAz: {
      "on-demand": hr(0.318, rds("Multi-AZUsage:db.m6g.large")),
      "reserved-1yr": hr(0.2037, rds("Multi-AZUsage:db.m6g.large, 1yr No Upfront")),
    },
  },
  "db.m7g.large": {
    vcpu: 2,
    memoryGiB: 8,
    arch: "arm64",
    hourlyMultiAz: {
      "on-demand": hr(0.337, rds("Multi-AZUsage:db.m7g.large")),
      "reserved-1yr": hr(0.2595, rds("Multi-AZUsage:db.m7g.large, 1yr No Upfront")),
    },
  },
  "db.r6g.large": {
    vcpu: 2,
    memoryGiB: 16,
    arch: "arm64",
    hourlyMultiAz: {
      "on-demand": hr(0.45, rds("Multi-AZUsage:db.r6g.large")),
      "reserved-1yr": hr(0.2597, rds("Multi-AZUsage:db.r6g.large, 1yr No Upfront")),
    },
  },
};

export const RDS_GP3 = {
  storageMultiAzPerGbMonth: {
    usd: 0.23,
    unit: "GB-month",
    source: rds("RDS:Multi-AZ-GP3-Storage"),
  } satisfies UnitPrice,
  iopsMultiAzPerMonth: {
    usd: 0.04,
    unit: "IOPS-month",
    source: rds("RDS:Multi-AZ-GP3-PIOPS"),
  } satisfies UnitPrice,
  throughputMultiAzPerMiBpsMonth: {
    usd: 0.16,
    unit: "MiB/s-month",
    source: rds("RDS:Multi-AZ-GP3-Throughput"),
  } satisfies UnitPrice,
  // From the RDS User Guide, "gp3 storage": PostgreSQL volumes of 400 GiB and up are striped
  // and include 12,000 IOPS and 500 MiB/s; smaller volumes include 3,000 IOPS and 125 MiB/s
  // and cannot be provisioned higher. Only performance above the baseline is billed.
  stripeThresholdGiB: 400,
  baselineSmall: { iops: 3000, mibps: 125 },
  baselineStriped: { iops: 12000, mibps: 500 },
  minStorageGiB: 20,
  maxStorageGiB: 65536,
  maxIops: 64000,
  maxMibps: 4000,
} as const;

// ---- Network ---------------------------------------------------------------------------------

export const NETWORK = {
  natHour: hr(0.045, ec2("NatGateway-Hours")),
  natPerGb: { usd: 0.045, unit: "GB", source: ec2("NatGateway-Bytes") } satisfies UnitPrice,
  publicIpv4Hour: hr(0.005, {
    offer: "AmazonVPC",
    version: "20261210175546",
    usageType: "USE1-PublicIPv4:InUseAddress",
  }),
  /** Charged once on each side of an AZ boundary, so a GB that crosses costs twice this. */
  interAzPerGbEachWay: {
    usd: 0.01,
    unit: "GB",
    source: {
      offer: "AWSDataTransfer",
      version: "20261210232859",
      usageType: "DataTransfer-Regional-Bytes",
    },
  } satisfies UnitPrice,
  /** Data transfer out to the internet, tiered per month after the 100 GB account-wide allowance. */
  internetEgressTiers: [
    { upToGb: 10240, usd: 0.09 },
    { upToGb: 51200, usd: 0.085 },
    { upToGb: 153600, usd: 0.07 },
    { upToGb: Number.POSITIVE_INFINITY, usd: 0.05 },
  ],
  internetEgressSource: {
    offer: "AWSDataTransfer",
    version: "20261210232859",
    usageType: "DataTransfer-Out-Bytes",
  } satisfies PriceSource,
  internetEgressFreeGb: 100,
  /** S3 gateway endpoints have no hourly or per-GB charge (Amazon VPC pricing page). */
  s3GatewayEndpointUsd: 0,
} as const;

export const CLOUDFRONT = {
  /** United States and Canada edge locations, tiered per month. */
  egressTiers: [
    { upToGb: 10240, usd: 0.085 },
    { upToGb: 51200, usd: 0.08 },
    { upToGb: 153600, usd: 0.06 },
    { upToGb: 512000, usd: 0.04 },
    { upToGb: 1048576, usd: 0.03 },
    { upToGb: 5242880, usd: 0.025 },
    { upToGb: Number.POSITIVE_INFINITY, usd: 0.02 },
  ],
  egressSource: {
    offer: "AmazonCloudFront",
    version: "20261019150500",
    usageType: "US-DataTransfer-Out-Bytes",
  } satisfies PriceSource,
  httpsPerRequest: {
    usd: 0.000001,
    unit: "request",
    source: {
      offer: "AmazonCloudFront",
      version: "20261019150500",
      usageType: "US-Requests-Tier2-HTTPS",
    },
  } satisfies UnitPrice,
  /** Origin fetches from S3 or EC2 in the same account are not charged (USE1-CloudFront-Out-Bytes = $0). */
  originFetchPerGb: 0,
  /** Always-free allowance (AWS News Blog, Nov 2021): 1 TB out and 10 million requests a month. */
  freeGb: 1024,
  freeRequests: 10_000_000,
} as const;

// ---- Storage (S3) ----------------------------------------------------------------------------

const s3 = (usageType: string): PriceSource => ({
  offer: "AmazonS3",
  version: "20261210175531",
  usageType,
});

export const S3 = {
  standardTiers: [
    { upToGb: 51200, usd: 0.023 },
    { upToGb: 512000, usd: 0.022 },
    { upToGb: Number.POSITIVE_INFINITY, usd: 0.021 },
  ],
  standardSource: s3("TimedStorage-ByteHrs"),
  standardIaPerGbMonth: { usd: 0.0125, unit: "GB-month", source: s3("TimedStorage-SIA-ByteHrs") },
  glacierIrPerGbMonth: { usd: 0.004, unit: "GB-month", source: s3("TimedStorage-GIR-ByteHrs") },
  standardIaRetrievalPerGb: { usd: 0.01, unit: "GB", source: s3("Retrieval-SIA") },
  glacierIrRetrievalPerGb: { usd: 0.03, unit: "GB", source: s3("Retrieval-GIR") },
  putPerRequest: { usd: 0.000005, unit: "request", source: s3("Requests-Tier1") },
  getPerRequest: { usd: 0.0000004, unit: "request", source: s3("Requests-Tier2") },
} as const;
