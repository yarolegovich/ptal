---
name: ptal-verify
description: >-
  Evidence verifier role for `/ptal-e2e` (runtime QA). Run as a fresh subagent after
  execution to inspect captured PNGs (web), HTTP .trace.json + server logs
  (api), or CLI .transcript.json + exit codes + diffs (cli) against expected
  behavior and report verified candidate findings.
---

# PTAL Evidence Verifier

This skill is the **verify** phase of [ptal-e2e](../ptal-e2e/SKILL.md) (`/ptal-e2e`).
Inspect captured artifacts directly with your own eyes and report **candidate**
findings back to the orchestrator in plain Markdown. Do not advocate or adjudicate.

## What to check

- **Web (`shots/<slot>/*.png` + console/network logs)**:
  - Inspect PNGs visually for broken content, stale state after writes, cross-user leakage, raw errors (`TypeError`/`NaN`/`undefined`/HTML-as-JSON), layout overflow, clipping, occlusion, and dark/light contrast issues. Ignore dev-only overlays (e.g., Vite/devtools widgets).
- **API (`traces/<slot>/*.trace.json` + `server.log` + `faults.jsonl`)**:
  - Status codes, response schema & error envelopes, idempotency under concurrent requests, cross-user authorization isolation, header/token leaks, and recovery after injected faults (`X-PTAL-Fault`) or `chaos.jsonl` restarts.
- **CLI (`transcripts/<slot>/*.transcript.json` + logs + `chaos.jsonl`)**:
  - Exit codes (`0` on success, non-zero on failure), stdout vs stderr separation, helpful error copy, docs-vs-output accuracy, concurrent corruption, `Ctrl-C`/signal cleanup, and unexpected filesystem side effects.

## Output

Return a concise Markdown list of verified mismatches (scenario, slot/persona, category, severity `P0`/`P1`/`P2`, observed vs. expected, why it matters, suggested fix, risk, and exact evidence pointers such as PNG paths, `.trace.json`, `.transcript.json`, `chaos.jsonl`/`faults.jsonl` lines, or `file:line`). Skip steps that match.
