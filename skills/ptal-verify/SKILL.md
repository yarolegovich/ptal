---
name: ptal-verify
description: >-
  Evidence verifier role for `/ptal` (QA). Run as a fresh subagent after
  execution to inspect captured PNGs + .meta.json (web), HTTP .trace.json +
  server logs (api), or CLI .transcript.json + exit codes (cli) against
  expected behavior and report verified candidate findings.
---

# PTAL Evidence Verifier

This skill is the **verify** phase of [ptal](../ptal/SKILL.md) (`/ptal`).
Inspect captured artifacts directly and report **candidate** findings back to
the orchestrator in plain Markdown. Do not advocate or adjudicate.

## What to check

Check `manifest.json` (`kind`) and inspect the corresponding run artifacts:

- **`web` (`shots/<slot>/*.png` + `*.meta.json`)**:
  - Content, cross-user state, error states (raw leaks like `TypeError`/`NaN`/`undefined`), write reflection (`recentNetwork` vs visible UI), and `layoutAudit` warnings (`mid-word-wrap`, `small-tap-target`, `fixed-bar-occlusion`, `offscreen-alert`, horizontal overflow).
- **`api` (`traces/<slot>/*.trace.json` + `server.log` + `faults.jsonl`)**:
  - Status codes, response schema & error envelopes, idempotency under `race`, cross-user authorization isolation, header/token leaks, and recovery after injected faults (`X-PTAL-Fault`) or `chaos.jsonl` restarts.
- **`cli` (`transcripts/<slot>/*.transcript.json` + `bg-*.log` + `chaos.jsonl`)**:
  - Exit codes (`0` on success, non-zero on failure), stdout vs stderr separation, helpful error copy and next-command hints, docs-vs-output accuracy, concurrent `race` corruption, `Ctrl-C`/signal cleanup, and unexpected `fs-diff` side effects.

## Output

Return a concise Markdown list of verified mismatches (include scenario/lane,
slot, category, severity `P0`/`P1`/`P2`, observed vs. expected, why it matters,
suggested fix, risk, and exact evidence pointers such as
`shots/<slot>/<shot>.png`, `traces/<slot>/<trace>.trace.json`,
`transcripts/<slot>/<t>.transcript.json`, `chaos.jsonl` lines, or `file:line`).
Skip steps that match.
