# Artifact walkthrough

A pass writes run artifacts inside the run directory created by `npx ptal start` (symlinked at `<workDir>/current`) or a temporary run folder chosen by the agent. `/ptal`, `/ptal-e2e`, and `/ptal-design` manage this for you.

| Order | File | Mode | What it contains |
|---|---|---|---|
| 1 | `app-model.md` | qa, design, redesign | Optional notes on what the product is, who it is for, screens, entities, roles, and key states (written by the agent when exploring an unfamiliar repo) |
| 2 | `scenarios.md` | qa | Optional planned journeys ranked by risk, value, and coverage, including multi-user sync when the app has shared state |
| 3 | `findings.jsonl` / `report-input.json` | qa, design | Flexible JSON or JSONL finding records written by the agent (`cujs`, `rechecks`, and `items` with evidence pointers) |
| 4 | `report.md` | qa, design | Optional Markdown summary written by the agent |
| 5 | `report.html` | qa, design | Interactive HTML report rendered under `<tmpdir>/ptal-reports/` (or `--out <file>`) with screenshots, traces, transcripts, and live decisions |

```text
<runDir>/
  app-model.md
  scenarios.md
  findings.jsonl / report-input.json
  report.md
  shots/<slot>/01-settings.png
  traces/<slot>/01-orders.trace.json
  transcripts/<slot>/01-help.transcript.json
  faults.jsonl
  chaos.jsonl
  scenario.log
  design-review-shots/design-findings.json
  design-review-shots/design-assessment.md
  proposals/<slug>.html
<tmpdir>/ptal-reports/
  <slug>-<timestamp>-<rand>.html   # served QA report.html or design-review.html
.ptal/decisions.jsonl              # canonical append-only decision ledger
.ptal/rejections.md                # synced human-readable rejections baseline
.ptal/rounds.md                    # append-only round history table
.ptal/product-book.json            # optional editorial Product Book spec
.ptal/product-map.json
.ptal/product-map.md
.ptal/product-map.html
.ptal/product-summary.md
```

`.ptal/decisions.jsonl` (the canonical append-only decision ledger) and `.ptal/rejections.md` (the synced human-readable rejections baseline) live in the repo outside the run directory and carry across rounds. `.ptal/product-map.json` (plus `product-map.md`, offline `product-map.html`, and `product-summary.md`) is built **on demand only** via `/ptal-mind-map` (`npx ptal mind-map`) — never refreshed automatically during `/ptal`, `/ptal-e2e`, `/ptal-design`, `/ptal-redesign`, or decision appends. For `/ptal-design` (tactical) and `/ptal-redesign` (radical), the agent drives Playwright directly (or captures CLI/API before/after diffs), writes `design-findings.json` and an optional `design-assessment.md`, runs fresh advocate/judge debate, and renders the interactive preview with `npx ptal report --design`.

`npx ptal report` renders an interactive HTML report from `report-input.json` or `findings.jsonl` without overwriting prior reports. The main table sorts and filters by severity, title, what happened, why it matters, fix, risks, and decision. Each row opens onto causal repro steps, embedded screenshots with a lightbox, traces/transcripts, the advocate's case, and the judge's rationale. Selecting **Reject** in a served report (or in `npx ptal ui`) records to both `.ptal/decisions.jsonl` and `.ptal/rejections.md`. The HTML embeds its assets inline with no external images or scripts, so saved reports open offline. The pictures below are an example of a rendered `report.html` (a made-up settings screen, so you can see the shape before your first run). The same page is [samples/report.html](samples/report.html).

![Example report.html: an accepted finding and the screenshot it cites](samples/report-findings.png)

![Example report.html: the audit trail of previously decided, rejected, and deferred items](samples/report-decisions.png)
