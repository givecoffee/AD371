# Week 09 · FinOps cost calculator

A cost model and calculator for a typical three-tier web app on AWS (US East, N. Virginia). It prices every line of the bill from the AWS Price List, lets you switch optimizations on and off, and shows the before and after with unit costs, while refusing changes that would cost availability.

- **Live calculator:** [givecoffee.github.io/AD371/week09-finops/calculator/](https://givecoffee.github.io/AD371/week09-finops/calculator/)
- **Write-up:** [`site/week09-finops/`](../site/week09-finops/index.html)
- **Code:** this folder. Vanilla TypeScript and SVG, built with Vite; no framework, no runtime dependencies, no network calls.

## Architecture and baseline workload

The workload is the brief's sample profile: a web app with **50,000 daily active users** and **15 million API requests a month**, running on:

| Tier       | Baseline                                                                                                    |
| ---------- | ----------------------------------------------------------------------------------------------------------- |
| Compute    | 4 × `t3.xlarge` (4 vCPU, 16 GiB), On-Demand, about 18% average CPU                                          |
| Database   | RDS for PostgreSQL `db.m5.large`, Multi-AZ, 500 GB gp3, 2,000 IOPS                                          |
| Networking | One public NAT Gateway processing 3 TB a month; 2 TB a month of internet egress; 500 GB a month between AZs |
| Storage    | 5 TB of S3 Standard, 500,000 PUTs and 2,000,000 GETs a month                                                |
| Cache      | None                                                                                                        |

```
                 Internet
                    │  2 TB/month egress
            ┌───────▼────────┐
            │ Load balancer  │   (same in both scenarios, so left out of the comparison)
            └───────┬────────┘
     AZ a ──────────┼────────── AZ b         500 GB/month between AZs
   ┌────────────────┴────────────────┐
   │  4 × t3.xlarge web/API servers  │──── NAT Gateway ──▶ Internet + S3
   └────────────────┬────────────────┘      3 TB/month processed
                    │
   ┌────────────────▼────────────────┐
   │ RDS PostgreSQL db.m5.large      │
   │ primary (AZ a) + standby (AZ b) │
   └─────────────────────────────────┘           S3 Standard, 5 TB
```

Three assumptions are mine, because the brief doesn't state them. Each is an input in the calculator:

- **60% of the NAT traffic is to S3** (media uploads and reads from the app servers). That's the share an S3 gateway endpoint can take off the NAT.
- **80% of the internet egress is cacheable media**, and a CDN serves **85%** of those requests from the edge.
- **60% of the stored objects are cold** (not read in 30 days), with **50 GB a month** read back from the cold tier.

### Baseline bill of materials: $1,341.89 a month

| Category | Line item                | How it's priced                                           |       Monthly |
| -------- | ------------------------ | --------------------------------------------------------- | ------------: |
| Compute  | EC2 4 × t3.xlarge        | 4 × $0.1664/hr × 730 hr, On-Demand                        |       $485.89 |
| Compute  | Burst credits            | 18% average is under the t3.xlarge 40% baseline, so none  |         $0.00 |
| Database | RDS db.m5.large Multi-AZ | $0.356/hr × 730 hr, On-Demand                             |       $259.88 |
| Database | gp3 storage, Multi-AZ    | 500 GB × $0.23                                            |       $115.00 |
| Database | gp3 IOPS and throughput  | 2,000 IOPS is inside the 12,000 included at 400 GB and up |         $0.00 |
| Network  | NAT Gateway hours        | 1 × $0.045/hr × 730 hr                                    |        $32.85 |
| Network  | NAT public IPv4 address  | 1 × $0.005/hr × 730 hr                                    |         $3.65 |
| Network  | NAT data processing      | 3,072 GB × $0.045                                         |       $138.24 |
| Network  | Cross-AZ traffic         | 500 GB × $0.01, billed out and in                         |        $10.00 |
| Network  | Internet egress          | 2,048 GB, first 100 GB free, then $0.09/GB                |       $175.32 |
| Storage  | S3 Standard              | 5,120 GB × $0.023                                         |       $117.76 |
| Storage  | S3 PUT requests          | 500,000 × $0.005 per 1,000                                |         $2.50 |
| Storage  | S3 GET requests          | 2,000,000 × $0.0004 per 1,000                             |         $0.80 |
|          | **Total**                |                                                           | **$1,341.89** |

Unit cost: **$0.0268 per daily user** a month and **$0.89 per 10,000 requests**.

The load balancer, Route 53, CloudWatch and backups beyond the free retention are the same before and after, so they're left out of both totals.

## Optimization strategy

The recommended plan turns every lever below on. It brings the bill to **$664.73 a month**, a saving of **$677.16 (50.5%)**. Unit cost falls to $0.0133 per daily user and $0.44 per 10,000 requests. The levers don't overlap, so each row's saving is what that lever alone saves against the baseline, and the rows add up to the total.

| Optimization strategy                                                                 | Trade-off and SLA impact                                                                                                                                                                                                                                                                |      Monthly saving |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------: |
| **Right-size compute to 4 × `t4g.large` (Graviton) on a 1-year Compute Savings Plan** | One-year commitment of about $142 a month. Half the vCPUs: the fleet runs at about 36% average and 48% if one instance is lost, so it stays under the 80% line. Above the t4g burst baseline, so about $14 of credits a month are billed and shown. Needs arm64 images and a test pass. |     $330.25 (24.6%) |
| **Database to `db.m6g.large` on a 1-year reserved instance, still Multi-AZ**          | One-year commitment. Same size and the same standby in a second AZ, so failover is unchanged. Graviton needs a maintenance window to switch.                                                                                                                                            |      $111.18 (8.3%) |
| **CloudFront in front of S3 media**                                                   | Media is cached at the edge for up to the TTL, so a changed file needs a new name or an invalidation. Faster for users far from Virginia. Uses CloudFront's free tier (1 TB and 10 million requests a month).                                                                           |       $95.92 (7.1%) |
| **S3 gateway endpoint**                                                               | None. The endpoint is free and keeps S3 traffic on AWS's network instead of through the NAT. A bucket policy can then require the endpoint.                                                                                                                                             |       $82.94 (6.2%) |
| **S3 lifecycle: objects not read in 30 days to Glacier Instant Retrieval**            | Reads stay in milliseconds but cost $0.03 per GB, and objects removed within 90 days are billed for 90. Worth it only while cold reads stay low; the calculator shows the retrieval line.                                                                                               |       $56.87 (4.2%) |
| **Total, recommended plan**                                                           |                                                                                                                                                                                                                                                                                         | **$677.16 (50.5%)** |

### What the plan doesn't do, on purpose

- **No Spot for the web tier or the database.** Spot capacity can be taken back with two minutes' notice. The app servers are behind a load balancer, but with only four of them a Spot reclaim during a spike breaks the "lose one and stay under 80%" rule. Spot is right for a batch fleet, which this workload doesn't have.
- **No single-AZ database.** The baseline's Multi-AZ standby is the database's availability. Dropping it would save about $187 a month and give up automatic failover, so the calculator has no such switch.
- **No cache tier to shrink the database.** Without the database's CPU and read share, a cache sized to let the database shrink is a guess, and the plan already uses the smallest size of the m6g class. Worth revisiting with real metrics.
- **One NAT Gateway, as in the baseline.** A NAT Gateway lives in one AZ. The calculator can price one per AZ (about $37 a month each) for full AZ independence.

The calculator flags a plan that breaks these rules: one instance, a fleet that would pass 80% CPU after losing one, or average CPU above 70%.

## Run it locally

Needs Node 22.12 or later (the folder's `.nvmrc` pins 26) and pnpm 10.

```bash
cd week09-finops
corepack enable            # or: npm install -g pnpm@10.28.0
pnpm install --frozen-lockfile
pnpm dev                   # http://localhost:5173
pnpm test                  # the model tests
pnpm build                 # writes ../site/week09-finops/calculator/
pnpm preview               # serves that build at http://localhost:4173
```

The build is static files. Any static server works, and GitHub Pages builds and deploys it from `main` (`.github/workflows/pages.yml`), so the built files are never committed.

## How the numbers are calculated

All formulas are in [`src/model.ts`](src/model.ts); every unit price, with where it came from, is in [`src/prices.ts`](src/prices.ts).

- **Hours:** 730 a month, AWS's own convention. **Terabytes:** 1,024 GB.
- **Money is summed in whole cents.** Each line is rounded to the cent once, and totals are sums of cents, so **optimized + savings = baseline** exactly, on every combination of levers. A test checks it.
- **Tiers are cumulative:** internet egress walks 100 GB free, then $0.09, $0.085, $0.07 and $0.05 per GB; CloudFront and S3 Standard work the same way.
- **gp3 on RDS** includes 12,000 IOPS and 500 MiB/s at 400 GB and up, so only the part above that is billed.
- **Burst credits:** the baseline CPU demand (vCPUs × average CPU) is spread over the chosen fleet. Above the instance's burst baseline, unlimited mode bills the surplus vCPU-hours.
- **Savings Plans and reserved instances** use the 1-year, no-upfront hourly rate from the price list, not a percentage off.
- **Inputs are cleaned before they reach the model:** anything that isn't a finite number becomes the minimum, negatives become zero, and each value is capped (for example 10 billion users), so nothing produces NaN or Infinity. Unit costs show "—" when there are no users or requests.

### Where the prices come from

Every price was read from the **AWS Price List Bulk API** offer files for us-east-1, not from memory, a blog or an AI answer. Each one in `prices.ts` names its offer file, the file's version and the usage type it was read from, so it can be checked again.

| Offer file            | Version        | Used for                                                                        |
| --------------------- | -------------- | ------------------------------------------------------------------------------- |
| AmazonEC2             | 20261211174825 | t3 and t4g On-Demand, CPU credits, NAT Gateway hours and data processing        |
| AWSComputeSavingsPlan | 20261211024853 | Compute and EC2 Instance Savings Plan rates, 1 year, no upfront                 |
| AmazonRDS             | 20261210180110 | Multi-AZ PostgreSQL instances, reserved rates, gp3 storage, IOPS and throughput |
| AmazonVPC             | 20261210175546 | Public IPv4 address hours                                                       |
| AWSDataTransfer       | 20261210232859 | Internet egress tiers, cross-AZ transfer                                        |
| AmazonCloudFront      | 20261019150500 | US data out tiers, HTTPS requests, free tier                                    |
| AmazonS3              | 20261210175531 | Standard tiers, Standard-IA, Glacier Instant Retrieval, retrievals, requests    |

Prices change. Before relying on a total, check the line items against the [AWS Pricing Calculator](https://calculator.aws/).

## QA summary

Automated: `pnpm test` runs 34 tests on the model. CI runs them with the format check, type check and build on every pull request (`.github/workflows/week09-ci.yml`).

| Check                                                 | How                                                                                                       | Result                       |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------- |
| **1. Calculation**                                    |                                                                                                           |                              |
| Baseline sums every line                              | Test: each line priced from the price list, total = sum of lines                                          | Pass, $1,341.89              |
| Toggles recalculate live                              | Each control updates totals, chart and table on `input`, no reload                                        | Pass                         |
| Optimized + savings = baseline                        | Test over every single lever and the full plan, in cents                                                  | Pass                         |
| A lever that costs more shows as negative savings     | Test: more instances than baseline                                                                        | Pass                         |
| **2. Boundaries and edge cases**                      |                                                                                                           |                              |
| 0 users, 0 traffic                                    | Unit costs show "—", totals stay finite                                                                   | Pass                         |
| Negative numbers, text, NaN, Infinity, missing values | Test: cleaned to the range, no NaN anywhere                                                               | Pass                         |
| 10,000,000 users; 10 million GB of egress             | Test and browser run: totals finite, layout holds                                                         | Pass                         |
| 0 instances                                           | Clamped to 1; the page warns that the fleet is too small and is a single point of failure                 | Pass                         |
| Reset                                                 | Every control back to the baseline; total $1,341.89                                                       | Pass                         |
| **3. Responsive layout**                              |                                                                                                           |                              |
| Desktop 1920 × 1080                                   | Headless Chromium screenshots at baseline, plan and edge values                                           | Pass, no horizontal overflow |
| Phone 390 × 844                                       | The line-item table becomes stacked rows with labels; controls in one column                              | Pass, no horizontal overflow |
| **4. Console and assets**                             |                                                                                                           |                              |
| Console                                               | Scripted run at both sizes: baseline, full plan, edge values, reset                                       | Pass, 0 messages             |
| Network                                               | Three files: the page, one JS bundle (19 kB) and one CSS file (8 kB); no 404s, no third-party requests    | Pass                         |
| Content Security Policy                               | `default-src 'none'`; only the page's own script and styles                                               | Pass                         |
| **5. Pricing audit**                                  |                                                                                                           |                              |
| Five line items against calculator.aws, us-east-1     | EC2, the Savings Plan, RDS with gp3, the NAT Gateway and S3, priced by hand in the AWS Pricing Calculator | Pass, all five match         |

The 34 tests pass on my PC (Windows, Git Bash) and in CI on every pull request. The layout, console and network rows come from scripted headless Chromium runs during the build. The pricing audit is mine, and its findings are in the AI disclosure below.

## AI disclosure

### How it was built

My FirstFrost documents set the principles this calculator follows: cost is one of my ranked quality attributes (FirstFrost decision log, which also names AWS as the reference architecture beside my self-hosted VPS), and my Design Decisions rule out floating-point numbers for measured values. They don't describe this workload. The workload is the course's sample 50,000-user AWS profile, which was the requirement this week met. Claude (Anthropic, Opus model) did the implementation in Claude Code on branch `feat/76-finops-calculator`, pulled every unit price from the AWS Price List files, ran the tests and the browser checks in its workspace, and opened the pull request. I review what it produces.

Because my documents don't cover the calculator itself, nearly every call in the [Decision log](#decision-log) below is Claude's: it proposed them and I reviewed and kept them. That covers the static TypeScript page, us-east-1, prices from the Price List files with their versions, whole cents for money (in line with my no-floats rule), 1-year no-upfront commitments only, no Spot or single-AZ database, and building in CI. To rebuild this calculator from my documents and these choices, see my [rebuild spec](https://givecoffee.github.io/AD371/rebuild-spec/#week-09). My own review is below.

### What the AI got right, and what I had to correct

I checked the brief's pricing hallucination point myself: five line items priced by hand in the [AWS Pricing Calculator](https://calculator.aws/), US East (N. Virginia), against the rates in `prices.ts`. All five matched, so nothing in the model had to change.

| Line item                                               | Model's rate                                           | AWS Pricing Calculator |
| ------------------------------------------------------- | ------------------------------------------------------ | ---------------------- |
| EC2 t3.xlarge, On-Demand                                | $0.1664 an hour                                        | Match                  |
| EC2 t4g.large, Compute Savings Plan, 1 year, no upfront | $0.0485 an hour (On-Demand $0.0672)                    | Match                  |
| RDS for PostgreSQL db.m5.large, Multi-AZ, with gp3      | $0.356 an hour; $0.23 per GB-month                     | Match                  |
| NAT Gateway                                             | $0.045 an hour; $0.045 per GB processed                | Match                  |
| S3 Standard and Glacier Instant Retrieval               | $0.023 and $0.004 per GB-month; $0.03 per GB retrieved | Match                  |

What the audit taught me is that a price is only comparable when the configuration is the same:

- **Regional NAT Gateway.** The calculator now defaults to a Regional NAT Gateway, which bills its hourly charge in every Availability Zone. With its defaults of three zones and five gateways, the hours alone came to $492.75 a month before any data moved, against $32.85 for the one zonal gateway the model prices. Choosing the standard zonal gateway matched the model exactly.
- **RDS deployment option.** My first RDS estimate came to $0.49 an hour because its configuration wasn't the model's. Set to db.m5.large with a Multi-AZ standby, it matched $0.356.
- **Read the line items, not the summary.** The calculator's NAT estimate showed a total of $0.00 while its own breakdown added up to $32.89.

The other three checklist points (hidden egress and NAT charges, availability safeguards, formula and math) are covered by the unit tests and by Claude's audit below.

### Prompts

**Build**

```text
Act as a senior cloud FinOps engineer and solutions architect. Build an interactive cloud cost calculator for a 50,000-user web application on AWS in us-east-1, as a static TypeScript page deployed to GitHub Pages.

Requirements:
- Price a baseline architecture line by line: an Application Load Balancer, an On-Demand EC2 fleet, RDS for PostgreSQL Multi-AZ with gp3 storage, a NAT Gateway with its data processing and public IPv4 address, S3, internet egress tiers and cross-AZ transfer.
- Take every unit price from the AWS Price List Bulk API offer files, and record each price's offer file, version and usage type so anyone can check it again. No prices from memory.
- Model the optimization levers as toggles: right-sizing to Graviton with burst credits, Compute Savings Plans and RDS reserved instances (1 year, no upfront, from their own price files, never a percentage off), a CDN in front of the origin, an S3 gateway endpoint, and lifecycle rules to a colder storage tier.
- Keep availability: no lever drops Multi-AZ, puts state on Spot or leaves a single instance without a warning, and the trade-offs that were left out on purpose are written down.
- Do all money in whole cents so optimized plus savings always equals the baseline. Clean every input so empty, negative, huge or non-numeric values never produce NaN or Infinity.
- Show the totals, the savings, a chart and the line items, updating live, with unit cost per daily user and per 10,000 requests. Work on desktop and phone, load in three requests with no third-party scripts, and ship a strict Content Security Policy.

Deliverables: the source, unit tests for the model including every lever on its own and adversarial inputs, a CI workflow that runs the format check, type check, tests and build, and a README with the bill of materials, the optimization strategy and how each number is calculated.
```

**Review**

```text
Act as a principal FinOps reviewer auditing a cloud cost model before it is presented. Check at least five line items against the AWS Pricing Calculator in us-east-1 with matching configurations, and report any difference with its cause, such as region, deployment option, NAT Gateway type or an outdated rate. Confirm that NAT Gateway hours, NAT data processing at $0.045 per GB, the public IPv4 charge and cross-AZ transfer in both directions are all billed. Confirm that no optimization removes Multi-AZ, moves the database or the only copy of state to Spot, or leaves a single instance unflagged. Verify that optimized plus savings equals the baseline at every setting, that commitment rates come from the price list, and that no input produces NaN. Report pass or fail for each with evidence.
```

### Claude's audit against my checklist

Claude went through the checklist above after the build, by reading the code and docs; it also ran the page's tests and checked prices against AWS's price files. These are Claude's findings, not mine, until I confirm them. **Open** marks something that isn't fixed yet.

- **Pricing check:** Claude compared 12 line items with AWS's own Price List files for us-east-1, the same files and versions the page cites: S3 Standard's three storage tiers, Standard-IA and Glacier Instant Retrieval storage and retrieval, PUT and GET requests, the four internet egress tiers, cross-AZ transfer, the public IPv4 address, and CloudFront's egress tiers and HTTPS requests. All match. Claude couldn't fetch the EC2, RDS, NAT Gateway and Savings Plans price files in its workspace; I checked those in the AWS Pricing Calculator, above.
- **Hidden egress and NAT tax:** the $0.045 per GB NAT processing fee is billed, with the gateway's hourly charge and its public IPv4 address; cross-AZ traffic is billed on both sides, $0.01 each way. A unit test covers the NAT lines.
- **Availability safeguards:** no lever drops Multi-AZ or puts anything on Spot. An instance count of 1 is allowed, but the page flags it (unit test "flags a single instance"). The single NAT Gateway sits in one AZ; the README says so, and the page can price one per AZ.
- **Formula and math:** savings is worked out as baseline minus optimized, so the two always add up, and the Savings Plan and reserved rates come from their own price files, not a percentage off. Claude ran the 34 unit tests (all pass) and 4,000 extra cases with empty, negative, huge and non-number inputs: no NaN anywhere.
- No problem found.

### Claude's mistakes and fixes

What Claude got wrong or missed while building this, how each one was caught, and the fix. Each row starts with its kind: **Bug**; **Security**, a gap someone could use; **Wrong assumption**, code or a test built on a belief that wasn't true; or **Wrong claim**, something Claude stated as fact that wasn't (a hallucination). This is Claude's record, kept apart from my own review and Claude's audit above.

| #   | What Claude got wrong                                                                                                                                                                                                                       | How it was caught                                                                                                | Fix                                                                                                                                                              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Bug.** At phone width the line-item table (four columns of dollar figures) was wider than the screen, so the page scrolled sideways.                                                                                                      | Claude's QA screenshots at 390 × 844. To see it: DevTools device mode on the table before the fix.               | Under 600 px each row becomes a small card, with each figure labelled. Shipped in [PR #87](https://github.com/givecoffee/AD371/pull/87).                         |
| 2   | **Bug.** The controls column was pinned with its own scroll bar, a second scroll area inside the page.                                                                                                                                      | Claude's first round of QA screenshots.                                                                          | The controls scroll with the page. Shipped in [PR #87](https://github.com/givecoffee/AD371/pull/87).                                                             |
| 3   | **Bug.** The model would have billed the brief's 2,000 provisioned IOPS on 500 GB of gp3. On RDS for PostgreSQL that's inside the 12,000 IOPS included at 400 GB and up, so it costs nothing extra, and billing it overstates the database. | A failing check while building. The "bills gp3 performance only above the included baseline" test covers it now. | The model bills IOPS and throughput only above the included amount (`RDS_GP3` in `prices.ts`). Shipped in [PR #87](https://github.com/givecoffee/AD371/pull/87). |
| 4   | **Bug.** Halving the vCPUs puts the t4g.large fleet at 36% average CPU, above its 30% burst baseline, so unlimited mode bills credits. A plan that ignores credits understates the right-sized fleet by about $14 a month.                  | A failing check while building. To see it: turn on right-sizing and read the "Burst credits" line.               | Credits are a line item, computed from the fleet's surplus vCPU-hours. Shipped in [PR #87](https://github.com/givecoffee/AD371/pull/87).                         |

## Decision log

| Decision                                                       | Why                                                                                                                                  |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| A static TypeScript page, not React or Streamlit               | Nothing on the page needs a server or a framework; static files deploy to the existing GitHub Pages site and load in three requests. |
| AWS, us-east-1                                                 | The brief's sample profile is written for AWS, and us-east-1 is the reference region in AWS's own docs.                              |
| Prices from the Price List files, recorded with their versions | The point of the audit is checkable numbers; a version and usage type let anyone find the same row again.                            |
| Whole cents for money                                          | Floating-point dollars drift; cents make the "optimized + savings = baseline" check exact.                                           |
| 1-year, no-upfront commitments only                            | Three-year terms save more but lock in an architecture this young.                                                                   |
| No Spot, no single-AZ database, no cache tier                  | See "What the plan doesn't do, on purpose" above.                                                                                    |
| Build in CI, never commit the built calculator                 | The deployed files always match a tested commit.                                                                                     |
