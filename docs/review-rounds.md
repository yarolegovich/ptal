# Review rounds & decisions

Every `/ptal`, `/ptal-e2e`, `/ptal-design`, and `/ptal-redesign` pass is a round. Run artifacts are temporary; `.ptal/decisions.jsonl` (canonical append-only ledger), `.ptal/rejections.md` (synced human rejections), and `.ptal/rounds.md` (round history) persist in the repo.

## End-of-round sequence

| Step | Actor | Action |
| :--- | :--- | :--- |
| 1. **Ledger match** | Orchestrator | Compares open candidates against `.ptal/decisions.jsonl` by fingerprint identity, then semantic match on the same screen. Holds back settled items unless a `reopen_if` trigger fires (`code_refs_changed`, new evidence kind, or severity escalation). Reappearing accepted items raise regressions; opposite-direction proposals against an accepted decision auto-reject as flip-flops. |
| 2. **Solution advocate** | Separate subagent (`references/advocate.md`) | Sees only remaining findings and cited evidence in a fresh context (no reviewer private notes). Defends the current behavior with checkable evidence or concedes — one position per finding, at most one rebuttal, no new findings or ledger writes. Runs for `P2`+ and all `radical` design proposals. |
| 3. **Adjudication** | Separate subagent (`references/adjudicate.md`) | Independent judge weighs both sides (reading `.ptal/product-summary.md` when needed) and issues one verdict per item. At most one reviewer rebuttal and one `needs-evidence` retest before a final verdict. |

The advocate and judge reply in plain Markdown; the orchestrator appends new verdicts to `.ptal/decisions.jsonl`. Testers and design reviewers never play advocate or judge.

## Verdicts

| Verdict | Meaning |
| :--- | :--- |
| `accept` | Confirmed finding; stays in the main report table. |
| `accept-modified` | Valid finding with a narrower or safer fix. |
| `reject` | Disproved or fix regresses; held back in future rounds. |
| `defer-human` | Taste or product tradeoff with no harm evidence (`defaultVerdict` for taste disputes). |
| `needs-evidence` | Requires one targeted retest before a final verdict. |

## Ledger & baseline rules

- **Append-only**: Later rounds append lines to `.ptal/decisions.jsonl`; earlier lines stay untouched.
- **Fingerprint & direction**: Each record stores `fingerprint` (`kind`, `screen`, `component`, `lens`, `claim`), `direction`, `commit`, `code_refs`, and optional `reopen_if`. Design findings also carry `tier` (`tactical` or `radical`).
- **Human finality**: Lines whose `decided_by` starts with `human:` are never overturned unless explicitly marked `action: "reopen"`.
- **Live UI sync**: Clicking **Reject** in a served `report.html` or `npx ptal ui` writes `decided_by: "human:ui"` to `.ptal/decisions.jsonl` and mirrors a bullet into `.ptal/rejections.md`.
- **Cross-round memory**: Each round appends a row to `.ptal/rounds.md`, which subsequent `/ptal-e2e` rounds use to rotate personas and pick wildcard targets from recent `git log` commits (plus optional `gh` open-issue rechecks for `"Found by PTAL"`).
