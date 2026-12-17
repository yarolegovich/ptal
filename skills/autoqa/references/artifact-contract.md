# AutoQA artifact contract

The `autoqa` skill (`/autoqa qa`, `/autoqa design`) produces these files in order.
Phase commands may fill them in later. Paths and resume rules stay as written here.

## Run folder

The run directory is temporary (`<workDir>/current`, created with
`npx autoqa workflow open`). Pass that same path to
`npx autoqa start --run-dir <runDir>`.

| Order | File | Phase that creates it | Mode |
|---|---|---|---|
| 1 | `app-model.md` | understand | qa, design |
| 2 | `scenarios.md` | scenarios | qa |
| 3 | `findings.jsonl` | findings (later phases update it) | qa, design |
| 4 | `timeline.jsonl` | timeline | qa |
| 5 | `report.md` | report | qa, design |
| 6 | `report.html` | report | qa, design |

`findings.jsonl` and `timeline.jsonl` are one JSON object per line. An empty
file is a finished phase (no candidates, or no timeline events). `timeline.jsonl`
is the merged stream from `autoqa timeline`: driver actions, netlog, console
errors, the server log, faults, and finding ids, in time order.
`autoqa timeline analyze` may append candidate lines to `findings.jsonl`; it
does not verdict them. `app-model.md`,
`scenarios.md`, `report.md`, and `report.html` must contain text.

`npx autoqa report` writes `report.md` and `report.html` from `findings.jsonl`
when that file holds schema findings. `report.html` is one file that opens
offline: a sortable, filterable table (severity, title, what happened, why it
matters, fix, risks, decision), a contested badge, and drill-down to repro
steps, screenshots, netlog and log excerpts, the scenario, the advocate's
case, and the judge's rationale. Rows link to evidence files. Rejected (with
reasons), deferred to human, and previously decided are separate sections.
Filtered-out rows stay in an appendix. That command does not append ledger
lines. `--review` is the example-run judge, which still appends verdicts.

`autoqa discover` can write `app-model.md` for understand. It also writes
`.autoqa/app-model.md` and scaffolds `.autoqa/brand-rubric.md` when that file
is missing. The crawl is read-only: it never sends a write method.

`autoqa scenarios` writes `scenarios.md` from that model. It also writes
`.autoqa/journeys.md` and `.autoqa/personas.mjs` when those files are missing
or still the init scaffold. The command does not start a run. Edit the files
before execution. A scenario names the actors, the ordered steps for each
actor, sync points, and the effect one user should see after another acts.
Each scenario includes an `autoqa-scenario` block (content, what another
actor should see, and error states) so `autoqa verify` can check it.

Resume markers live in `<runDir>/.autoqa-phases/<mode>--<phase>.json`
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

`.autoqa/decisions.jsonl` is committed in the target repo. It is not part of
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
`edge-case`, and `no-evidence`. `autoqa findings merge` appends those lines.
Ledger match runs after the merge (`autoqa ledger-match`) and does not edit
filter lines. It suppresses previously decided candidates, evaluates
`reopen_if`, rejects opposite-direction flip-flops without new evidence, and
raises regressions of accepted decisions. `fingerprint.direction` records which
way the change would move the product, so a later round can see an opposite
proposal.

`filtered.jsonl` in the run directory is the merge-filter audit trail. It is
not one of the six chain files above. One JSON object per filtered cluster,
including the reason code, the affected slots, and `decision_ref`.

Field rules, history, and human override lines are in
[decisions-schema.md](./decisions-schema.md). `autoqa decisions` checks every
write and rejects an invalid line without changing the file. The same id may
appear on later lines. The last line is current, and earlier lines stay as
history. A `decided_by` of `human:<name>` is final unless that latest line is
a reopen. `computeFingerprint` in `src/decisions.mjs` is the stable fingerprint.
A rejection reason that is current on 3 or more decisions is suggested as a
new `by-design.md` line. `autoqa decisions list` and `export` print the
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
from the agent's HTML/CSS. `autoqa design-review --captures` writes those
paths. Map each design finding onto a `findings.jsonl` candidate (`category`
`design`, `fingerprint.direction` copied from `direction`). Do not paste the
design object in unchanged: `tier`, `nodes`, `edges`, `defaultVerdict`,
`before`, `after`, `mockup`, and `regressions` are not findings.jsonl fields,
and the candidate's `advocate` stays null until the advocate runs. The
candidate's `evidence.screenshots` still lists the before, after, regression,
and mockup paths.

`autoqa design-review --html` writes `design-review-shots/design-review.html`
during the report phase. It is not one of the six chain files above, and the
capture phase does not write it. The page opens offline. The assessment is at
the top, the navigation graph is clickable, and each node shows that screen's
findings. A tactical fix has a before/after slider or side-by-side. A radical
redesign shows the rendered mockup. Advocate counter-case screenshots sit next
to those views. Filters cover tier, dimension, and verdict. The command reads
`design-findings.json`, `findings.jsonl`, and `.autoqa/decisions.jsonl`. It
does not rewrite the findings.

## Product mind map

`.autoqa/product-map.json` is committed in the target repo, next to the ledger.
`autoqa product-map` also writes `product-map.md`, `product-map.html`, and
`product-summary.md`. Nodes are features, screens, loops (`core`, `retention`,
or `multi-user`), mechanics, and decisions. A decision node stores the ledger
id (`D-0001`), not a line number. Edges are `depends-on`, `part-of`,
`decided-by`, and `affects`.

`autoqa discover` seeds the map from `app-model.md`. `autoqa graph` and
`autoqa capture` refresh it from `nav-graph.json`. Appending a line to
`.autoqa/decisions.jsonl` refreshes it again. Journeys, scenarios, and
`by-design.md` add loops, planted features, and mechanics when those files
exist. Findings and their screenshots attach to the screen or decision they
cite.

`product-map.html` opens offline. It has no remote scripts or stylesheets.
Zoom, pan, and filter by node type. Selecting a node shows its decisions,
related findings, and screenshots. `product-summary.md` is the get-up-to-speed
text for a reviewer, the solution advocate, and the judge. Optional
`.autoqa/product-questions.json` seeds questions. An answer is included only
when that summary already states it. `autoqa product-map answer` reads only
the summary file.

## Roles

| Role | Subagent | Writes candidates? |
|---|---|---|
| tester | one per slot, `autoqa-cuj` | yes |
| verifier | fresh subagent, `autoqa-verify` | yes, candidates only |
| design-reviewer | `autoqa-design-review` | yes |
| advocate | fresh subagent, one pass | no |
| judge | fresh subagent | no |

The advocate and the judge must be separate subagents. The judge never wrote
the finding and never wrote the advocate's case. The orchestrator dispatches
them; it does not fill either role inside its own context.

`autoqa advocate` is that advocate pass. It reads open findings, the ledger,
`by-design.md`, and `app-model.md`. It does not append a ledger line. It writes
`<runDir>/advocate.jsonl` (one case: `finding_id`, `position`, `argument`,
`evidence`, `counter_cases`, optional `proposed_modification`, `confidence`)
and copies `position`, `argument`, and `evidence` onto the finding. A case
with no checkable evidence is invalid and is not written. The advocate's
driver slot is `slots/advocate`, and it does not write the repo. Findings are
batched by screen or nav-graph node. A finding that already has a case is not
argued again. A current ledger line that is not a reopen is not argued again.

`autoqa adjudicate` is the judge pass. It reads each finding the advocate
examined, applies the ordered rubric in
[adjudicate.md](./adjudicate.md), appends one ledger line per verdict with
`decided_by` `judge`, and updates finding `status` / `decision_ref`. It writes
`<runDir>/adjudicate.jsonl`. At most one reviewer rebuttal and one
`needs-evidence` retest per finding. A current human ledger line is never
overturned. After one `needs-evidence` line, the next judge write on that id
must be a final verdict.

`autoqa pushback-eval` scores that track on the labelled buggy-shop set
(`examples/buggy-shop/.autoqa/pushback-labels.json`). It runs ledger-match →
advocate → adjudicate for several rounds and prints a scorecard (real-bug
concede rate, real-bug acceptance, rejection precision, flip-flop count). CI
fails when real-bug acceptance drops below 90% or flip-flops rise above 0.

## Run controls

`budget.json` in the run folder is written by `autoqa start` and
`autoqa budget plan`. It is not one of the six artifact-chain files. It records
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
[findings-schema.md](./findings-schema.md). `autoqa finding add` and
`drive note --json` append a candidate and reject a line that does not match.
Free prose is rejected and is not written.

A candidate leaves `status` as `candidate`, `decision_ref` as null, and
`advocate` as null. Later phases may set `status` to `suppressed`,
`contested`, `accepted`, `rejected`, or `deferred`, and may fill `decision_ref`
and `advocate` (`position`, `argument`, `evidence`). `fingerprint` includes
`direction`, so a later round can tell an opposite proposal from the same claim.
