---
name: ptal-design
description: >-
  Run a tactical PTAL design & ergonomics review (`/ptal-design`). For web apps,
  drives Playwright directly to capture screens and live CSS/DOM before/after
  pairs plus narrow-viewport regression checks; for CLIs and APIs, captures
  terminal/JSON before/after diffs. Runs fresh advocate/judge debate and serves
  an interactive side-by-side HTML report.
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
   - **Web:** Boot the app (or attach to a running URL) and drive **Playwright directly** across real authenticated and guest states at desktop (`1440×900`) and mobile (`390×844` and `375×667`) viewports, saving PNGs under `<runDir>/design-review-shots/`. Inspect every screenshot with your own eyes — ignore dev-only overlays (e.g., devtools floating buttons).
   - **CLI / API:** Capture real `--help`, error paths, and representative JSON responses.

3. **Propose & prove with live before/after pairs.**
   - **Web:** For each concrete tactical finding, use Playwright (`page.addStyleTag({ content })` and/or `page.evaluate(...)`) to apply the exact CSS/DOM tweak live on the same route and viewport, save `<id>-before.png` and `<id>-after.png`, and resize to `375×667` (`iphone-se`) to save `<id>-after-se.png` verifying zero clipping/overflow regressions.
   - **CLI / API:** Populate `beforeText` (exact captured output) and `afterText` (proposed improved output/envelope) on each finding.

4. **Advocate & adjudicate.** Dispatch **fresh-context**
   [ptal-advocate](../ptal-advocate/SKILL.md) and
   [ptal-adjudicate](../ptal-adjudicate/SKILL.md) subagents in plain Markdown.
   Pure taste disputes with no harm evidence default to `defer-human`.

5. **Render & serve the side-by-side HTML report.**
   - Write `<runDir>/design-review-shots/design-findings.json` (see [references/report-format.md](./references/report-format.md)) and optional `design-assessment.md`, then run:
     ```bash
     npx ptal report --design --run-dir <runDir> --title "<app> Design Review" --rejections .ptal/rejections.md
     ```
   - Stop any managed servers (`npx ptal stop`) and share the clickable localhost URL and saved HTML path (plus `npx ptal ui` to browse all reports together).
