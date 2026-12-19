# Artifact walkthrough

A pass writes these files inside the run directory created by `npx ptal start` (symlinked at `<workDir>/current`). `/ptal` and `/ptal-design` manage this for you.

| Order | File | Mode | What it contains |
|---|---|---|---|
| 1 | `app-model.md` | qa, design, redesign | Optional notes on what the product is, who it is for, screens, entities, roles, and key states (written by the agent when exploring an unfamiliar repo) |
| 2 | `scenarios.md` | qa | Optional planned journeys ranked by risk, value, and coverage, including multi-user sync when the app has shared state |
| 3 | `findings.jsonl` | qa, design | One JSON object per candidate line (written via `drive note` or by the agent) |
| 4 | `report.md` | qa, design | Optional Markdown summary (written by `ptal report --review` or the agent) |
| 5 | `report.html` | qa, design | Interactive HTML report rendered under `<tmpdir>/ptal-reports/` (or inside the run directory for `--review`), with screenshots and decisions |

```text
<runDir>/
  app-model.md
  scenarios.md
  findings.jsonl
  report.md
  report.html
  shots/<slot>/01-settings.png
  shots/<slot>/01-settings.meta.json
  slots/<slot>/drive
  design-review-shots/nav-graph.json
  design-review-shots/design-findings.json
  design-review-shots/design-assessment.md
  design-review-shots/design-review.html
.ptal/decisions.jsonl          # canonical append-only decision ledger
.ptal/rejections.md            # synced human-readable rejections baseline
.ptal/product-map.json
.ptal/product-map.md
.ptal/product-map.html
.ptal/product-summary.md
```

`.ptal/decisions.jsonl` (the canonical append-only decision ledger) and `.ptal/rejections.md` (the synced human-readable rejections baseline) live in the repo outside the run directory and carry across rounds. `.ptal/product-map.json` (plus `product-map.md`, offline `product-map.html`, and `product-summary.md`) is built **on demand only** via `/ptal-mind-map` (`npx ptal mind-map`) — never refreshed automatically during `/ptal`, `/ptal-design`, `/ptal-redesign`, or decision appends. Each screenshot is a PNG plus a `.meta.json` sidecar (route, viewport, scroll, recent network, layout audit, `prevShot`, and the transition action that opened the screen). `npx ptal capture` performs a read-only GET sweep across viewports, themes, font scales, and fault states, writing `design-review-shots/`, `INDEX.md`, and `nav-graph.json` (`--from-shots` runs dedup + `nav-graph.json` on existing QA screenshots). For `/ptal-design` (tactical) and `/ptal-redesign` (radical), the designer writes `design-findings.json` and a one-page `design-assessment.md`, captures live before/after pairs (`drive inject-css` / `drive patch`) or mockups, validates with `npx ptal report --design --check` and `--captures`, and after adjudication `npx ptal report --design` writes the offline `design-review.html`.

`npx ptal report` writes `report.html` from `findings.jsonl`. The main table sorts and filters by severity, title, what happened, why it matters, fix, risks, and decision. A contested finding has a badge. Each row opens onto the repro steps, a screenshot strip with a lightbox, netlog and log excerpts, the scenario, the advocate's case, and the judge's rationale. Accepted findings stay in that table with their screenshots. Rejected items (with reasons), deferred-to-human items, and previously decided items are separate sections. Filtered-out items are an appendix. The file has no external images or scripts, so it opens offline. The pictures below are an example of that page (a made-up settings screen, so you can see the shape before your first run). The same page is [samples/report.html](samples/report.html).

![Example report.html: an accepted finding and the screenshot it cites](samples/report-findings.png)

![Example report.html: the audit trail of previously decided, rejected, and deferred items](samples/report-decisions.png)
