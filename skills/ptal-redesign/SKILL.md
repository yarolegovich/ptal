---
name: ptal-redesign
description: >-
  Run a radical PTAL redesign review (`/ptal-redesign`). Explores structural
  flow, IA, command-tree, or API improvements, builds standalone HTML/CSS or
  terminal/spec mockups, debates every proposal through fresh advocate and judge
  subagents, and serves an interactive side-by-side HTML report.
---

# PTAL — Radical Redesign Review (`/ptal-redesign`)

Focus on **radical, structural** improvements: multi-screen flows and IA (web),
command hierarchies and workflow models (CLI), or resource/auth/streaming
ergonomics (API). (For local pixel, copy, or envelope polish, use `/ptal-design`.)

See [rubric.md](../ptal-design/references/rubric.md) for the inspection lenses.

## Workflow

1. **Read the baseline.** Check `.ptal/by-design.md`, `.ptal/decisions.jsonl`,
   **`.ptal/rejections.md`** (do not re-raise rejected items unless something
   changed), `.ptal/brand-rubric.md`, and optional `.ptal/product-summary.md`
   (never rebuild it automatically).
2. **Understand & capture current state.** Read the repo (README, routes/commands/endpoints, design system) and capture current screens directly with Playwright (web) or real terminal/API outputs (CLI/API).
3. **Propose & mock up.** For each radical proposal, state:
   - What is broken or overly complex today, and why it matters
   - The proposed structural change and concrete risks/trade-offs
   - A standalone mockup: self-contained HTML/CSS under `<runDir>/proposals/<slug>.html` for web (or rendered PNG via Playwright), or `beforeText` + `mockupText` (proposed CLI session / API spec diff) for CLI/API.
   - Use Mermaid diagrams in your assessment when comparing current vs. proposed flows.
4. **Advocate & adjudicate (required for every radical item).** Dispatch a
   **fresh-context** [ptal-advocate](../ptal-advocate/SKILL.md) subagent (passing
   only proposals and evidence — not private hunches) to check whether a
   cheaper fix works or the redesign regresses an existing flow/invariant. Then
   dispatch a separate **fresh-context** [ptal-adjudicate](../ptal-adjudicate/SKILL.md)
   subagent. Pure taste/framing calls with no harm evidence default to `defer-human`.
5. **Render & serve the side-by-side preview.** Write
   `<runDir>/design-review-shots/design-findings.json` (linking each proposal's
   `mockup`, e.g. `proposals/<slug>.html` or a rendered PNG, plus `title`,
   `tier: "radical"`, `proposal`, `rationale`, `risk`, and optional `before`)
   and optional `design-assessment.md`, then run:
   ```bash
   npx ptal report --design --run-dir <runDir> --title "<app> Redesign" --rejections .ptal/rejections.md
   ```
   Stop any managed servers (`npx ptal stop`) and share the clickable link, saved HTML path, and mockup paths.
