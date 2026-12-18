# Finding Triage, Deduplication & Report Template

After all CUJ tester subagents finish and `ptal logs --errors` + `ptal capture --from-shots`
have run, synthesize raw session notes into one actionable report.

## 1. Deduplication & Root-Cause Grouping Rules

1. **Merge across sessions**: If multiple subagents hit the same bug or UX
   issue (even on different personas or routes sharing one component), merge
   them into a **single finding** and list all affected slots.
2. **Correlate with backend & fault logs**: Cross-check every error against
   `server.log`, `faults.jsonl`, and `netlog` (`injected: true | false`):
   - If a non-fault request triggered a `5xx` or unexpected `4xx`, attach the
     exact endpoint, status, and log line.
   - If a chaos slot encountered an `[injected:*]` error, verify whether the
     app handled it gracefully (filter out) or mishandled it (keep under
     **Network Resilience**).
3. **Include DOM Layout Audit signals**: Review `design-review-shots/INDEX.md`
   for automated `mid-word-wrap`, `fixed-bar-occlusion`, `horizontal-overflow`,
   `small-tap-target`, and `offscreen-alert` warnings corroborated by PNGs.
4. **Group by primary lens** (sorted by severity within each group):
   - **Correctness / Bugs** — broken functionality, wrong state, data loss,
     security/guardrail failures, severe layout clipping/occlusion, unhandled
     exceptions, non-injected backend errors.
   - **Network Resilience** — mishandled faults, lost form input on failed
     save, stuck spinners/disabled buttons, JSON parse crash on HTML 502,
     broken retry/recovery, wiped cache when offline.
   - **UX / Usability** — confusing navigation, dead ends, missing confirmation
     or feedback, high-friction interactions, unclear visual hierarchy.
   - **Clarity & Copy** — confusing labels, unexplained jargon, misleading
     numbers/units, cryptic raw error codes, tone/guideline violations.

## 2. Severity Rubric

- **P0 (Blocker)**: Crash/white screen, data loss, security/auth/permission
  leak, core user journey impossible to complete.
- **P1 (Major)**: Broken secondary feature, bad error recovery (stuck spinner,
  wiped form, raw error object), serious layout overlap obscuring controls, or
  materially misleading state/copy.
- **P2 (Moderate)**: Clear UX friction, confusing label/flow, non-blocking
  visual breakage (`mid-word-wrap`, small tap targets), or missing feedback.

## 3. Filtering Gate (Must Pass Before Inclusion)

Drop a raw observation if ANY of these apply. During triage, the orchestrator records
the drop in `filtered.jsonl` and as a ledger `reject` with `decided_by: filter`.
The reason codes are `by-design`, `graceful-fault`, `nitpick`, `edge-case`, and
`no-evidence`. Thresholds (`minEvidence`, `nitpickMaxSeverity`,
`edgeCaseMaxSeverity`) live in `ptal.config.mjs`.

- `by-design` — matches an intentional behavior or a local/headless limitation in `.ptal/by-design.md`
- `graceful-fault` — a fault-injected slot showed a handled error response
- `nitpick` — a purely subjective aesthetic note without usability impact, at or below `nitpickMaxSeverity`
- `edge-case` — an empty-state or rare-path note at or below `edgeCaseMaxSeverity`
- `no-evidence` — lacks concrete evidence (not observed in screenshots, sidecars, `netlog`, or logs)

---

## 4. Final Report Template

```markdown
# PTAL CUJ & Resilience Testing Report

- **App**: `<name>`
- **Date**: YYYY-MM-DD
- **Commit / Branch**: `<sha>` (`<branch>`)
- **Viewport / Locale / Theme**: `<viewport>` / `<locale>` / `<colorScheme>`
- **Sessions Run**: `<N>` concurrent slots (`<M>` normal + `<K>` fault-injected)
- **Non-Injected Backend Errors**: `<count>` (from `server.log`)
- **Injected Faults Exercised**: `<count>` (from `faults.jsonl`)
- **Curated Screenshots**: `<uniqueCount>` unique / `<totalScanned>` total (`design-review-shots/INDEX.md`)

## Executive Summary

| Severity | Correctness | Network Resilience | UX / Usability | Clarity & Copy | Total |
|---|---:|---:|---:|---:|---:|
| P0 | 0 | 0 | 0 | 0 | 0 |
| P1 | 0 | 0 | 0 | 0 | 0 |
| P2 | 0 | 0 | 0 | 0 | 0 |

2–4 bullet summary of overall app health, highest-impact issues, and what worked well.

## Session Coverage & Variability

| Slot | Role / Persona | Key Variations Exercised | Outcome |
|---|---|---|---|
| `user-primary` | Standard | ... | Completed / Blocked |
| `chaos-network` | Fault-Injected | `flaky` -> `write-500` -> `html-502` -> `offline` -> `off` | Completed / Blocked |

## Findings

### Correctness / Bugs

#### [P1] Short, specific finding title
- **Affected slots**: `user-primary`, `user-power`
- **Route**: `/settings`
- **Repro steps**: 1. ... 2. ... 3. ...
- **Observed**: ...
- **Expected**: ...
- **Evidence**: Screenshot path, `meta.json` audit warning, `netlog`, or `server.log` reference

### Network Resilience
*(same structure, or "No actionable issues found.")*

### UX / Usability
*(same structure)*

### Clarity & Copy
*(same structure)*

## Filtered Out (Audit Trail)

Summarize intentionally excluded items (e.g., `3 by-design behaviors`, `2 local-preview limitations`, `5 graceful fault-injection responses`, `1 nitpick`) with 1-line reasons.
```
