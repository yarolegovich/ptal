---
name: ptal-mind-map
description: >-
  On-demand editorial Product Book & mind-map builder (`/ptal-mind-map`).
  Authors `.ptal/product-book.json` and generates `.ptal/product-map.{json,md,html}`
  and `.ptal/product-summary.md`. Never run automatically during /ptal,
  /ptal-design, or /ptal-redesign.
---

# PTAL Product Book & Mind Map (`/ptal-mind-map`)

Use this skill **only** when the user explicitly runs `/ptal-mind-map` (or asks
to build/refresh the product book / mind map). It does **not** run automatically
during `/ptal`, `/ptal-design`, or `/ptal-redesign`.

## Outputs (under `.ptal/`)

| File | Purpose |
| :--- | :--- |
| `product-book.json` | Editorial product spec authored from the repo + captures: headline, lede, KPI stats, 4-column concept value-flow, first-run flow strip, grouped surfaces, gap-annotated retention loops, cadence timeline, and plans/pipeline/limits/guardrails. |
| `product-map.json` | Committed graph: nodes (`feature`, `screen`, `loop`, `mechanic`, `decision`), edges (`depends-on`, `part-of`, `decided-by`, `affects`), and embedded `book` spec. |
| `product-map.md` | Markdown rendering of the map and its edges. |
| `product-map.html` | Self-contained offline Product Book HTML: hero stats, 4-column value-flow concept map + interactive node/decision graph, first-run strip + area-grouped surfaces with lightbox, gap-annotated loop rings, return-trigger cadence timeline, and plans/pipeline/limits/guardrails/decisions ledger. |
| `product-summary.md` | Concise get-up-to-speed context read optionally by reviewers, advocates, and judges in future runs. |

## Steps

1. **Understand the product.** Read the README, router/command/API definitions,
   billing/plan checks, rate limits, safety guardrails, `.ptal/by-design.md`,
   `.ptal/journeys.md`, `.ptal/rejections.md`, `.ptal/decisions.jsonl`, and any
   latest run screenshots (`design-review-shots/` or `shots/`) or transcripts.
   Update `.ptal/app-model.md` if missing or clearly stale.
2. **Author `.ptal/product-book.json`.** Write crisp, grounded, editorial
   sections (omit any section that doesn't apply to this product):
   - `headline`, `lede`, and 4–5 concrete product `stats` (`{ value, label }`, e.g., onboarding length, plans, tabs/commands, async jobs, guest-first count).
   - `conceptFlow`: `{ title, columns: [Inputs, Core Engine (with optional rails), Outputs, Daily Use], feedback }` — how value flows in, gets computed, comes out, and loops back.
   - `firstRun`: ordered horizontal entry strip (`{ title, caption, shot, tier, cmd }`).
   - `surfaces`: grouped areas/tabs/command groups (`{ group, subtitle, items: [{ title, caption, shot, tier, badge, route, cmd }] }`).
   - `loops`: core & retention loops (`{ name, tier, when, steps: [string | { t, gap: true }], note }`) — explicitly call out broken or missing steps with `gap: true` and `"Gap: ..."` in `note`.
   - `cadence`: horizontal return-trigger timeline (`[{ when, chips: [{ text, tier, gap }] }]`, e.g. `Day 0`, `Daily`, `Weekly`, `Monthly`, `Seasonal / Event`).
   - `mechanics`: `{ plans: { tiers, rows, footnote }, pipeline: { title, stages, footnote }, invariants: { title, items }, limits: [{ value, label }], neverDoes: { title, items } }`.
3. **Compile the Product Book & mind map:**
   ```bash
   npx ptal mind-map [--run-dir <runDir>]
   ```
   Decision nodes reference ledger ids (`D-0001`), not line numbers.
4. **Verify & share.** Confirm `.ptal/product-map.html` and
   `.ptal/product-summary.md` generated cleanly, review the summary for clarity,
   and report the generated file paths to the user (mention `npx ptal ui` to
   browse the Product Book, Mind Map, and all reports together on localhost).
