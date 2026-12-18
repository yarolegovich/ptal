# Artifact walkthrough

A pass writes these files, in order. `npx ptal workflow open` prints the run directory. Pass that path to `npx ptal start --run-dir <runDir>` so the harness and the report share one folder. `/ptal qa` and `/ptal design` do this for you.

| Order | File | Mode | What it contains |
|---|---|---|---|
| 1 | `app-model.md` | qa, design, redesign | What the product is, who it is for, the screens, entities, roles, permissions, and key states (written by the agent from the repo) |
| 2 | `scenarios.md` | qa | Critical journeys ranked by risk, value, and coverage, including one case where two actors interact (written by the agent from `app-model.md`) |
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

`.ptal/decisions.jsonl` is not inside the run directory. It lives in the repo and is still there for the next round. `.ptal/product-map.json` (plus `product-map.md`, offline `product-map.html`, and `product-summary.md`) is built **on demand only** via `/ptal mind-map` (`npx ptal mind-map`) — never refreshed automatically during `qa`, `design`, `redesign`, or decision appends. Each screenshot is a PNG plus a `.meta.json` sidecar (route, viewport, scroll, recent network, layout audit, `prevShot`, and the transition action that opened the screen). `npx ptal capture` performs a read-only GET sweep across viewports, themes, font scales, and fault states, writing `design-review-shots/`, `INDEX.md`, and `nav-graph.json` (`--from-shots` runs dedup + `nav-graph.json` on existing QA screenshots). For `/ptal design` (tactical) and `/ptal redesign` (radical), the designer writes `design-findings.json` and a one-page `design-assessment.md`, captures live before/after pairs (`drive inject-css` / `drive patch`) or mockups (`drive mockup`), validates with `npx ptal report --design --check` and `--captures`, and after adjudication `npx ptal report --design` writes the offline `design-review.html`.

`npx ptal report` writes `report.html` from `findings.jsonl`. The main table sorts and filters by severity, title, what happened, why it matters, fix, risks, and decision. A contested finding has a badge. Each row opens onto the repro steps, a screenshot strip with a lightbox, netlog and log excerpts, the scenario, the advocate's case, and the judge's rationale. Accepted findings stay in that table with their screenshots. Rejected items (with reasons), deferred-to-human items, and previously decided items are separate sections. Filtered-out items are an appendix. The file has no external images or scripts, so it opens offline. The pictures below are an example of that page (a made-up settings screen, so you can see the shape before your first run). The same page is [samples/report.html](samples/report.html).

![Example report.html: an accepted finding and the screenshot it cites](samples/report-findings.png)

![Example report.html: the audit trail of previously decided, rejected, and deferred items](samples/report-decisions.png)
