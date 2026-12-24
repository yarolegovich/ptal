---
name: ptal-design
description: >-
  Run a tactical design & ergonomics review (`/ptal-design`). Use when asked to
  critique and polish UI hierarchy, typography, spacing, contrast, mobile
  layout, CLI help/errors, or API ergonomics. For web apps, drives Playwright
  directly to capture screens and live CSS/DOM before/after pairs plus
  narrow-viewport regression checks; for CLIs and APIs, captures terminal/JSON
  before/after diffs. Runs fresh advocate/judge debate and serves an interactive
  side-by-side HTML report.
license: MIT
compatibility: Requires Node.js >= 22 for the bundled report renderer (scripts/ptal.mjs); web targets also use Playwright Chromium.
---

# PTAL — Tactical Design & Ergonomics Review (`/ptal-design`)

Focus on **tactical, local** improvements:
- **Web**: hierarchy, typography, spacing, tap targets, occlusion, contrast, empty/error states, and copy — backed by **live Playwright CSS/DOM before/after PNGs** and neighboring viewport checks (`375×667`).
- **CLI**: `--help` clarity, error copy, actionable next-command hints, exit-code consistency, `--json` shape, stdout/stderr split, and README drift — backed by `beforeText` / `afterText` diffs.
- **API**: error envelopes, HTTP status semantics, pagination/filter ergonomics, and OpenAPI/docs drift — backed by `beforeText` / `afterText` JSON diffs.

(For structural flow, IA, command-tree, or API-resource rewrites, use `/ptal-redesign`.)

See [references/rubric.md](./references/rubric.md) for the inspection lenses (surprise, consistency, ergonomics) and six dimensions.

## Workflow

1. **Read the codebase & baseline first.**
   - Check `.ptal/by-design.md`, `.ptal/decisions.jsonl`, **`.ptal/rejections.md`** (do not re-raise rejected items unless something changed), `.ptal/brand-rubric.md`, and optional `.ptal/product-summary.md` (never rebuild it automatically).
   - Also check the repo's **own UI/design-system docs or tokens** (e.g., Tailwind theme, component library README/`llms-full.txt`, CSS variables) so your proposals respect the product's intentional density and tokens.

2. **Capture live screens & inspect visually.**
   - **Web:** Boot the app (or attach to a running URL) and drive **Playwright directly** across real authenticated and guest states at desktop (`1440×900`) and mobile (`390×844` and `375×667`) viewports, saving PNGs under `<runDir>/design-review-shots/` (prefer gitignored `.ptal/runs/<run-id>/` inside the workspace rather than `/tmp/` so advocate/judge subagents can inspect screenshots without per-file prompts). Inspect every screenshot with your own eyes — ignore dev-only overlays (e.g., devtools floating buttons).
   - **CLI / API:** Capture real `--help`, error paths, and representative JSON responses.

3. **Propose & prove with live before/after pairs.**
   - **Web:** For each concrete tactical finding, use Playwright (`page.addStyleTag({ content })` and/or `page.evaluate(...)`) to apply the exact CSS/DOM tweak live on the same route and viewport, save `<id>-before.png` and `<id>-after.png`, and resize to `375×667` (`iphone-se`) to save `<id>-after-se.png` verifying zero clipping/overflow regressions.
   - **CLI / API:** Populate `beforeText` (exact captured output) and `afterText` (proposed improved output/envelope) on each finding.

4. **Advocate & adjudicate.** Dispatch **fresh-context** advocate and judge subagents following [references/advocate.md](./references/advocate.md) and [references/adjudicate.md](./references/adjudicate.md) in plain Markdown. Pure taste disputes with no harm evidence default to `defer-human`.

5. **Render & serve the side-by-side HTML report.**
   - Write `<runDir>/design-review-shots/design-findings.json` (see [references/report-format.md](./references/report-format.md)) and optional `design-assessment.md`, then run the bundled CLI runner ([scripts/ptal.mjs](./scripts/ptal.mjs)):
     ```bash
     node <skill-dir>/scripts/ptal.mjs report --design --run-dir <runDir> --title "<app> Design Review" --rejections .ptal/rejections.md
     ```
   - Stop any managed servers (`node <skill-dir>/scripts/ptal.mjs stop`) and share the clickable localhost URL and saved HTML path (plus `node <skill-dir>/scripts/ptal.mjs ui` or `npx ptal ui` to browse all reports together).
