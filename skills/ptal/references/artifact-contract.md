# PTAL artifact contract

The `ptal` skill (`/ptal qa`, `/ptal design`, `/ptal redesign`, `/ptal mind-map`)
produces these files in order. Paths and resume rules stay as written here.

## Run folder

The run directory is temporary (`<workDir>/current`, created by `npx ptal start`).

| Order | File | Phase that creates it | Mode |
|---|---|---|---|
| 1 | `app-model.md` | understand | qa, design, redesign |
| 2 | `scenarios.md` | scenarios | qa |
| 3 | `findings.jsonl` | findings (later phases update it) | qa, design, redesign |
| 4 | `timeline.jsonl` | timeline | qa |
| 5 | `report.md` | report | qa, design, redesign |
| 6 | `report.html` | report | qa, design, redesign |

`findings.jsonl` and `timeline.jsonl` are one JSON object per line. An empty
file is a finished phase (no candidates, or no timeline events). `timeline.jsonl`
is the merged stream from `ptal timeline`: driver actions, netlog, console
errors, the server log, faults, and finding ids, in time order.
`ptal timeline analyze` may append candidate lines to `findings.jsonl`; it
does not verdict them. `app-model.md`,
`scenarios.md`, `report.md`, and `report.html` must contain text.

`npx ptal report` writes `report.md` and `report.html` from `findings.jsonl`
when that file holds schema findings. `report.html` is one file that opens
offline: a sortable, filterable table (severity, title, what happened, why it
matters, fix, risks, decision), a contested badge, and drill-down to repro
steps, screenshots, netlog and log excerpts, the scenario, the advocate's
case, and the judge's rationale. Rows link to evidence files. Rejected (with
reasons), deferred to human, and previously decided are separate sections.
Filtered-out rows stay in an appendix. That command does not append ledger
lines. `--review` is the example-run judge, which still appends verdicts.

During `understand`, the orchestrator writes `app-model.md` (and `.ptal/app-model.md`)
directly by reading the README, router definitions, and API schema. During
`scenarios`, the orchestrator writes `scenarios.md` directly from `app-model.md`
(including multi-user scenarios with sync points and expected cross-user effects).

Resume markers live in `<runDir>/.ptal-phases/<mode>--<phase>.json`
(`qa--advocate.json`, `design--advocate.json`). A qa pass does not mark the
design pass complete.

```json
{ "id": "advocate", "status": "in-progress", "mode": "qa", "note": "", "updatedAt": "2026-12-17T00:00:00.000Z" }
```

`status` is `pending`, `in-progress`, `complete`, or `skipped`. Mark a phase
`in-progress` before writing its files. A marker wins over file inference.
`execute`, `verify`, `capture`, `merge-filter`, `ledger-match`, `advocate`, and
`adjudicate` finish only when their marker says `complete` or `skipped`.

## Decision ledger

`.ptal/decisions.jsonl` is committed in the target repo. It is not part of
the temporary run folder. `ledger-match` reads it. `adjudicate` appends to it.
A missing file means there are no prior decisions. An existing file does not
mean this run has already adjudicated.

Writes are append-only: a new verdict is a new line. Do not edit or reorder
earlier lines. Human lines (`decided_by` starting with `human:`) are never
overturned by an agent.

One line:

```json
{
  "id": "D-0001",
  "fingerprint": {
    "kind": "correctness",
    "screen": "/settings",
    "component": "button.delete-account",
    "lens": "ergonomics",
    "claim": "destructive CTA too close to primary",
    "direction": "increase-separation"
  },
  "verdict": "reject",
  "reason": "fix-regresses",
  "rationale": "The cited counter-case shows the proposed move hides the primary action on a narrow viewport.",
  "evidence": ["shots/user-primary/01-settings.png"],
  "advocate_position": "fix-regresses",
  "decided_by": "judge",
  "run_id": "run-2026-12-17T00-00-00-000Z",
  "commit": "abc123",
  "code_refs": ["app/settings.tsx:88"],
  "reopen_if": ["code_refs_changed"],
  "date": "2026-12-17"
}
```

`verdict` is one of `accept`, `accept-modified`, `reject`, `defer-human`,
`needs-evidence`. `decided_by` is `judge` for an agent verdict, `filter` for a
lightweight filter reject, or `human:<name>` for a person. Filter rejects use
the same `reason` vocabulary: `by-design`, `graceful-fault`, `nitpick`,
`edge-case`, and `no-evidence`. The orchestrator may append those lines during triage.
The orchestrator matches open candidates directly against `.ptal/decisions.jsonl`
filter lines. It suppresses previously decided candidates, evaluates
`reopen_if`, rejects opposite-direction flip-flops without new evidence, and
raises regressions of accepted decisions. `fingerprint.direction` records which
way the change would move the product, so a later round can see an opposite
proposal.

`filtered.jsonl` in the run directory is the merge-filter audit trail. It is
not one of the six chain files above. One JSON object per filtered cluster,
including the reason code, the affected slots, and `decision_ref`.

Field rules, history, and human override lines are in
[decisions-schema.md](./decisions-schema.md). `ptal decisions` checks every
write and rejects an invalid line without changing the file. The same id may
appear on later lines. The last line is current, and earlier lines stay as
history. A `decided_by` of `human:<name>` is final unless that latest line is
a reopen. `computeFingerprint` in `src/decisions.mjs` is the stable fingerprint.
A rejection reason that is current on 3 or more decisions is suggested as a
new `by-design.md` line. `ptal decisions list` and `export` print the
suggestion. They do not edit `by-design.md`.

A design pass also writes `design-review-shots/design-findings.json` and a
one-page `design-review-shots/design-assessment.md` during capture. Those files
are not extra links in the ordered chain above. Each design finding has `tier`
(`tactical` or `radical`) and `direction`. A radical item proposes a flow or
information-architecture change and goes through the solution advocate. When
the dispute is only about taste, `defaultVerdict` is `defer-human`. A tactical
finding also has `before` and `after` screenshot paths for the same route and
viewport, plus `regressions` when that patch was shot on another viewport or
screen. A radical finding has `mockup`, the screenshot `drive mockup` rendered
from the agent's HTML/CSS. `ptal report --design --captures` writes those
paths. Map each design finding onto a `findings.jsonl` candidate (`category`
`design`, `fingerprint.direction` copied from `direction`). Do not paste the
design object in unchanged: `tier`, `nodes`, `edges`, `defaultVerdict`,
`before`, `after`, `mockup`, and `regressions` are not findings.jsonl fields,
and the candidate's `advocate` stays null until the advocate runs. The
candidate's `evidence.screenshots` still lists the before, after, regression,
and mockup paths.

`ptal report --design` writes `design-review-shots/design-review.html`
during the report phase. It is not one of the six chain files above, and the
capture phase does not write it. The page opens offline. The assessment is at
the top, the navigation graph is clickable, and each node shows that screen's
findings. A tactical fix has a before/after slider or side-by-side. A radical
redesign shows the rendered mockup. Advocate counter-case screenshots sit next
to those views. Filters cover tier, dimension, and verdict. The command reads
`design-findings.json`, `findings.jsonl`, and `.ptal/decisions.jsonl`. It
does not rewrite the findings.

## Product mind map (on-demand only)

`.ptal/product-map.json` is committed in the target repo, next to the ledger.
Running `/ptal mind-map` (`npx ptal mind-map`) writes `product-map.md`,
`product-map.html`, and `product-summary.md`. Nodes are features, screens,
loops (`core`, `retention`, or `multi-user`), mechanics, and decisions (ledger
id `D-0001`, not a line number). Edges are `depends-on`, `part-of`,
`decided-by`, and `affects`.

The mind map is **never** built or refreshed automatically during `qa`,
`design`, `redesign`, or when appending decisions. Those passes optionally read
`.ptal/product-summary.md` if it already exists. See
[ptal-mind-map](../../ptal-mind-map/SKILL.md).

## Roles

| Role | Subagent | Writes candidates? |
|---|---|---|
| tester | one per slot, `ptal-cuj` | yes |
| verifier | fresh subagent, `ptal-verify` | yes, candidates only |
| design-reviewer | `ptal-design-review` | yes |
| advocate | fresh subagent, `ptal-advocate` | no |
| judge | fresh subagent, `ptal-adjudicate` | no |

The advocate and the judge must be separate subagents. The judge never wrote
the finding and never wrote the advocate's case. The orchestrator dispatches
them; it does not fill either role inside its own context.

The advocate subagent ([ptal-advocate](../../ptal-advocate/SKILL.md)) and the
judge subagent ([ptal-adjudicate](../../ptal-adjudicate/SKILL.md)) reply directly
in plain Markdown — no strict JSONL pipeline is required. The orchestrator
appends new judge verdicts to `.ptal/decisions.jsonl` (`decided_by: "judge"`)
without overwriting earlier lines or overturning `human:*` lines.

## Run controls

`budget.json` in the run folder is written by `ptal start`. It is not one of the six artifact-chain files. It records
the preset (`quick` or `deep`), `maxSubagents`, `screenshotsPerSlot`,
`wallClockMs`, `advocateMinSeverity`, `maxAdvocateCalls`, `startedAt`, and
`deadlineAt`.

The quick preset's stated wall-clock limit is 180000 ms. The default advocate
threshold is P2 (P0 is the most severe, so P0, P1, and P2 qualify). Radical
findings qualify at any severity and still consume the advocate call cap.

`summary.json` records `durationMs`, `screenshotCount`, and `findingCount`.
`advocate-queue.json` lists the findings the advocate may be called for.

## Findings line

`findings.jsonl` is one finding object per line. The published schema is
[findings-schema.md](./findings-schema.md). `drive note --json` appends a candidate and reject a line that does not match.
Free prose is rejected and is not written.

A candidate leaves `status` as `candidate`, `decision_ref` as null, and
`advocate` as null. Later phases may set `status` to `suppressed`,
`contested`, `accepted`, `rejected`, or `deferred`, and may fill `decision_ref`
and `advocate` (`position`, `argument`, `evidence`). `fingerprint` includes
`direction`, so a later round can tell an opposite proposal from the same claim.
