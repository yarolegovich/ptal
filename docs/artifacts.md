# Artifact walkthrough

Run artifacts live inside the directory created by `npx ptal start` (symlinked at `<workDir>/current`) or a temporary run folder managed by the skill. Persistent decisions and product knowledge live in `.ptal/` inside your repo.

## Run outputs

| Order | File | Modes | Contents |
| :--- | :--- | :--- | :--- |
| 1 | `app-model.md` | qa, design, redesign | Screens, entities, roles, permissions, and key states |
| 2 | `scenarios.md` | qa | Ranked journeys and multi-actor sync points |
| 3 | `findings.jsonl` / `report-input.json` | qa, design | Verified findings, CUJs, rechecks, and evidence pointers |
| 4 | `report.md` | qa, design | Optional Markdown summary |
| 5 | `report.html` | qa, design | Self-contained interactive HTML report under `<tmpdir>/ptal-reports/` |

## Directory layout

```text
<runDir>/
  app-model.md
  scenarios.md
  findings.jsonl / report-input.json
  report.md
  shots/<slot>/01-settings.png
  traces/<slot>/01-orders.trace.json
  transcripts/<slot>/01-help.transcript.json
  faults.jsonl · chaos.jsonl · scenario.log
  design-review-shots/design-findings.json
  design-review-shots/design-assessment.md
  proposals/<slug>.html

<tmpdir>/ptal-reports/
  <slug>-<timestamp>-<rand>.html   # served QA report or design-review preview

.ptal/
  decisions.jsonl                  # canonical append-only decision ledger
  rejections.md                    # synced human-readable rejections baseline
  rounds.md                        # append-only round history table
  product-book.json                # optional Product Book source (on-demand)
  product-map.{json,md,html}       # compiled by /ptal-mind-map only
  product-summary.md               # concise map for advocate and judge
```

## Offline HTML reports

`npx ptal report` (and `--design` for before/after previews) renders a unique file with all assets embedded inline — no external images or scripts required. When served locally (or opened inside `npx ptal ui`), selecting **Reject** appends to both `.ptal/decisions.jsonl` and `.ptal/rejections.md`.

Example output ([samples/report.html](samples/report.html)):

![Example report.html: an accepted finding and the screenshot it cites](samples/report-findings.png)

![Example report.html: the audit trail of previously decided, rejected, and deferred items](samples/report-decisions.png)
