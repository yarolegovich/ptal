---
name: ptal-mind-map
description: >-
  On-demand product mind-map builder (`/ptal-mind-map`). Generates or updates
  .ptal/product-map.{json,md,html} and .ptal/product-summary.md. Never run
  automatically during /ptal, /ptal-design, or /ptal-redesign.
---

# PTAL Product Mind Map

Use this skill **only** when the user explicitly runs `/ptal-mind-map` (or asks
to build/refresh the product mind map). It does **not** run automatically during
`/ptal`, `/ptal-design`, or `/ptal-redesign`.

## Outputs (under `.ptal/`)

| File | Purpose |
| :--- | :--- |
| `product-map.json` | Committed graph: nodes (`feature`, `screen`, `loop`, `mechanic`, `decision`) and edges (`depends-on`, `part-of`, `decided-by`, `affects`). |
| `product-map.md` | Markdown rendering of the map and its edges. |
| `product-map.html` | Self-contained offline product overview: hero stats, interactive concept map (zoom, pan, filter, node inspector), grouped screen map with zoom lightbox, loop ring diagrams, and a decisions/mechanics ledger. |
| `product-summary.md` | Concise get-up-to-speed context read optionally by reviewers, advocates, and judges in future runs. |

## Steps

1. If `.ptal/app-model.md` is missing or clearly stale relative to the repo,
   read the README, router definitions, and API schema and write/update
   `.ptal/app-model.md` first.
2. Run the builder:
   ```bash
   npx ptal mind-map [--run-dir <runDir>]
   ```
   It picks up `.ptal/app-model.md`, `.ptal/decisions.jsonl`, `.ptal/journeys.md`,
   `.ptal/by-design.md`, optional `.ptal/product-questions.json`, and any
   `nav-graph.json` / `findings.jsonl` / `design-findings.json` from the latest
   (or specified) run.
3. Decision nodes reference ledger ids (`D-0001`), not line numbers.
4. Review `.ptal/product-summary.md` for clarity and report the generated file
   paths to the user.
