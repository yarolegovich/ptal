# PTAL Internal Utility CLI

Reference for the internal `ptal` binary invoked by PTAL skills. End users do
not need to run these commands directly — see the [README](../README.md) for the
`/ptal`, `/ptal-design`, `/ptal-redesign`, and `/ptal-mind-map` workflows.

Requires **Node.js >= 22**.

## Commands

| Command | Description |
| :--- | :--- |
| `ptal init [--dir <path>] [--force]` | Scaffold `ptal.config.mjs`, `.ptal/{personas.mjs,by-design.md,journeys.md,brand-rubric.md}`, and `.ptal/rejections.md`. |
| `ptal doctor [--config <path>]` | Preflight Node.js, Playwright Chromium, free control/slot/driver ports, config, and backend/frontend reachability. |
| `ptal skills install [--target .claude/skills\|.agents/skills] [--dir <path>]` | Copy the bundled skills (`ptal`, `ptal-design`, `ptal-redesign`, `ptal-mind-map`, `ptal-cuj`, `ptal-verify`, `ptal-advocate`, `ptal-adjudicate`) into `.claude/skills` and `.agents/skills`. |
| `ptal start [--config <path>] [--url <url>] [--wall-clock <Ns\|Nm>] [--run-dir <path>] [--fault-preset <preset>] [--viewport <preset\|WxH>] [--locale <bcp47>] [--color-scheme <light\|dark>] [--no-browsers] [--skip-seed] [--rebuild] [--quick\|--deep]` | Run `doctor`, then start backend/frontend (or attach), the multi-origin proxy, optional seed hook, and per-slot browsers. Pass `--url <url>` to attach directly to an already-running server without a `ptal.config.mjs`. Injects `PTAL_RUN_DIR` into backend/frontend env. **Do not run writes against production.** |
| `ptal stop [--config <path>]` | Stop spawned processes while preserving logs, screenshots, and `manifest.json`. |
| `ptal status [--config <path>]` | Inspect process health, active slots, and live `/_ptal/status`. |
| `ptal logs [--config <path>] [--tail 80] [--errors]` | Tail backend logs and the `faults.jsonl` audit ledger. |
| `ptal faults [status\|<preset>\|fail-next\|clear-rules] [--verbose\|--json]` | Inspect or live-switch fault presets (`off`, `flaky`, `transient-503`, `write-500`, `rate-limit-429`, `offline`, `slow`, `hang`, `html-502`, `auth-401`, `custom`) or queue one-shot `fail-next` rules. Prints a compact 1-line summary by default. |
| `ptal capture [--from-shots] [options]` | GET-only sweep across viewports, themes, font scales, and fault states, emitting `design-review-shots/` and `nav-graph.json`. Pass `--from-shots` to deduplicate and build `nav-graph.json` from existing screenshots without crawling. |
| `ptal report [--input <file>] [--run-dir <dir>] [--title <text>] [--out <file>] [--rejections <path>] [--no-serve]` | Render a compact interactive HTML report to a unique file under `<tmpdir>/ptal-reports/` (`os.tmpdir()`, never overwrites) and serve it on a random `127.0.0.1` port. Includes light/dark mode, a **CUJs tested** clicker checklist, user-changeable decisions (`fix`, `file issue`, `reject`), an optional per-issue comment field, **Copy decisions**, and auto-appending rejections to `.ptal/rejections.md`. Pass `--design` for the side-by-side design preview (with draggable compare slider, per-change decisions/comments, and **Copy feedback**), or `--review` for example CI. |
| `ptal mind-map [build\|summary]` | On-demand build of `.ptal/product-map.{json,md,html}` and `.ptal/product-summary.md`. Never runs automatically. |
| `ptal help`, `ptal --version` | Print help or the package version. |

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

### `ptal mind-map`

```text
ptal mind-map [build] [--dir <path>] [--run-dir <path>] [--nav-graph <path>] [--ledger <path>]
ptal mind-map summary [--dir <path>] [--run-dir <path>]
```

The map lives in the target repo and is built **on demand only** (via `/ptal-mind-map`). `product-map.json` is the model. `product-map.md` is the generated write-up. `product-summary.md` is the short text a newcomer, a reviewer, the solution advocate, or the judge can read. `product-map.html` is a self-contained offline product overview: interactive concept map (zoom, pan, filter, node inspector), grouped screen map with zoom lightbox, circular loop diagrams, and a decisions/mechanics table. A decision node uses the ledger id (`D-0001`), not a line number. See `skills/ptal-mind-map/SKILL.md`.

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
