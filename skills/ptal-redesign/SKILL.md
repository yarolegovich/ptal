---
name: ptal-redesign
description: >-
  Run a radical PTAL redesign review (`/ptal-redesign`). Explores flow and
  information-architecture improvements, builds standalone HTML/CSS mockups,
  debates every proposal through fresh advocate and judge subagents, and serves
  an interactive HTML report on a random port.
---

# PTAL — Radical Redesign Review (`/ptal-redesign`)

Focus on **radical, structural** improvements: multi-screen flows, navigation
and information architecture, mental models, eliminating dead ends, and
simplifying complex tasks. (For local pixel/copy polish, use `/ptal-design`.)

See [rubric.md](../ptal-design/references/rubric.md) for the inspection lenses.

## Workflow

1. **Read the baseline.** Check `.ptal/by-design.md`, **`.ptal/rejections.md`**
   (do not re-raise rejected items unless something changed), `.ptal/brand-rubric.md`,
   and optional `.ptal/product-summary.md` (do not rebuild it).
2. **Understand & capture.** Read the repo (README, routes, screens, API) and
   run `npx ptal capture` (or `npx ptal capture --from-shots --run-dir <runDir>`).
   *(If browser capture is unavailable, state that clearly at the top of the
   report and inspect source directly — never fabricate PNGs.)*
3. **Propose & mock up.** For each radical proposal, state:
   - What is broken or overly complex today, and why it matters
   - The proposed flow/IA change and concrete risks/trade-offs
   - A standalone, polished HTML/CSS mockup under `<runDir>/proposals/<slug>.html`
     (and when the harness is running, render it via `drive mockup`).
   - Use Mermaid diagrams in your notes/write-up when comparing current vs.
     proposed flows.
4. **Advocate & adjudicate (required for every radical item).** Dispatch a
   fresh-context [ptal-advocate](../ptal-advocate/SKILL.md) subagent (passing
   only proposals and evidence — not private hunches) to check whether a
   cheaper fix works or the redesign regresses an existing flow/invariant. Then
   dispatch a separate fresh-context [ptal-adjudicate](../ptal-adjudicate/SKILL.md)
   subagent. Pure taste/framing calls with no harm evidence default to `defer-human`.
5. **Generate & serve the side-by-side design preview.** Write
   `<runDir>/design-review-shots/design-findings.json` (linking each proposal's
   `mockup`, e.g. `proposals/<slug>.html` or a rendered PNG, plus `title`,
   `tier: "radical"`, `proposal`, `rationale`, `risk`, and optional `before`/`nodes`
   — no strict ID enforcement) and optional `design-assessment.md`, then run:
   ```bash
   npx ptal report --design --run-dir <runDir> --title "<app> Redesign" --rejections .ptal/rejections.md
   ```
   This writes a unique, non-overwriting HTML file under your OS temp directory
   (`<tmpdir>/ptal-reports/`, i.e. `os.tmpdir()`, rendering the current screen beside each suggested mockup, with per-change decision + comment box, light/dark mode, and **Copy feedback** button) and serves it on `http://127.0.0.1:<port>/`. Stop the harness if running (`npx ptal stop`) and share the clickable link, saved HTML path, and mockup paths.
