# QA run sheet: rootzone (video 4:00–6:00)

Run with DevTools open. Results go in the README's QA table.

**Pre-check** = Claude's headless Chromium run on Dec 9 (automated). **Chrome** and **Firefox** are yours, on the Mac.

## Setup for the run

```sh
sh scripts/up.sh
open http://127.0.0.1:8080
```

To demo a quiet sensor: `docker compose stop sensor-tank-b`, wait 30 s, then `docker compose start sensor-tank-b`.

## Functional

| Check | Pre-check | Chrome | Firefox |
|---|---|---|---|
| Three tank cards load with values and sparklines | ✅ | | |
| Readings update live (every ~2 s) without reload | ✅ | | |
| Status pill shows **Live**; shows **Reconnecting…** if the API is restarted, then recovers | partly (Live only) | | |
| Stopped sensor → card turns amber, "Stale" label, alert appears after 30 s | ✅ | | |
| Out-of-range value → red value **and** "High/Low" text, alert listed | ✅ | | |
| Rejected readings table fills with malformed/spoofed payloads | ✅ | | |
| History window change (15 min → 1 h) reloads the charts | not run | | |

## Threshold form edge cases

| Input | Expected | Pre-check | Chrome | Firefox |
|---|---|---|---|---|
| Empty field | "… must be a number" under the field | ✅ | | |
| Letters (`abc`) | "… must be a number" | ✅ | | |
| min ≥ max | "… max must be greater than min", shown alongside other errors | ✅ | | |
| pH 15 | "pH max can't be above 14" | ✅ | | |
| 500-character name | counter turns red, "Name must be 60 characters or fewer" | ✅ | | |
| Double-click Save | exactly **one** PATCH in the Network tab | ✅ | | |
| Valid save | dialog closes, toast, card title updates, focus returns to the button | ✅ | | |
| Server agrees (`curl` a bad PATCH) | 422 with the same field errors | ✅ (tests) | | |

## UI

| Check | Pre-check | Chrome | Firefox |
|---|---|---|---|
| 1920×1080: nothing clipped or overlapping | ✅ | | |
| Tablet 820×1180 (DevTools device mode): no horizontal scroll | ✅ | | |
| Phone 390×844: no horizontal scroll, cards stack | ✅ | | |
| Dark mode (OS setting) readable | ✅ | | |

## Console and network

| Check | Pre-check | Chrome | Firefox |
|---|---|---|---|
| Zero console errors | ✅ | | |
| Zero 404s (incl. favicon) | ✅ | | |

## Accessibility and performance

| Check | Pre-check | Chrome | Firefox |
|---|---|---|---|
| Every input has a visible label | ✅ | | |
| Tab order: skip link → nav → History → each Edit button → table | ✅ | | |
| Visible focus ring everywhere | ✅ (screenshot) | | |
| Esc closes the dialog, focus returns to the Edit button | partly (Cancel path) | | |
| Lighthouse (Chrome): performance / accessibility scores | not run | | |
