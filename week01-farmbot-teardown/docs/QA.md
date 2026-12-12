# QA run sheet: rootzone (video 4:00–6:00)

Run with DevTools open. Results go in the README's QA table.

**Pre-check** = Claude's headless Chromium run (automated). **Chrome** and **Firefox** are my run on my own Windows computer (Git Bash, Docker Desktop). A blank cell wasn't checked on its own in that run.

## Setup for the run

```sh
sh scripts/up.sh
open http://127.0.0.1:8080
```

If port 8080 is taken (Apache from the EDB Postgres installer holds it on my Windows computer), run `API_PORT=8090 sh scripts/up.sh` and open port 8090 instead.

To demo a quiet sensor: `docker compose stop sensor-tank-b`, wait 30 s, then `docker compose start sensor-tank-b`.

## Broker and tests (my run)

| Check | Result |
|---|---|
| `docker compose --profile check run --rm acl-check` | 4/4 PASS |
| `sh scripts/test-integration.sh` under Git Bash | 43/43 pass |
| `npm run typecheck` | clean |

## Functional

| Check | Pre-check | Chrome | Firefox |
|---|---|---|---|
| Three tank cards load with values and sparklines | ✅ | ✅ | ✅ |
| Readings update live (every ~2 s) without reload | ✅ | ✅ | ✅ |
| Status pill shows **Live**; shows **Reconnecting…** if the API is restarted, then recovers | partly (Live only) | | |
| Stopped sensor → card turns amber, "Stale" label, alert appears after 30 s | ✅ | ✅ stopped `sensor-tank-b`, went stale, recovered | ✅ |
| Out-of-range value → red value **and** "High/Low" text, alert listed | ✅ | ✅ "Needs attention" alerts | ✅ |
| Rejected readings table fills with malformed/spoofed payloads | ✅ | ✅ pH 99, missing EC, temperature as a string, broken JSON, `tank-z` spoof, and the ACL check's own test message | ✅ |
| History window change (15 min → 1 h) reloads the charts | not run | | |

## Threshold form edge cases

| Input | Expected | Pre-check | Chrome | Firefox |
|---|---|---|---|---|
| Empty field | "… must be a number" under the field | ✅ | ✅ | ✅ |
| Letters (`abc`) | "… must be a number" | ✅ | ✅ (non-numeric pH) | ✅ |
| min ≥ max | "… max must be greater than min", shown alongside other errors | ✅ | ✅ (EC max below min) | ✅ |
| pH 15 | "pH max can't be above 14" | ✅ | ✅ | ✅ |
| 500-character name | counter turns red, "Name must be 60 characters or fewer" | ✅ | ✅ (name over 60) | ✅ |
| Double-click Save | exactly **one** PATCH in the Network tab | ✅ | | |
| Valid save | dialog closes, toast, card title updates, focus returns to the button | ✅ | | |
| Server agrees (`curl` a bad PATCH) | 422 with the same field errors | ✅ (tests) | | |
| Water temperature outside −5 to 50 °C | refused | | ✅ | ✅ |
| Possible but unrealistic targets (pH 4.5–5, EC 2–5, water 45–50 °C) | open question | | accepted and saved | accepted and saved |

**Note on the last row:** the form only checks physical limits, so a tank can end up with targets no crop would want. I found the Lettuce tank saved with these and reset it to pH 5.5–6.5, EC 1.2–1.8, water 18–22 °C. Recorded only; the limits are unchanged.

## UI

| Check | Pre-check | Chrome | Firefox |
|---|---|---|---|
| 1920×1080: nothing clipped or overlapping | ✅ | ❌ mapping table | ❌ mapping table |
| Tablet 820×1180 (DevTools device mode): no horizontal scroll | ✅ | ❌ mapping table | ❌ mapping table |
| Phone 390×844: no horizontal scroll, cards stack | ✅ | ❌ mapping table (iPhone 14, 393×852) | ❌ mapping table |
| Dark mode (OS setting) readable | ✅ | | |

Reservoirs and Edit thresholds fit at all three sizes. On the "How it maps to FarmBot" page, the "Component by component" table clipped at all three: a hidden sideways scroll with no cue, the first column cut off, the FarmBot column about 1000 px wide at 1920 pushing the rootzone column off-screen, and tall empty rows from a squeezed column. Fixed afterwards (balanced widths with wrapping on wider screens, stacked cards below tablet width); not re-run on my computer yet.

1Password also showed its fill icon in the Tank name field. Fixed afterwards: the field is marked for 1Password to skip.

## Console and network

| Check | Pre-check | Chrome | Firefox |
|---|---|---|---|
| Zero console errors | ✅ | ✅ | ✅ |
| Zero 404s (incl. favicon) | ✅ | ✅ | ✅ |

## Accessibility and performance

| Check | Pre-check | Chrome | Firefox |
|---|---|---|---|
| Every input has a visible label | ✅ | ✅ labels focus their fields | ✅ |
| Tab order: skip link → nav → History → each Edit button → table | ✅ | ✅ | ✅ |
| Visible focus ring everywhere | ✅ (screenshot) | ✅ | ✅ |
| Esc closes the dialog, focus returns to the Edit button | partly (Cancel path) | | |
| Lighthouse (Chrome): performance / accessibility scores | not run | | |
