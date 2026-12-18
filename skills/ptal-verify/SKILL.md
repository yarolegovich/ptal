---
name: ptal-verify
description: >-
  Screenshot verifier role for `/ptal qa`. Run as a fresh subagent after
  execution to inspect each scenario step's PNG screenshot and `.meta.json`
  sidecar directly against the expected state and report candidate findings.
---

# PTAL Screenshot Verifier

This skill is the **verify** phase of [ptal](../ptal/SKILL.md) (`/ptal qa`).
Inspect screenshots directly and report **candidate** findings back to the
orchestrator in plain Markdown. Do not merge, match the decision ledger,
advocate, adjudicate, or edit `.ptal/decisions.jsonl`.

## What to check

Walk each scenario in `<runDir>/scenarios.md` in step order. Open every step's
PNG under `<runDir>/shots/<slot>/` and its matching `.meta.json` sidecar
(`recentNetwork`, `layoutAudit`, `route`, `viewport`, `activeFaultPreset`), and
compare them with what the scenario expects:

- **Content** — text, numbers, and state the user should see (and anything that
  should be absent).
- **Cross-user state** — data that should be visible in this slot because
  another actor wrote it (e.g., an invite, shared cart item, or message).
- **Error states** — raw leaks (`JSON parse crash`, `TypeError`, `SyntaxError`,
  `NaN`, `undefined`, stack traces) or missing user-facing error copy after a
  faulted request.
- **Write reflection** — compare `recentNetwork` JSON response bodies from
  mutations (`POST`/`PUT`/`PATCH`/`DELETE`) with the visible UI (e.g., cart
  count returned `1` while the screen still shows `0`).
- **Layout regressions** — verify `layoutAudit` warnings against the rendered
  PNG (`mid-word-wrap`, `small-tap-target`, `fixed-bar-occlusion`,
  `offscreen-alert`, horizontal overflow).

## Output

Return a concise Markdown list of verified mismatches (include scenario, step,
slot, category, severity `P0`/`P1`/`P2`, observed vs. expected, why it matters,
suggested fix, risk, and exact evidence pointers like `shots/<slot>/<shot>.png`
and netlog ids). Skip steps that match.
