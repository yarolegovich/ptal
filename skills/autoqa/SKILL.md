---
name: autoqa
description: >-
  Top-level AutoQA router. Use for `/autoqa qa`, `/autoqa design`, end-to-end
  QA, CUJ testing, or a principal design review. Runs the artifact-contract
  phases in order, including ledger-match, advocate, and adjudicate, and
  delegates slot driving, screenshot checks, and screen review to the
  autoqa-cuj, autoqa-verify, and autoqa-design-review sub-skills.
---

# AutoQA

You are the orchestrator for one AutoQA pass. The human gives you only a
target URL or an `autoqa.config.mjs`. Do not ask them to invent journeys,
personas, or the report outline.

Invocation:

- `/autoqa qa` — functional and resilience pass
- `/autoqa design` — principal design review

If the request does not name a mode, use `qa` for bugs, journeys, and chaos,
and `design` for visual, UX, or design review. Do not run both unless asked.

The advocate and the judge must be separate subagents.

## Sub-skills

- `qa` execute phase: follow [autoqa-cuj](../autoqa-cuj/SKILL.md). One tester
  subagent per slot. Testers return evidence. They do not match the ledger,
  advocate, or adjudicate.
- `qa` verify phase: follow [autoqa-verify](../autoqa-verify/SKILL.md). The
  verifier checks each screenshot against the expected state and appends
  candidate findings. It does not match the ledger, advocate, or adjudicate.
- `design` capture phase: follow [autoqa-design-review](../autoqa-design-review/SKILL.md).
  The design reviewer returns `design-findings.json` (each item is `tactical` or
  `radical`, with `direction`) and a one-page assessment. It does not write the
  ledger. Every radical item goes through the solution advocate. A taste-only
  dispute defaults to `defer-human`.

## Artifact contract

Run folder, in order: `app-model.md`, `scenarios.md`, `findings.jsonl`,
`timeline.jsonl`, `report.md`, `report.html`.

Repo, append-only, survives the run: `.autoqa/decisions.jsonl`.

Details, the ledger line shape, and resume markers:
[references/artifact-contract.md](./references/artifact-contract.md).

## Resume

Run phases in this order. Do not start a later phase while an earlier one is
`pending` or `in-progress`.

qa: understand → scenarios → execute → verify → findings → timeline → merge-filter → ledger-match → advocate → adjudicate → report

design: understand → capture → findings → merge-filter → ledger-match → advocate → adjudicate → report

```bash
npx autoqa workflow open
npx autoqa workflow next --mode qa
npx autoqa workflow mark <phase> in-progress --mode qa
npx autoqa workflow mark <phase> complete --mode qa
```

Use `--mode design` for a design pass. Markers are stored per mode, so a
finished qa pass does not skip the design pass. Pass the printed run directory to
`npx autoqa start --run-dir <runDir>` so `start` does not open a second
directory and drop `app-model.md` and `scenarios.md`.

Mark a phase `in-progress` before you create its output files. `understand`,
`scenarios`, `findings`, `timeline`, and `report` can be treated as complete
when those files already exist and no marker says otherwise. `execute`,
`verify`, `capture`, `merge-filter`, `ledger-match`, `advocate`, and
`adjudicate` are complete only when their marker says so. An existing
`.autoqa/decisions.jsonl` does not skip `adjudicate`.

## Phases

### understand

Inputs: the repo, plus the URL or `autoqa.config.mjs` the human gave you.
Outputs: `<runDir>/app-model.md` and `.autoqa/app-model.md`. Scaffold
`.autoqa/brand-rubric.md` when that file is missing.

The model says what the product is, who it is for, the screens, entities,
roles, permissions (trust boundaries), and key states.

1. Read the target README, the router definitions, and the API schema.
2. Crawl breadth-first from `/` using inspect. Depth is bounded. Record
   screens, controls, and links. Never send a write method (`POST`, `PUT`,
   `PATCH`, `DELETE`).

```bash
npx autoqa discover --run-dir <runDir>
```

Add `--config <path>` when the config is not `./autoqa.config.mjs`. Keep the
run-folder copy at `<runDir>/app-model.md`.

3. If discover cannot reach the app, write both model files yourself from the
   README, router, and API schema, and say that the crawl did not run.
4. Leave an existing `.autoqa/brand-rubric.md` in place. Discover scaffolds one
   only when the file is absent.
5. Discover refreshes the product mind map: `.autoqa/product-map.json`,
   `.autoqa/product-map.md`, `.autoqa/product-map.html`, and
   `.autoqa/product-summary.md`. `autoqa graph` and `autoqa capture` refresh it
   from `nav-graph.json`. Appending a line to `.autoqa/decisions.jsonl` refreshes
   it again and links that `D-` id. Reviewers, the solution advocate, and the
   judge read `.autoqa/product-summary.md` for features, loops, mechanics, and
   decisions. The HTML file opens offline: zoom, pan, filter, and select a node
   to see its decisions, findings, and screenshots.

```bash
npx autoqa product-map --run-dir <runDir>
```

6. Mark `complete`.

### scenarios

`qa` only. Input: `app-model.md`. Output: `<runDir>/scenarios.md`. Also write
`.autoqa/journeys.md` and `.autoqa/personas.mjs` when they are missing or still
the `autoqa init` scaffold.

```bash
npx autoqa scenarios --run-dir <runDir>
```

Add `--config <path>` when the config is not `./autoqa.config.mjs`. The command
reads the app model and ranks scenarios by risk, value, and coverage. The
output includes at least one scenario where users interact: actors, ordered
steps per actor, sync points, and the effect across users (A invites → B sees
the invite). Personas export `defaultSlots()` so `autoqa start` can load them.

Each scenario includes an `autoqa-scenario` block so verify can check the
expected state: content, what another actor should see, and error states.
Edit that block with the product's real copy before execution.

`autoqa scenarios` does not start the harness. Leave the written files in place
so a human can edit them before execution. A later run without `--force` keeps
those edits. Mark `complete`.

### execute

`qa` only. Input: `scenarios.md`. Role: tester subagents.

Follow the autoqa-cuj sub-skill. Start the harness only if it is not already
up:

```bash
npx autoqa start --run-dir <runDir>
```

Add `--config <path>` when the config is not `./autoqa.config.mjs`. Give each
tester its own slot and only its own `drive` script. When a scenario lists a
sync point, the signaling slot runs `drive sync signal <name>` and each waiting
slot runs `drive sync wait <name>` before it opens the screen that should show
the other user's change. An invite uses `drive sync signal invited`. The control
server appends both to `<runDir>/scenario.log`. Wait until every tester has
reported screenshots, `netlog` lines, and errors. The sub-skill then stops the
harness; logs and screenshots stay on disk for the later phases. Mark
`complete`.

### verify

`qa` only. Inputs: `scenarios.md` and `<runDir>/shots`. Role: verifier
subagent. This phase is complete only when its marker says so. An existing
`findings.jsonl` does not skip it.

Follow the [autoqa-verify](../autoqa-verify/SKILL.md) sub-skill. It walks each
scenario's screenshots in step order and checks the expected state: content,
data that should be visible from another user, and error states. Each mismatch
is appended as a candidate finding with the screenshot path. The verifier does
not merge, match the ledger, advocate, or adjudicate, and it does not write
`.autoqa/decisions.jsonl`.

```bash
npx autoqa verify --run-dir <runDir>
```

Mark `complete` after every scenario step has been checked.

### capture

`design` only. Input: `app-model.md`. Role: design-reviewer subagent.

Do not dispatch QA testers. One command crawls the app, or replays `open` and
GET `click` steps from a scenario file, across viewports, light and dark, and
font scales. Empty, loading, and error states use the fault presets `offline`,
`slow`, and `html-502`. It sends GET only and writes the deduplicated bundle
and the navigation graph:

```bash
npx autoqa capture --run-dir <runDir>
npx autoqa design-review --run-dir <runDir>
```

Add `--config <path>` when the config is not `./autoqa.config.mjs`. Add
`--scenarios <file>` to replay that file instead of crawling. Follow the
autoqa-design-review sub-skill. It reviews every screen and every graph edge
and writes `design-review-shots/design-findings.json` plus
`design-assessment.md` (one page). For each tactical finding, apply the
proposed CSS or DOM change with `drive inject-css` or `drive patch` and take
the after screenshot with `drive shot` on that same route and viewport. For
each radical finding, `drive mockup` renders the HTML/CSS mockup. Then run
`npx autoqa design-review --captures --run-dir <runDir>`. Bring those
candidates back. Do not write the ledger here, and do not write
`design-review.html`. Mark `complete`.

### findings

Inputs: tester or reviewer notes from the previous phase.
Output: `<runDir>/findings.jsonl` (one JSON object per line; empty if there
are none).

Record candidates with `drive note --json` during execute, or:

```bash
npx autoqa finding add --run-dir <runDir> --json '<object>'
```

The object must match
[references/findings-schema.md](./references/findings-schema.md). Invalid
objects are rejected and not written. Free prose is rejected. Keep candidates
you doubt. `status` stays `candidate` here (`decision_ref` and `advocate` stay
null). qa categories are `correctness`, `network`, `ux`, and `clarity`; design
candidates use `design`. Later phases set `decision_ref`, `advocate`, and the
other statuses.

On a design pass, start from `<runDir>/design-review-shots/design-findings.json`.
Record one candidate per design finding. Copy `direction` into
`fingerprint.direction` and the design lens into `fingerprint.lens`. Use a
linked node's route as `fingerprint.screen` and the design `proposal` as
`suggested_fix`. Do not copy the design object unchanged: `tier`, `nodes`,
`edges`, and `defaultVerdict` are not findings.jsonl fields. Do not drop a
radical item. A radical item still goes through the solution advocate. A
taste-only dispute (`defaultVerdict` `defer-human`) is for the judge, not the
candidate status. Mark `in-progress` before creating the file, then `complete`.

### timeline

`qa` only. Input: `findings.jsonl`, driver traces (`slots/<slot>/trace.jsonl`),
`faults.jsonl`, and the server log. Output: `<runDir>/timeline.jsonl`.
Candidate findings are appended to `findings.jsonl`.

```bash
npx autoqa timeline --run-dir <runDir>
npx autoqa timeline analyze --run-dir <runDir>
```

`timeline` merges driver actions, netlog, console errors, the server log, and
faults into one time-ordered stream. `--slot <id>` limits the printed stream
to that slot; server lines that name no slot stay, because the backend is
shared. `--json` prints the stream as JSON. The full stream is always written
to `timeline.jsonl`.

`timeline analyze` reads that stream and appends **candidate** findings only
(`status` stays `candidate`, `decision_ref` and `advocate` stay null). It
looks for slow actions (more than 1s with no feedback), silent failures,
retry storms, errors from the real backend (not injected), and surprising
redirects. These candidates are not a verdict. Merge-filter, ledger match,
the solution advocate, and orchestrator adjudication still run. The checks
are in [references/timeline.md](./references/timeline.md). Mark `complete`.

### merge-filter

Inputs: `findings.jsonl` (and `timeline.jsonl` on a qa pass), `.autoqa/by-design.md`
when it exists, and `filter` thresholds in `autoqa.config.mjs`.
Outputs: `findings.jsonl` rewritten in place, `<runDir>/filtered.jsonl`, and
lightweight `reject` lines appended to `.autoqa/decisions.jsonl`.
Completion is the phase marker. Ledger match runs after this phase.

`npx autoqa findings merge --run-dir <runDir> --dry-run --json` clusters
candidates that share a route (`fingerprint.screen`), a component
(`fingerprint.component`), and an error signature. The signature is the HTTP
status or `ERROR_CODE` in `observed` when one is present, otherwise the
normalized claim. You are the LLM pass: confirm those clusters and apply the
filter gate. Accept the proposal with `npx autoqa findings merge --run-dir <runDir>`.
Override it with `--confirm <file>` before anything is written:

```json
{
  "clusters": [["F-0001", "F-0002"], ["F-0003"]],
  "filters": [{ "id": "F-0003", "reason": "by-design", "rationale": "Listed in by-design.md." }]
}
```

`clusters` must list every candidate id once. When `filters` is present it is
the whole gate, and an empty list keeps every cluster. When `filters` is
omitted, the deterministic gate runs.

Duplicates across slots collapse to one finding. `slots` lists every affected
slot, and `merged_from` lists the absorbed ids. Reason codes are the ledger
vocabulary: `by-design`, `graceful-fault`, `nitpick`, `edge-case`,
`no-evidence`. Local-preview limitations live in `by-design.md` and use
`by-design`. Thresholds: `minEvidence`, `nitpickMaxSeverity`,
`edgeCaseMaxSeverity`. A ceiling of `P2` filters only P2. `null` disables that
reason. The gate checks no-evidence, then by-design, then graceful-fault, then
nitpick, then edge-case.

Filtered clusters are rewritten with `status` `suppressed`. `filtered.jsonl`
is the audit trail (one object per filtered cluster, including the reason).
Each new filter appends a ledger line with `verdict` `reject`, `reason` set to
that code, and `decided_by` `filter`. Do not rewrite earlier ledger lines. A
`decided_by` that starts with `human:` stays in place, and that cluster remains
a candidate for ledger-match. Mark `complete`.

### ledger-match

Inputs: `findings.jsonl`, and `.autoqa/decisions.jsonl` when it exists.
Output: `findings.jsonl` updated, plus `<runDir>/ledger-match.jsonl`.
Completion is the phase marker.

```bash
npx autoqa ledger-match --run-dir <runDir>
```

Compare open candidates with the ledger before the advocate:

1. **Deterministic identity.** Match on kind, route, component, error
   signature, and lens (exact fingerprint wins when present).
2. **Semantic pass.** Remaining candidates on the same screen are compared by
   claim overlap. `--confirm` is the LLM override:
   `{ "matches": [{ "finding_id": "F-0001", "decision_id": "D-0001" }] }`.
3. **Outcomes.** Matched items are suppressed (`status` `suppressed`,
   `decision_ref` set) and listed under Previously decided, unless a
   `reopen_if` trigger fires (`code_refs_changed` via
   `git diff <commit> -- <code_refs>`, `new_evidence_kind:<kind>`, or
   `severity>=P0|P1|P2`). A reopened item stays open for the advocate with the
   previous decision attached. An opposite-direction proposal against an
   accepted decision is a flip-flop and is auto-rejected without new evidence.
   An accepted item that reappears is raised as a regression of its original
   decision id. A missing ledger holds nothing back. Never reopen a
   `decided_by` that starts with `human:`. Mark `complete`.

### advocate

Inputs: findings still open after ledger-match.
Role: advocate. This is a separate subagent with a fresh context. It is not a
tester, not the design reviewer, and not the judge.

Show it the finding and the evidence, not the reviewer's private notes. It
gets read-only repo access, `git log` and `git blame` for the cited code,
`by-design.md`, `app-model.md`, and the decision ledger. Read
`.autoqa/product-summary.md` when it exists. That summary is product context
(features, loops, mechanics, and ledger ids), not a verdict. Its driver slot is
`advocate` only. Batch findings per screen, or per nav-graph node when the
graph has that screen.

Follow [references/advocate.md](./references/advocate.md). Exactly one
evidence-backed position per finding, and at most one rebuttal. If the finding
already has an advocate case, keep it. If the current ledger line for that
fingerprint is not a reopen, do not write a new position. On a design pass,
every radical item is in this set. A `defaultVerdict` of `defer-human` is
taste-only: leave the verdict to the judge. Do not file new findings and do
not append ledger lines.

```bash
npx autoqa advocate --run-dir <runDir>
```

The command writes `<runDir>/advocate.jsonl` and copies `position`, `argument`,
and `evidence` onto the finding. A candidate with a case becomes `contested`.
Output with no checkable evidence is rejected and not written. Dispatch only
findings that survive filtering with severity at least `advocateMinSeverity`
(default P2). Radical items qualify at any severity and still use a call. If
nothing remained open, mark `complete` without dispatching. Otherwise mark
`complete` after every open finding has a case or was held by the ledger.

### adjudicate

Inputs: each finding the advocate examined, plus that advocate's case.
Role: judge. This is a separate subagent with a fresh context. The judge did
not write the finding and did not write the advocate's case.

Read `.autoqa/product-summary.md` when it exists. It is the same product context
the advocate sees (features, loops, mechanics, and ledger ids), not a verdict.

Run:

```bash
npx autoqa adjudicate --run-dir <runDir>
```

Output: append one line per verdict to `.autoqa/decisions.jsonl` (create the
file if it is absent). Never rewrite earlier lines. The line shape is in
[references/artifact-contract.md](./references/artifact-contract.md) and
[references/decisions-schema.md](./references/decisions-schema.md). The
command also writes `<runDir>/adjudicate.jsonl` and updates each finding's
`status` and `decision_ref`.

Check the line before appending. An invalid line is rejected and is not
written. The same id can gain later lines. `npx autoqa decisions show <id>`
prints that history. A person supersedes a verdict with
`npx autoqa decisions override <id> <verdict> --reason "<reason>"`, which
appends a line and is shown as final, or reopens it with
`npx autoqa decisions reopen <id>`. Do not write `decided_by` `human:<name>`
from the judge. When the same rejection reason is current on 3 or more
decisions, `npx autoqa decisions list` suggests a `by-design.md` line. Do not
edit that file unless a person asks.

Each verdict is `accept`, `accept-modified`, `reject`, `defer-human`, or
`needs-evidence`. At most one reviewer rebuttal and at most one
`needs-evidence` retest, then a final verdict that is not `needs-evidence`.
On a design pass, a taste-only finding (`defaultVerdict` `defer-human`) keeps
that default. Record it on the ledger line. Do not overturn a human ledger
line. The judge follows
[references/adjudicate.md](./references/adjudicate.md). Mark `complete`. An
existing ledger from an older run is not completion.

### pushback-eval

When the advocate prompt, judge rubric, ledger-match rules, or labelled
fixtures change, run the pushback quality eval on the buggy-shop set:

```bash
npx autoqa pushback-eval
```

It walks `examples/buggy-shop/.autoqa/pushback-labels.json` through
ledger-match → advocate → adjudicate for 3 rounds and prints a scorecard
(real-bug concede rate, real-bug acceptance, rejection precision, flip-flop
count). Exit non-zero when real-bug acceptance is below 90% or flip-flops
are above 0.

### report

Inputs: `findings.jsonl`, `.autoqa/decisions.jsonl`, `filtered.jsonl` when it
exists, and `timeline.jsonl` on a qa pass.
Outputs: `<runDir>/report.md` and `<runDir>/report.html`.

Run:

```bash
npx autoqa report --run-dir <runDir>
```

When `findings.jsonl` holds schema findings, the command writes both files and
does not append ledger lines. `report.html` is a single self-contained file
that opens offline in a browser. Its main table is sortable and filterable,
with columns for severity, title, what happened, why it matters, fix, risks,
and decision. A contested finding shows a contested badge. Expanding a row
shows the repro steps, the screenshot strip (with a lightbox), netlog and log
excerpts, the scenario context, the advocate's case, and the judge's
rationale. Rows link to evidence files. Every finding includes what happened,
why it matters, the fix, and the risks.

The main table lists accepted findings, contested findings, and findings still
pending a verdict. Put rejected items (with the reason), deferred-to-human
items, and previously decided items in their own sections. Filtered-out items
stay in an appendix. On a qa pass, use the finding sections of the autoqa-cuj
[triage rubric](../autoqa-cuj/references/triage-rubric.md) for severity and
evidence, after adjudication rather than instead of it.

On a design pass, also write the interactive review. This reads the findings
already on disk and does not rewrite them:

```bash
npx autoqa design-review --html --run-dir <runDir>
```

`design-review-shots/design-review.html` opens offline. The assessment is at
the top. The navigation graph is clickable: a node shows that screen's
findings, the before/after pair for a tactical fix, and the mockup for a
radical redesign. The advocate's counter-case screenshots sit next to those
views. Filters cover tier, dimension, and verdict. The capture phase does not
write this file.

Mark `complete`.

## Run controls

Read `<runDir>/budget.json` when it exists. `npx autoqa start --quick` and
`npx autoqa budget plan --quick` use the quick preset. Its stated wall-clock
limit is 3 minutes (180000 ms). The deep preset is the default.

Caps:

- `maxSubagents` — tester or reviewer subagents started for this run. Extra
  slots are not started.
- `screenshotsPerSlot` — `shot` refuses another capture after this many PNGs
  on that slot.
- `wallClockMs` — stop when `deadlineAt` has passed.
- `advocateMinSeverity` — dispatch the advocate only for findings at least
  this severe. P0 is the most severe. The default threshold is P2, so P0, P1,
  and P2 qualify. A radical finding (`radical: true`, or `kind`, `review`,
  `change`, or `lens` of `radical`) qualifies at any severity.
- `maxAdvocateCalls` — do not dispatch the advocate more than this many times
  in the run. Radical findings still count toward the cap.

`npx autoqa budget plan` writes `advocate-queue.json` with the findings that
may be sent to the advocate. `npx autoqa budget summary --run-dir <runDir>`
writes `summary.json` with `durationMs`, `screenshotCount`, and `findingCount`.

## Stop

If this skill started the harness, stop it after `report`:

```bash
npx autoqa stop
```

Tell the human the report paths and how many findings were accepted, rejected,
deferred, and previously decided.
