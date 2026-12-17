# PTAL CLI

Command reference for the `ptal` binary. The 10-minute workflow, the Vite + API setup, and review rounds are in the [README](../README.md).

Requires **Node.js >= 22**.

## Commands

| Command | Description |
|---|---|
| `ptal init [--dir <path>] [--force]` | Scaffold `ptal.config.mjs` and `.ptal/{personas.mjs,by-design.md,journeys.md,brand-rubric.md}`. Also creates an empty `.ptal/decisions.jsonl`. An existing ledger is never overwritten. |
| `ptal discover [--config <path>] [--dir <path>] [--url <url>] [--run-dir <path>] [--depth N] [--max-pages N]` | Read the README, router definitions, and API schema, then breadth-first crawl from `/` using inspect. Writes `.ptal/app-model.md` (screens, entities, roles, permissions, key states) and `<runDir>/app-model.md` when `--run-dir` is set. Sends GET only. Scaffolds `.ptal/brand-rubric.md` when it is missing. |
| `ptal capture [--config <path>] [--dir <path>] [--url <url>] [--run-dir <path>] [--scenarios <path>] [--viewports <list>] [--themes light,dark] [--font-scales 1,1.25] [--states ready,empty,loading,error] [--depth N] [--max-pages N]` | Design sweep without QA testers. Crawls from `/`, or replays `open` and GET `click` steps from a scenario file. Covers viewports, light/dark, and font scales. Empty, loading, and error states use the fault presets `offline`, `slow`, and `html-502`. Sends GET only. Writes `shots/`, a deduplicated `design-review-shots/` bundle, and `nav-graph.json`. |
| `ptal scenarios [--config <path>] [--dir <path>] [--run-dir <path>] [--model <path>] [--force]` | Read the app model and write journeys, personas, and ranked scenarios. Includes at least one case where users interact: actors, ordered steps per actor, sync points, and the effect across users (A invites → B sees the invite). Ranked by risk, value, and coverage. Personas export `defaultSlots()` for `start`. Does not start a run. Edit the files before execution. Existing files stay unless they are the init scaffold or `--force` is set. |
| `ptal doctor [--config <path>]` | Preflight Node.js, Playwright Chromium and system libraries, free control/slot/driver ports, config, backend/frontend reachability, and docs. Runs automatically at the start of `start`. On a machine missing Chromium or its libraries, the output names `npx playwright install --with-deps chromium`. In direct mode, checks the deployed URL, the fault-control port, and the driver ports. |
| `ptal start [--config <path>] [--run-dir <path>] [--fault-preset <preset>] [--viewport <preset\|WxH>] [--locale <bcp47>] [--color-scheme <light\|dark>] [--no-browsers] [--skip-seed] [--rebuild] [--quick\|--deep]` | Run `doctor`, then start backend/frontend (or attach), the multi-origin proxy, an optional seed hook, and per-slot browsers. With `target.url`, open that deployed URL in one isolated Playwright context per slot (no proxy; auth from `storageState`). Pass `--run-dir` from `ptal workflow open` so the run folder keeps the artifact contract. `--quick` uses the 3 minute (180000 ms) budget. **Do not run writes against production.** |
| `ptal status [--config <path>]` | Inspect process health, active slots, and live `/_ptal/status` |
| `ptal faults [status]` | Show the live fault preset and pending `fail-next` rules. In direct mode this reads the in-browser fault control server. |
| `ptal faults <preset>` | Live-switch the fault preset on fault-injected slots: `off`, `flaky`, `transient-503`, `write-500`, `rate-limit-429`, `offline`, `slow`, `hang`, `html-502`, `auth-401`, `custom`. Local mode updates the proxy. Direct mode updates the in-browser engine, including cross-origin APIs, and records `faults.jsonl` with `X-PTAL-Fault`. `custom` accepts `--rate`, `--status`, `--delay`, `--path`, `--methods`, `--drop`, `--hang`, and `--html`. |
| `ptal faults fail-next <METHOD\|*> <PATH\|*> <STATUS\|drop\|hang\|html-502\|delay> [--count N] [--delay MS]` | Queue a deterministic one-shot fault rule. It takes priority even when the preset is `off`. |
| `ptal faults clear-rules` | Clear all pending `fail-next` rules |
| `ptal logs [--config <path>] [--tail 80] [--errors]` | Tail backend logs and the `faults.jsonl` audit ledger. In direct mode, tail `faults.jsonl` and per-slot driver logs (there is no backend log). |
| `ptal dedup [--run-dir <path>] [--out <dir>] [--threshold 0.98]` | Deduplicate screenshots (exact + perceptual hash) and emit `design-review-shots/` + `INDEX.md` |
| `ptal graph [--run-dir <path>] [--out <dir>] [--threshold 0.98]` | Deduplicate, then write `design-review-shots/nav-graph.json`. Edges are labelled with the transition action and its frequency. Entry points and dead ends are flagged. |
| `ptal design-review [--run-dir <path>] [--out <dir>] [--threshold 0.98] [--check] [--captures] [--html] [--file <path>] [--ledger <path>] [--findings <path>]` | Review each screen and each graph edge. Writes `design-findings.json` (`tier` `tactical` or `radical`, each with `direction`) and a one-page `design-assessment.md`. Radical items go through the solution advocate. A taste-only dispute defaults to `defer-human`. `--check` validates an existing file against `nav-graph.json`. `--captures` requires a before/after pair on each tactical finding and a rendered mockup on each radical finding, then writes those paths. `--html` writes `design-review.html` from the findings already on disk and does not rewrite them. The page opens offline: the assessment, a clickable navigation graph, a before/after slider or side-by-side for each tactical fix, the mockup for each radical redesign, the advocate's counter-case screenshots beside those views, and filters for tier, dimension, and verdict. |
| `ptal finding add [--run-dir <dir>] [--slot <id>] [--json <object>]` | Append one candidate to `<runDir>/findings.jsonl`. Invalid findings are rejected and not written. Schema: `skills/ptal/references/findings-schema.md`. |
| `ptal decisions list\|show\|override\|reopen\|export\|init` | Append-only `.ptal/decisions.jsonl`. `show <id>` prints history. `override <id> <verdict> --reason <text>` appends a final human line. `reopen <id>` appends a reopen. `export` writes Markdown. `init` creates an empty ledger and does not overwrite one. A rejection reason current on 3 or more decisions is suggested as a `by-design.md` line. |
| `ptal product-map [build\|summary\|answer]` | Write `.ptal/product-map.json`, `product-map.md`, `product-map.html`, and `product-summary.md`. Nodes are features, screens, loops, mechanics, and decisions (ledger id `D-0001`). Edges are `depends-on`, `part-of`, `decided-by`, and `affects`. Seeded from `app-model.md` and `nav-graph.json`, then refreshed when a decision is appended. The HTML file opens offline. `summary` prints the get-up-to-speed text. `answer --question` reads only that summary. |
| `ptal verify [--run-dir <dir>] [--scenarios <file>] [--json]` | Check each scenario's screenshots in order against the expected state (content, data from other users, error states). Append candidate findings with screenshot evidence. Does not write the decision ledger. |
| `ptal timeline [--run-dir <path>] [--slot <id>] [--json]` | Merge driver actions, netlog, console errors, the server log, and faults into one time-ordered stream. Writes `<runDir>/timeline.jsonl`. `--slot` prints that slot; server lines that name no slot stay. |
| `ptal timeline analyze [--run-dir <path>] [--slot <id>] [--json]` | Append candidate findings for slow actions (more than 1s with no feedback), silent failures, retry storms, real backend errors (not injected), and surprising redirects. Status stays `candidate`. |
| `ptal findings merge [--run-dir <dir>] [--ledger <path>] [--by-design <path>] [--confirm <file>] [--dry-run] [--json]` | Cluster candidates by route, component, and error signature. Duplicates across slots collapse to one finding that lists every affected slot. The filter gate writes `filtered.jsonl` and appends lightweight `reject` lines (`decided_by: filter`) for `by-design`, `graceful-fault`, `nitpick`, `edge-case`, and `no-evidence`. Thresholds are `filter` in `ptal.config.mjs`. `--dry-run` prints the proposal. `--confirm` is the LLM pass. Ledger match runs after merge. |
| `ptal ledger-match [--run-dir <dir>] [--app-dir <path>] [--ledger <path>] [--confirm <file>] [--json]` | Match open candidates against `.ptal/decisions.jsonl` before the advocate. Deterministic identity (kind, route, component, error signature, lens) first; remaining same-screen candidates use a semantic pass (`--confirm` is the LLM override). Suppresses previously decided items, evaluates `reopen_if`, auto-rejects opposite-direction flip-flops without new evidence, and raises regressions of accepted decisions. Human lines are never reopened. Writes `<runDir>/ledger-match.jsonl`. |
| `ptal advocate [--run-dir <dir>] [--app-dir <path>] [--ledger <path>] [--by-design <path>] [--json]` | Solution advocate. Exactly one evidence-backed position per open finding, and at most one rebuttal. Writes `advocate.jsonl`, copies the case onto the finding, and marks a candidate `contested`. Uses the read-only `advocate` slot and batches per screen. Does not append ledger lines. A case with no checkable evidence is rejected. |
| `ptal adjudicate [--run-dir <dir>] [--app-dir <path>] [--ledger <path>] [--by-design <path>] [--json]` | Orchestrator adjudication. Judges each finding the advocate examined with the ordered rubric. Appends one ledger line per verdict (`decided_by` `judge`), updates finding `status` and `decision_ref`, and writes `adjudicate.jsonl`. At most one reviewer rebuttal and one `needs-evidence` retest. Human ledger lines are never overturned. |
| `ptal pushback-eval [--app-dir <path>] [--labels <file>] [--runs N] [--json] [--keep]` | Pushback quality evals on the labelled buggy-shop set (`examples/buggy-shop/.ptal/pushback-labels.json`). Runs ledger-match → advocate → adjudicate for N rounds (default 3) and prints a scorecard: real-bug concede rate, real-bug acceptance, rejection precision, and flip-flop count. Exits 1 when real-bug acceptance is below 90% or flip-flops are above 0. Use on changes to the advocate/judge skills or prompts. |
| `ptal report [--config <path>] [--run-dir <path>] [--ledger <path>] [--findings] [--review] [--expect-no-new]` | Write `report.md` and a self-contained `report.html` from `findings.jsonl`: a sortable, filterable table (severity, title, what happened, why it matters, fix, risks, decision), a contested badge, and drill-down to repro steps, screenshots, netlog, logs, the scenario, the advocate's case, and the judge's rationale. Rejected, deferred to human, and previously decided are separate sections. Filtered items stay in an appendix. This path does not append ledger lines. `--review` judges `.ptal/review.json` instead and appends new verdicts. `--expect-no-new` fails when that judge raises anything already decided. |
| `ptal stop [--config <path>]` | Stop all spawned processes while keeping logs, screenshots, and `manifest.json` |
| `ptal skills install [--target .claude/skills\|.agents/skills] [--dir <path>]` | Copy the `ptal`, `ptal-cuj`, `ptal-verify`, and `ptal-design-review` skills into `.claude/skills` and `.agents/skills` (both, unless `--target` is set). Re-running refreshes those skills and leaves any other skills in place. |
| `ptal workflow` | Show the run-folder artifact contract (`app-model.md` through `report.md` / `report.html`) and the append-only `.ptal/decisions.jsonl` ledger. Subcommands below resume `/ptal qa` or `/ptal design`. The advocate and the judge are separate subagents. |
| `ptal budget [show\|plan\|summary]` | Resolve the quick or deep run budget. Caps are max subagents, screenshots per slot, wall-clock time, an advocate severity threshold, and advocate calls per run. `summary` writes `durationMs`, `screenshotCount`, and `findingCount`. |
| `ptal help`, `ptal --version` | Print help, or the package version. |

### `ptal capture`

```text
ptal capture [--config <path>] [--run-dir <path>] [--url <url>]
ptal capture --scenarios <file> [--run-dir <path>]
```

Default matrix: `iphone-15` and `desktop-1440`, `light` and `dark`, font scales `1` and `1.25` (16px and 20px). States: `ready` (`off`), `empty` (`offline`), `loading` (`slow`), `error` (`html-502`). Crawl edges are the GET link that first reached each page. `--scenarios` replays that file instead, and refuses `fill`, `submit`, and other writes.

### `ptal timeline`

```text
ptal timeline [--run-dir <path>] [--slot <id>] [--json]
ptal timeline analyze [--run-dir <path>] [--slot <id>] [--json]
```

The driver appends actions, responses, and console errors to `<runDir>/slots/<slot>/trace.jsonl`. `timeline` merges that trace with `server.log` and `faults.jsonl`, writes `<runDir>/timeline.jsonl`, and prints the stream. `analyze` appends candidate findings only. The checks are in `skills/ptal/references/timeline.md`. A planted slow endpoint (a request and its action each taking more than 1s, with no console error) becomes a `ux` candidate. It is not a verdict.

### `ptal workflow`

```text
ptal workflow
ptal workflow phases [--mode qa|design]
ptal workflow open [--config <path>] [--dir <path>] [--run-dir <path>]
ptal workflow status --mode qa|design [--config <path>] [--dir <path>] [--run-dir <path>] [--json]
ptal workflow next --mode qa|design [--config <path>] [--dir <path>] [--run-dir <path>] [--json]
ptal workflow mark <phase> <pending|in-progress|complete|skipped> --mode qa|design
      [--config <path>] [--dir <path>] [--run-dir <path>] [--note <text>]
```

`qa` runs understand → scenarios → execute → verify → findings → timeline → merge-filter → ledger-match → advocate → adjudicate → report.

`design` runs understand → capture → findings → merge-filter → ledger-match → advocate → adjudicate → report.

Pass the printed run directory to `ptal start --run-dir`. A qa pass does not mark the design pass complete.

### `ptal decisions`

```text
ptal decisions list [--ledger <path>] [--dir <path>] [--all] [--json]
ptal decisions show <id> [--ledger <path>] [--dir <path>] [--json]
ptal decisions override <id> <verdict> --reason <text> [--by <name>] [--rationale <text>]
ptal decisions reopen <id> [--reason <text>] [--by <name>]
ptal decisions export [--out <file>] [--ledger <path>] [--dir <path>]
ptal decisions init [--dir <path>]
```

The ledger is `.ptal/decisions.jsonl` in the target repo. Each command appends a line or reads the file. Nothing rewrites an earlier line. `show` prints every line for that id, oldest first. The last line is the current verdict. `override` appends a `decided_by` `human:<name>` line and list/show mark it final. `reopen` appends a human reopen, which is not final, so a later judge line can continue the same id. `init` creates an empty file and leaves an existing ledger untouched, including when `ptal init --force` rewrites the other scaffold files.

`list` and `export` suggest a `by-design.md` line when the same rejection `reason` is the current verdict on 3 or more decisions. They do not write `by-design.md`. The fingerprint function is `computeFingerprint`. The same finding fields, including `direction`, produce the same fingerprint on a later run. Schema: `skills/ptal/references/decisions-schema.md`.

### `ptal product-map`

```text
ptal product-map [build] [--dir <path>] [--run-dir <path>] [--nav-graph <path>] [--ledger <path>]
ptal product-map summary [--dir <path>]
ptal product-map answer --question <text> [--dir <path>]
```

The map lives in the target repo. `product-map.json` is the model. `product-map.md` is the generated write-up. `product-summary.md` is the short text a newcomer, a reviewer, the solution advocate, or the judge can read. `product-map.html` is one offline file: zoom, pan, filter by node type, and select a node to see decisions, findings, and screenshots. A decision node uses the ledger id (`D-0001`), not a line number. `answer` reads only the summary file. Optional `.ptal/product-questions.json` seeds questions whose answers already appear in that summary. Schema: `skills/ptal/references/product-map.md`.

### Per-slot driver commands (`<runDir>/slots/<slot>/drive`)

| Command | Description |
|---|---|
| `open <path>` | Navigate to a path on the slot's isolated origin and silently refresh `@N` refs |
| `inspect [--json]` | List visible active-layer interactive controls with `@1`, `@2`, … ref handles, roles, labels, placeholders, values, `disabled`/`selected`, and rects |
| `text [maxChars]` | Extract visible active-layer text (filtering hidden SPA tabs/modals) |
| `click <@ref\|text> [--exact] [--role <r>] [--nth n]` | Click by `@ref`, interactive role, text, `--testid`, or `--css` (fails fast on `disabled`) |
| `double-click <@ref\|text> [--gap-ms n]` | Click twice, `n` milliseconds apart (default 50), for double-tap races |
| `click-then <@ref\|text> [--after-ms n] <@ref\|text>` | Click the first target, wait `n` ms (default 150), then click the second |
| `fill <@ref\|label\|ph> <value>` | Fill an input/textarea by `@ref`, label/placeholder, `--testid`, or `--css` |
| `batch [json] [--json]` | Run many commands in one round trip. Pass a JSON list, or pipe JSON / one command per line on stdin |
| `press <key>` / `scroll [dy]` / `back` / `reload` | Keyboard, nested-scroll-container-aware scrolling, and navigation |
| `wait <ms> \| --text <t> \| --gone <t> \| --idle` | Bounded wait primitives |
| `inject-css <file> [--finding DF-0001]` | Inject a CSS file into the live page. The next `shot` is the after screenshot and keeps the same route, viewport, slot, locale, and color scheme. |
| `patch [--css <file>] [--dom <file>] [--finding DF-0001]` | Apply a CSS and/or DOM change. `patch <file.css>`, `patch <file.json>`, or stdin JSON (`css` plus `dom` operations) do the same. A DOM operation has a `selector` and `text`, `attributes`, `style`, or `hidden`. The patch stays applied across `open`, `back`, `reload`, and `viewport`, so a later shot can show a regression on another screen or viewport. |
| `patch --clear` | Remove the live patch and reload the page. |
| `viewport <preset\|WxH>` | Resize the live page (`iphone-se`, `iphone-15`, `pixel-8`, `desktop-1440`, or `WxH`). The next shot records that viewport. |
| `mockup <html> [--css <file>] --finding DF-0001 [--shot <name>]` | Render an HTML/CSS mockup, write a `capture: mockup` screenshot, and restore the live page. |
| `shot <name> [--full] [--finding DF-0001]` | Capture `<name>.png` + `<name>.meta.json` sidecar (route, viewport, scroll metrics, recent network, layout audit warnings, `prevShot`, and the transition action). A successful write stores a capped JSON body on `recentNetwork[].json`. `activeFaultPreset` and `pendingFailNextRules` are set only on fault-injected slots. Refuses when the slot's screenshot cap is already used or the run deadline has passed. With a patch applied, `capture` is `after` and `patch` records the finding. After shots and mockups do not advance the navigation chain. |
| `audit` | Run the passive DOM layout and chaos auditor on the current view |
| `netlog [limit] [--errors] [--json]` | Inspect recent HTTP requests with status, timing, `X-PTAL-Fault` attribution, and capped error preview |
| `errors [--all\|--since-last\|--clear]` | Non-draining error log (`--all` returns full session history) |
| `eval <js>` / `where` | Evaluate JS in the page / print current URL and title |
| `note --json <object>` | Append one candidate finding for this slot. `--json` is the object, or stdin when the flag has no value. Free prose is rejected. |
| `sync signal <name>` | Publish `<name>` on the control server for the other slots. An invite uses `invited`. A second signal keeps the first slot. |
| `sync wait <name> [--timeout <ms>]` | Block until `<name>` has been signaled, then continue. Returns immediately when it already was. Default timeout is 30000ms (maximum 120000). |

`open`, `back`, `reload`, and any click that changes the URL silently re-run `inspect`, so `open /` followed by `fill @1` targets the current layer. A stale `@N` returns that refreshed list together with the error.

`batch` accepts a JSON array of argv lists (`[["open","/"],["fill","@1","hi"]]`), command strings, `{cmd,args}` objects, or stdin (the same JSON, or one command per line). Add `--json` to print the step report as JSON. `double-click @3 --gap-ms 50` and `click-then @3 --after-ms 150 @2` issue the two clicks inside one command so the gap stays under a CLI round trip.

Screenshots are written to `<runDir>/shots/<slot>/`.

`sync signal` and `sync wait` let parallel slots coordinate on the control server without the orchestrator relaying a message. The waiting slot blocks, then opens the screen that should show the other user's change (A signals `invited`, B waits, then B opens the inbox). Each signal and wait appends one JSON line to the shared `<runDir>/scenario.log`.

### Viewport presets

`iphone-se` (`375×667`), `iphone-15` (`390×844`, default), `pixel-8` (`412×915`), `desktop-1440` (`1440×900`), or any custom `WxH` (e.g. `1280x800`).

## Run budgets

`quick` and `deep` cap a run. The default is `deep`. Set `budget.preset` in `ptal.config.mjs`, or pass `--quick` / `--deep`. Numeric flags override the preset: `--max-subagents`, `--screenshots-per-slot`, `--wall-clock-ms` (or `--wall-clock 3m`), `--advocate-severity`, and `--max-advocate-calls`.

| Preset | Subagents | Screenshots / slot | Wall clock | Advocate |
|---|---:|---:|---:|---|
| `quick` | 2 | 4 | 180000 ms | severity at least P1, 2 calls |
| `deep` | 8 | 40 | 1800000 ms | severity at least P2, 24 calls |

P0 is the most severe, so the default threshold P2 includes P0, P1, and P2. A radical finding (`radical: true`, or `kind` / `review` / `change` / `lens` of `radical`) qualifies at any severity and still uses one advocate call. `start` writes `<runDir>/budget.json`. `budget plan` also writes `advocate-queue.json` and a budgeted `summary.json`. `budget summary --run-dir <runDir>` recounts `durationMs`, `screenshotCount`, and `findingCount` from the run folder.

The stated limit for `--quick` is 180000 ms. `npx ptal budget plan --quick --dir examples/basic-web` finishes inside that limit.
