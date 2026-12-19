---
name: ptal-design
description: >-
  Run a tactical PTAL design & ergonomics review (`/ptal-design`). For web apps,
  captures screens and live CSS/DOM before/after pairs; for CLIs and APIs,
  captures terminal/JSON before/after diffs (help text, error copy, exit codes,
  envelopes). Runs fresh advocate/judge debate and serves an interactive HTML report.
---

# PTAL — Tactical Design & Ergonomics Review (`/ptal-design`)

Focus on **tactical, local** improvements:
- **Web (`target.kind: 'web'`)**: spacing, typography, hierarchy, tap targets (≥44×44px on touch), occlusion, contrast, affordance, and copy—with live CSS/DOM before/after PNGs.
- **CLI (`target.kind: 'cli'`)**: `--help` clarity, error messages, actionable next-command hints, exit-code consistency, `-o json` shape, stdout/stderr split, and README-vs-output drift—with `beforeText` / `afterText` terminal diffs.
- **API (`target.kind: 'api'`)**: error envelopes, HTTP status semantics, pagination/filter consistency, header ergonomics, and OpenAPI/docs drift—with `beforeText` / `afterText` JSON diffs.

(For structural flow, IA, command-tree, or API-resource rewrites, use `/ptal-redesign`.)

See [references/rubric.md](./references/rubric.md) for the inspection lenses
(surprise, consistency, ergonomics) and six dimensions.

## Workflow

1. **Read the baseline.** Check `.ptal/by-design.md`, `.ptal/decisions.jsonl`,
   **`.ptal/rejections.md`** (do not re-raise rejected items unless something
   changed), `.ptal/brand-rubric.md`, and optional `.ptal/product-summary.md`
   (do not rebuild it).
2. **Capture current state.**
   - **Web:** Run `npx ptal capture` (or `npx ptal capture --from-shots --run-dir <runDir>`).
   - **CLI / API:** Inspect captured `.transcript.json` / `.trace.json` artifacts
     from the latest run (or run `npx ptal start` and capture `--help`, error
     paths, and sample responses via slot `drive`).
3. **Critique & produce before/after pairs.**
   - **Web:** Apply CSS/DOM tweaks live with `drive inject-css` or `drive patch --css <file> --dom <file>`, capture the after shot on the same route & viewport, and check neighboring viewports for regressions.
   - **CLI / API:** Populate `beforeText` (exact captured output) and `afterText` (proposed improved output/envelope) on each finding in `design-findings.json`.
4. **Advocate & adjudicate.** Dispatch fresh-context
   [ptal-advocate](../ptal-advocate/SKILL.md) and
   [ptal-adjudicate](../ptal-adjudicate/SKILL.md) subagents in plain Markdown.
   Pure taste disputes with no harm evidence default to `defer-human`.
5. **Generate & serve the side-by-side preview.** Write
   `<runDir>/design-review-shots/design-findings.json` (see
   [references/report-format.md](./references/report-format.md)) and run:
   ```bash
   npx ptal report --design --run-dir <runDir> --title "<app> Design Review" --rejections .ptal/rejections.md
   ```
   This renders side-by-side PNGs (with compare slider) or terminal/JSON text
   diffs, with per-change decision + comment box and **Copy feedback**, and
   serves it on `http://127.0.0.1:<port>/`. Stop the harness if running
   (`npx ptal stop`) and share the link and saved HTML path.
