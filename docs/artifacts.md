# Artifact walkthrough

A pass writes these files, in order. `npx ptal workflow open` prints the run directory. Pass that path to `npx ptal start --run-dir <runDir>` so the harness and the report share one folder. `/ptal qa` and `/ptal design` do this for you.

| Order | File | Mode | What it contains |
|---|---|---|---|
| 1 | `app-model.md` | qa, design | What the product is, who it is for, the screens, entities, roles, permissions, and key states. `ptal discover` writes it from a read-only crawl |
| 2 | `scenarios.md` | qa | Critical journeys ranked by risk, value, and coverage, including one case where two actors interact. `ptal scenarios` writes it from the app model |
| 3 | `findings.jsonl` | qa, design | One JSON object per candidate line. Later phases update this file in place |
| 4 | `timeline.jsonl` | qa | Time-ordered driver actions, requests, console errors, server log, faults, and finding ids. `ptal timeline analyze` appends candidate UX findings |
| 5 | `report.md` | qa, design | Accepted findings in the body, and an audit trail for everything else |
| 6 | `report.html` | qa, design | The same report as one file you can open offline, with the screenshots in the page |

```text
<runDir>/
  app-model.md
  scenarios.md
  findings.jsonl
  timeline.jsonl
  report.md
  report.html
  shots/<slot>/01-settings.png
  shots/<slot>/01-settings.meta.json
  slots/<slot>/drive
  slots/<slot>/trace.jsonl
  design-review-shots/nav-graph.json
  design-review-shots/design-findings.json
  design-review-shots/design-assessment.md
  design-review-shots/design-review.html
.ptal/decisions.jsonl
.ptal/product-map.json
.ptal/product-map.md
.ptal/product-map.html
.ptal/product-summary.md
```

`.ptal/decisions.jsonl` is not inside the run directory. It lives in the repo and is still there for the next round. `.ptal/product-map.json` is the product mind map beside that ledger: features, screens, loops, mechanics, and decision ids. `ptal product-map` also writes `product-map.md`, an offline `product-map.html` (zoom, filter, and select a node), and `product-summary.md` for a newcomer, a reviewer, the solution advocate, and the judge. Discover seeds it from `app-model.md`. The navigation graph and each new ledger line refresh it. Each screenshot is a PNG plus a `.meta.json` sidecar (route, viewport, scroll, recent network, layout audit, `prevShot`, and the transition action that opened the screen). A design pass also runs `npx ptal dedup`, which writes `design-review-shots/` and `INDEX.md` inside the run directory. `npx ptal graph` deduplicates first, then writes `design-review-shots/nav-graph.json`: one node per unique screen, edges labelled with the transition action and its frequency, plus entry points and dead ends. `npx ptal capture` does that sweep without QA testers: it crawls or replays scenarios across viewports, light and dark, and font scales, captures empty, loading, and error states with the fault presets, then writes the same deduplicated bundle and `nav-graph.json`. `npx ptal design-review` reads that graph and writes `design-findings.json` plus a one-page `design-assessment.md`. Each finding has `tier` (`tactical` or `radical`) and `direction`. Radical items go through the solution advocate. A taste-only dispute defaults to `defer-human`. `drive inject-css` or `drive patch` applies a tactical CSS or DOM change on the live page, and `drive shot` writes the after screenshot with the same route and viewport. `drive viewport` or `open` while that patch is still applied shows the fix on another viewport or screen. `drive mockup` renders a radical HTML/CSS mockup to a screenshot. `npx ptal design-review --captures` checks that every tactical finding has that before/after pair and every radical finding has a mockup. After adjudication, `npx ptal design-review --html` writes `design-review-shots/design-review.html`. That page opens offline. The assessment is at the top, the navigation graph is clickable, and choosing a screen shows its findings. A tactical fix compares before and after with a slider or side by side. A radical redesign shows the rendered mockup. The advocate's counter-case screenshots sit next to those views. Filters cover tier, dimension, and verdict.

`npx ptal report` writes `report.html` from `findings.jsonl`. The main table sorts and filters by severity, title, what happened, why it matters, fix, risks, and decision. A contested finding has a badge. Each row opens onto the repro steps, a screenshot strip with a lightbox, netlog and log excerpts, the scenario, the advocate's case, and the judge's rationale. Accepted findings stay in that table with their screenshots. Rejected items (with reasons), deferred-to-human items, and previously decided items are separate sections. Filtered-out items are an appendix. The file has no external images or scripts, so it opens offline. The pictures below are an example of that page (a made-up settings screen, so you can see the shape before your first run). The same page is [samples/report.html](samples/report.html).

![Example report.html: an accepted finding and the screenshot it cites](samples/report-findings.png)

![Example report.html: the audit trail of previously decided, rejected, and deferred items](samples/report-decisions.png)
