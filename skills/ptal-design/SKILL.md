---
name: ptal-design
description: >-
  Run a tactical PTAL design review (`/ptal-design`). Captures screens across
  viewports, themes, and states, critiques local ergonomics/hierarchy/copy/layout,
  captures live CSS/DOM before/after pairs, runs advocate/judge debate, and
  serves an interactive HTML report on a random port.
---

# PTAL — Tactical Design Review (`/ptal-design`)

Focus on **tactical, local** improvements to existing screens: spacing,
typography, hierarchy, tap targets (≥44×44px on touch), occlusion, contrast,
affordance, and copy. (For structural flow or information-architecture rewrites,
use `/ptal-redesign`.)

See [references/rubric.md](./references/rubric.md) for the inspection lenses
(surprise, consistency, ergonomics) and six dimensions.

## Workflow

1. **Read the baseline.** Check `.ptal/by-design.md`, **`.ptal/rejections.md`**
   (do not re-raise rejected items unless something changed), `.ptal/brand-rubric.md`,
   and optional `.ptal/product-summary.md` (do not rebuild it).
2. **Capture screens.** Run the read-only GET sweep across viewports, themes,
   font scales, and empty/loading/error states (without QA testers):
   ```bash
   npx ptal capture
   ```
   *(If screenshots already exist from a prior run, run `npx ptal capture --from-shots --run-dir <runDir>`. If browser capture is unavailable, state that clearly and inspect the source code directly — never fabricate PNGs.)*
3. **Critique & capture before/after pairs.** Inspect every unique PNG in
   `design-review-shots/` and its `.meta.json` (`layoutAudit`, `viewport`,
   `route`). For each tactical finding:
   - Apply the proposed CSS/DOM tweak live with `drive inject-css` or `drive patch`,
     then capture the after shot with `drive shot` on the same route & viewport.
   - Check neighboring viewports (e.g. `iphone-se`) for regressions.
4. **Advocate & adjudicate.** Dispatch fresh-context
   [ptal-advocate](../ptal-advocate/SKILL.md) and
   [ptal-adjudicate](../ptal-adjudicate/SKILL.md) subagents in plain Markdown.
   Pure taste disputes with no harm evidence default to `defer-human`.
5. **Generate & serve the side-by-side design preview.** Write
   `<runDir>/design-review-shots/design-findings.json` (an array of findings or
   `{ findings: [...] }` with `title`, `tier: "tactical"`, `dimension`, `proposal`,
   `rationale`, `risk`, `before`, `after`, and optional `nodes`/`regressions` — no
   strict ID enforcement) and optional `design-assessment.md`, then run:
   ```bash
   npx ptal report --design --run-dir <runDir> --title "<app> Design Review" --rejections .ptal/rejections.md
   ```
   This writes a unique, non-overwriting HTML file under `/tmp/ptal-reports/`
   (current vs. suggested side by side, optional compare slider, per-change
   decision + comment box, and a top-bar **Copy feedback** button) and serves it
   on `http://127.0.0.1:<port>/`. Stop the harness if running (`npx ptal stop`)
   and share the clickable link and `/tmp/...` report path.
