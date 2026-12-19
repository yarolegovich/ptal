# PTAL CLI

Reference for the `ptal` binary. Run **`npx ptal ui`** directly in your project
directory to browse saved reports, the Product Book, the mind map, and `.ptal/`
knowledge files. The remaining commands are internal utilities invoked by the
`/ptal`, `/ptal-design`, `/ptal-redesign`, and `/ptal-mind-map` skills — see
the [README](../README.md) for those workflows.

Requires **Node.js >= 22**.

## Commands

| Command | Description |
| :--- | :--- |
| `ptal init [--kind web\|api\|cli] [--inspect] [--dir <path>] [--force]` | Analyze repo (`--inspect`) for interactive first-time persona bootstrapping, or scaffold `ptal.config.mjs`, `.ptal/{personas.mjs,by-design.md,journeys.md,rounds.md}`, and `.ptal/rejections.md`. |
| `ptal doctor [--config <path>]` | Preflight Node.js, Playwright Chromium (`web` targets only), free ports, config, and backend/frontend reachability. |
| `ptal skills install [--target .claude/skills\|.agents/skills] [--dir <path>]` | Copy the bundled skills (`ptal`, `ptal-design`, `ptal-redesign`, `ptal-mind-map`, `ptal-cuj`, `ptal-verify`, `ptal-advocate`, `ptal-adjudicate`) into `.claude/skills` and `.agents/skills`. |
| `ptal start [--config <path>] [--url <url>] [--kind web\|api\|cli] [--fault-seed <n>] [--recheck] [--no-wildcard] [--wall-clock <Ns\|Nm>] [options]` | Run `doctor`, optional `smoke` check, start backend/frontend/proxy (or `api`/`cli` sandboxes), compute `<runDir>/round-plan.json` (behavioral personas + git-diff wildcard context), and optionally discover open issues (`--recheck`). **Do not run writes against production.** |
| `ptal stop [--config <path>] [--url <url>] [--clean]` | Stop chaos daemon, slot background daemons, and harness processes while preserving artifacts. `--clean` scrubs per-slot `tmp/` and session secrets. |
| `ptal status [--config <path>] [--url <url>]` | Inspect process health, active slots, fault seed, and live `/_ptal/status`. |
| `ptal logs [--config <path>] [--url <url>] [--tail 80] [--errors]` | Tail backend logs, `faults.jsonl`, and `chaos.jsonl`. |
| `ptal faults [status\|<preset>\|fail-next\|clear-rules\|seed <n>] [--seed <n>] [--url <url>] [--verbose\|--json]` | Inspect or live-switch HTTP fault presets (`off`, `flaky`, `transient-503`, `write-500`, `rate-limit-429`, `offline`, `slow`, `hang`, `html-502`, `auth-401`, `custom`), seed the PRNG, or queue one-shot `fail-next` rules. |
| `ptal chaos <start\|once\|status\|stop> [--seed <n>] [--interval 60:180] [--hold 5:30] [--minutes 25] [--faults list]` | Seeded process-level chaos (`server-freeze`, `server-kill`, `server-restart`, `slot-bg-freeze`, `slot-bg-kill`) scoped strictly to active PTAL run PIDs and logged to `chaos.jsonl`. |
| `ptal rounds <list\|plan\|record> [--run-dir <dir>] [--file <path>] [--notes <text>]` | Manage `.ptal/rounds.md`, rotate behavioral personas, and generate `<runDir>/wildcard-context.md` from recent `git log`. |
| `ptal recheck list [--run-dir <dir>] [--query <search>] [--label <name>]` | Optional discovery of open PTAL-filed issues via `gh` for regression rechecking. |
| `ptal capture [--from-shots] [options]` | GET-only sweep across viewports, themes, font scales, and fault states, emitting `design-review-shots/` and `nav-graph.json`. Pass `--from-shots` to deduplicate and build `nav-graph.json` from existing screenshots without crawling. |
| `ptal report [--input <file>] [--run-dir <dir>] [--title <text>] [--out <file>] [--rejections <path>] [--no-serve\|--stop]` | Render a compact interactive HTML report to a unique file under `<tmpdir>/ptal-reports/` (`os.tmpdir()`, never overwrites) and serve it on a random `127.0.0.1` port. Includes light/dark mode, a **CUJs tested** clicker checklist, user-changeable decisions (`fix`, `file issue`, `reject`), an optional per-issue comment field, **Copy decisions**, and auto-appending rejections to `.ptal/rejections.md`. Pass `--design` for the side-by-side design preview (with draggable compare slider, per-change decisions/comments, and **Copy feedback**), `--review` for example CI, or `--stop` to stop tracked background report servers. |
| `ptal ui [--dir <path>] [--port <n>] [--open] [--stop]` | Start a single local hub (default port `4820`, falling back to any free port) in the project directory providing the **Reports browser** (`<tmpdir>/ptal-reports/`), **Product Book**, interactive **Mind Map**, and **Knowledge Base** (`.ptal/rounds.md`, `rejections.md`, `by-design.md`, `journeys.md`, `decisions.jsonl`), with live `/api/reject` and on-demand mind-map building. |
| `ptal mind-map [build\|summary]` | On-demand build of `.ptal/product-map.{json,md,html}` and `.ptal/product-summary.md`. Never runs automatically. |
| `ptal help`, `ptal --version` | Print help or the package version. |

### Rejections log & optional decision ledger

For everyday reviews, PTAL uses the plain-Markdown baseline `.ptal/rejections.md` (created by `ptal init` and appended to when you pick `reject` in the served HTML report).

An optional append-only `.ptal/decisions.jsonl` ledger is also kept for deterministic example CI (`ptal report --review`) and `ptal mind-map` decision nodes (`D-0001`). There is no standalone `ptal decisions` subcommand; edit `.ptal/rejections.md` directly or inspect `.ptal/decisions.jsonl` as JSONL.

### `ptal mind-map`

```text
ptal mind-map [build] [--dir <path>] [--run-dir <path>] [--nav-graph <path>] [--ledger <path>]
ptal mind-map summary [--dir <path>] [--run-dir <path>]
```

The map lives in the target repo and is built **on demand only** (via `/ptal-mind-map`). `product-map.json` is the model (embedding optional `.ptal/product-book.json` editorial sections when present). `product-map.md` is the generated write-up. `product-summary.md` is the short text a newcomer, a reviewer, the solution advocate, or the judge can read. `product-map.html` is a self-contained offline Product Book: hero KPI stats, optional 4-column value-flow concept map + interactive node/decision graph (zoom, pan, filter, node inspector), horizontal first-run strip + area-grouped surface cards with zoom lightbox, gap-annotated circular loop diagrams, optional return-trigger cadence timeline, and plans/pipeline/limits/guardrails + decisions ledger. A decision node uses the ledger id (`D-0001`), not a line number. See `skills/ptal-mind-map/SKILL.md`.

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
| `note [--json <object> \| <text>]` | Append one candidate finding for this slot to `findings.jsonl` (accepts a JSON object via `--json` or stdin, or plain text). |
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

P0 is the most severe, so the default threshold P2 includes P0, P1, and P2. A radical finding (`radical: true`, or `kind` / `review` / `change` / `lens` of `radical`) qualifies at any severity and still uses one advocate call. `ptal start` writes `<runDir>/budget.json` and passes the slot screenshot cap and deadline to each browser driver.

The stated limit for `--quick` is 180000 ms (3 minutes). Use `npx ptal start --quick` (or `--wall-clock 60m` when chaining QA and design review).
