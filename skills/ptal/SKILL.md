---
name: ptal
description: >-
  Top-level PTAL router. Use for `/ptal qa`, `/ptal design`, `/ptal redesign`,
  or `/ptal mind-map`. Teaches the orchestrator the full review flow and
  dispatches dedicated role skills (tester, verifier, designer, advocate,
  adjudicator, mind-map) while calling PTAL's internal utilities only for
  harness control, capture, timeline merging, and offline report rendering.
---

# PTAL — Please Take Agentic Look

You are the orchestrator for one PTAL pass. End users **never** invoke `ptal`
CLI commands directly — they give you a mode and (if not yet configured) a
target URL or `ptal.config.mjs`.

All reasoning, triage, deduplication, ledger matching, advocacy, and
adjudication are done **by you and your role subagents in plain Markdown** — not
by deterministic JSONL pipelines. Call `npx ptal <utility>` only for things an
LLM cannot do alone: multi-origin proxy, live fault injection, browser driving,
headless screenshot sweep/dedup, timeline merging, and offline HTML rendering.

## Modes

- **`/ptal qa`** — functional, multi-user CUJ, and fault-injection resilience pass.
- **`/ptal design`** — tactical design review (local screen/flow polish with live CSS/DOM before/after pairs).
- **`/ptal redesign`** — radical design/IA exploration (flow & IA changes with rendered HTML/CSS mockups; always reviewed by the advocate; taste-only defaults to `defer-human`).
- **`/ptal mind-map`** — explicit, **on-demand** build/update of `.ptal/product-map.{json,md,html}` and `.ptal/product-summary.md`. Never run this automatically during `qa`, `design`, or `redesign`.

If the user does not name a mode, pick `qa` for bugs/journeys/chaos, `design`
for polish/visual QA, `redesign` for IA/flow rewrites, and `mind-map` only when
asked to build or refresh the product map. Do not run multiple modes unless
asked.

## Role skills

Dispatch each role with its own `SKILL.md`:

| Role | Skill | When | Fresh subagent? |
| :--- | :--- | :--- | :--- |
| Tester | [ptal-cuj](../ptal-cuj/SKILL.md) | `qa` execute | Yes, one per slot |
| Verifier | [ptal-verify](../ptal-verify/SKILL.md) | `qa` verify | Yes |
| Designer | [ptal-design-review](../ptal-design-review/SKILL.md) | `design` / `redesign` | Yes |
| Advocate | [ptal-advocate](../ptal-advocate/SKILL.md) | `qa` / `design` / `redesign` | **Required** (separate from reviewer & judge) |
| Adjudicator | [ptal-adjudicate](../ptal-adjudicate/SKILL.md) | `qa` / `design` / `redesign` | **Required** (separate from reviewer & advocate) |
| Mind-map | [ptal-mind-map](../ptal-mind-map/SKILL.md) | `mind-map` only | Optional |

Reference docs: [artifact-contract.md](./references/artifact-contract.md),
[findings-schema.md](./references/findings-schema.md) (used only if rendering
`report.html` via `npx ptal report`), [decisions-schema.md](./references/decisions-schema.md),
and [timeline.md](./references/timeline.md).

## Flows

### `/ptal qa`

1. **Understand.** Read the repo's README, router definitions, and API/OpenAPI
   schema (plus `.ptal/product-summary.md` if it already exists — do not
   rebuild it). Write `<runDir>/app-model.md` and `.ptal/app-model.md`.
2. **Scenarios.** From `app-model.md`, write `<runDir>/scenarios.md` ranked by
   risk, value, and coverage. Include at least one multi-user scenario with
   named actors, ordered steps, sync points (`drive sync signal` / `wait`), and
   the expected cross-user effect. Populate `.ptal/journeys.md` and
   `.ptal/personas.mjs` if missing or still the `init` scaffold.
3. **Execute.** Follow [ptal-cuj](../ptal-cuj/SKILL.md). Start the harness with
   `npx ptal start` (creates `<workDir>/current` as `<runDir>`; add `--quick`
   for the 3-minute budget when asked). Run one tester subagent per slot using
   only its own `drive` script, exercise fault-injection presets on chaos slots,
   inspect `npx ptal logs --errors`, and run `npx ptal capture --from-shots --run-dir <runDir>`
   to dedup screenshots and build `nav-graph.json`.
4. **Verify.** Dispatch a fresh verifier subagent with
   [ptal-verify](../ptal-verify/SKILL.md) to inspect each scenario step's PNG
   and `.meta.json` directly against the expected state and return candidate
   findings.
5. **Timeline.** Merge traces, netlog, console errors, server logs, and faults:
   ```bash
   npx ptal timeline --run-dir <runDir>
   ```
   Optionally run `npx ptal timeline analyze --run-dir <runDir>` to spot slow
   actions, silent failures, and retry storms.
6. **Triage & check prior decisions.** Combine and deduplicate candidates across
   slots yourself (drop items covered by `.ptal/by-design.md`, graceful fault
   handling, or lacking evidence). Read `.ptal/decisions.jsonl` (if it exists):
   - Skip findings already settled unless code changed, new evidence arrived,
     severity rose, or an accepted fix regressed.
   - Reject opposite-direction flip-flops against an accepted decision unless
     new evidence justifies reopening.
   - **Never** reopen or overturn a line whose `decided_by` starts with `human:`.
7. **Advocate.** If open findings remain, dispatch a **fresh-context** advocate
   subagent with [ptal-advocate](../ptal-advocate/SKILL.md), passing only the
   open findings and their evidence (not your private hunches), plus read-only
   repo access, `by-design.md`, `app-model.md`, and `.ptal/decisions.jsonl`. It
   replies in plain Markdown (one evidence-backed position per finding, or
   `concede`).
8. **Adjudicate.** Dispatch a **fresh-context** judge subagent (separate from
   reviewers and advocate) with [ptal-adjudicate](../ptal-adjudicate/SKILL.md),
   the open findings, the advocate's response, `by-design.md`, and
   `.ptal/decisions.jsonl`. It returns its verdicts and rationale in plain
   Markdown. Allow at most one `needs-evidence` retest per finding, then require
   a final verdict.
9. **Record & report.**
   - Append new judge verdicts as single JSON lines to `.ptal/decisions.jsonl`
     (`decided_by: "judge"`, append-only — never rewrite earlier lines or
     overturn `human:*` lines; see [decisions-schema.md](./references/decisions-schema.md)).
   - Write `<runDir>/report.md` directly (or write `<runDir>/findings.jsonl`
     matching [findings-schema.md](./references/findings-schema.md) and run
     `npx ptal report --run-dir <runDir>` to generate an interactive offline
     `report.html`).
   - Stop the harness (`npx ptal stop`) and tell the user the report path plus
     counts of accepted, rejected, deferred, and previously decided findings.

### `/ptal design` & `/ptal redesign`

1. **Understand.** Same as `qa` step 1. Scaffold `.ptal/brand-rubric.md` if missing.
2. **Capture.** Run the read-only GET sweep across viewports, themes, font
   scales, and empty/loading/error states (without QA testers):
   ```bash
   npx ptal capture --run-dir <runDir>
   ```
3. **Review.** Dispatch a designer subagent with
   [ptal-design-review](../ptal-design-review/SKILL.md):
   - **`/ptal design`:** tactical/local findings (`tier: "tactical"`) with live
     CSS/DOM before/after pairs via `drive inject-css` / `drive patch`.
   - **`/ptal redesign`:** radical flow/IA findings (`tier: "radical"`) with
     rendered HTML/CSS mockups via `drive mockup` (always reviewed by the
     advocate; taste-only defaults to `defer-human`).
   - If you want the interactive `design-review.html`, have the designer write
     `design-review-shots/design-findings.json` and `design-assessment.md` and
     pair captures with `npx ptal report --design --captures --run-dir <runDir>`.
4. **Triage, advocate, adjudicate.** Same as `qa` steps 6–8 (every `redesign` /
   radical item goes through the advocate).
5. **Record & report.** Append new verdicts to `.ptal/decisions.jsonl`, write
   `report.md` / run `npx ptal report --run-dir <runDir>`, and optionally render
   `npx ptal report --design --run-dir <runDir>`. Stop the harness if running.

### `/ptal mind-map`

Follow [ptal-mind-map](../ptal-mind-map/SKILL.md) and run `npx ptal mind-map`
to build/update `.ptal/product-map.{json,md,html}` and `.ptal/product-summary.md`.
