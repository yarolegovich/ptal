# AutoQA

**Auto-QA & Principal Design Reviewer** — Multi-user isolated CUJ testing, live fault-injection proxy, automated DOM layout auditing, screenshot deduplication, and multi-agent QA / Design Review.

`autoqa` runs multiple concurrent AI tester agents (or scripts) against **one real backend**, giving each slot its own isolated localhost origin (`127.0.0.1:8101..8199`) and its own token-scoped headless Chromium driver. Dedicated chaos slots sit behind a live fault-injection proxy so you can flip between `flaky`, `write-500`, `html-502`, `auth-401`, `hang`, `offline`, and deterministic `fail-next` rules **without restarting browsers or wiping client state**.

A deployed site uses **direct mode**: set `target: { url: 'https://staging.example.com' }`. AutoQA does not start a proxy. Each slot is a separate Playwright context, and auth comes from that slot's `storageState`. **Do not run writes against production.**

Every screenshot automatically captures a paired `.meta.json` sidecar with route, viewport, scroll container geometry, recent network calls (tagged with `X-AutoQA-Fault`), the previous shot, and the action that opened this screen, plus zero-token passive DOM layout audit warnings (`mid-word-wrap`, `small-tap-target`, `horizontal-overflow`, `fixed-bar-occlusion`, `offscreen-alert`). Dedup writes a `design-review-shots/` bundle + `INDEX.md`. `autoqa graph` turns those unique screens into `nav-graph.json`: action-labelled edges with frequency, entry points, and dead ends.

> Read the full 8-agent usability survey and architecture blueprint in [docs/SURVEY-AND-ARCHITECTURE.md](./docs/SURVEY-AND-ARCHITECTURE.md).

---

## Install

Requires **Node.js >= 22**. From a fresh project, three commands install the package, make the skills visible, and run preflight:

```bash
npm i -D github:yarolegovich/autoqa
npx autoqa skills install
npx autoqa doctor
```

`npm i -D github:yarolegovich/autoqa` installs this private git repository (the machine needs read access, via SSH or a GitHub credential helper). If that shorthand cannot authenticate, use `npm i -D git+ssh://git@github.com/yarolegovich/autoqa.git`. To consume a build published to a private registry instead:

```bash
npm i -D autoqa --registry https://your-private-registry.example
```

`npx autoqa skills install` copies the `autoqa` router and the `autoqa-cuj` and `autoqa-design-review` sub-skills into `.claude/skills` and `.agents/skills` of the current project (pass `--dir` for another root). Limit the copy with `--target .claude/skills` or `--target .agents/skills`. Re-running it refreshes those skills and leaves any other skills in place. The package root is also a Claude Code plugin (`.claude-plugin/plugin.json`). Claude Code loads skills from the default `skills/` directory, including from a checkout or from `node_modules/autoqa` via `--plugin-dir`.

`npx autoqa doctor` runs the preflight check before `autoqa start`.

---

## Quickstart

Requires **Node.js >= 22**.

```bash
# 1. Install dependencies & Chromium
npm install
npx playwright install --with-deps chromium

# 2. Initialize autoqa.config.mjs and .autoqa/ templates in your project
npx autoqa init

# 3. Preflight Node, Chromium + system libraries, ports, config, servers, and docs
npx autoqa doctor

# 4. Start the multi-origin proxy cluster & per-slot browsers
npx autoqa start

# 5. Drive an isolated slot from any shell or agent
/tmp/autoqa-<app>/current/slots/user-primary/drive open /
/tmp/autoqa-<app>/current/slots/user-primary/drive fill @1 "ada@example.com"
/tmp/autoqa-<app>/current/slots/user-primary/drive click @2
/tmp/autoqa-<app>/current/slots/user-primary/drive batch '[["open","/"],["fill","@1","ada@example.com"],["click","@2"]]'
/tmp/autoqa-<app>/current/slots/user-primary/drive shot 01-home

# 6. Live-switch network faults on chaos slots (no browser restart)
npx autoqa faults write-500
npx autoqa faults fail-next POST /api/orders html-502
npx autoqa faults offline
npx autoqa faults off

# 7. Inspect backend + fault logs, deduplicate screenshots, build the nav graph, and stop
npx autoqa logs --errors --tail 100
npx autoqa dedup
npx autoqa graph
npx autoqa stop
```

See [examples/basic-web/](./examples/basic-web/) for a local starter configuration, and [examples/deployed-web/](./examples/deployed-web/) for direct mode against a deployed URL.

---

## Architecture Overview

```mermaid
flowchart LR
    Cfg["autoqa.config.mjs\n+ .autoqa/"] --> Harness["Harness Orchestrator\n(src/harness.mjs)"]
    Harness --> Proxy["Multi-Origin + Fault Proxy\n(src/proxy.mjs)"]
    Proxy --> Backend["Single Real Backend"]
    Proxy --> Frontend["Static Dist OR Live Dev Server"]
    Proxy --> Drivers["Per-Slot Playwright Drivers\n(src/driver.mjs + DOM Audit)"]
    Drivers --> Dedup["Screenshot Curator\n(src/dedup.mjs -> INDEX.md)"]
    Dedup --> Graph["Navigation Graph\n(nav-graph.json)"]
    Graph --> Skills["Router skill autoqa\n+ cuj & design-review sub-skills"]
```

- **Zero app-specific hardcoding**: `apiPrefixes`, `healthPaths`, `authPaths`, `writeMethods`, `errorEnvelope`, `bootstrapStorage`, and `frontend` (`static` or `proxy` to Vite/Next/Expo) are all configured in `autoqa.config.mjs`.
- **Survey-hardened driver**: Built directly from usability feedback across 8 QA & visual-review agents — active-layer `inspect` (`@1`, `@2`, …), `click @N` / `fill @N`, interactive-first matching with fail-fast `disabled`, non-draining `errors --all`, `netlog` ring buffer with `X-AutoQA-Fault` attribution, automatic DOM layout auditing on every `shot`, auto-refreshing `@N` refs after navigation, single-round-trip `batch`, and `double-click` / `click-then` race helpers.
- **Direct mode for deployed targets**: `target: { url }` skips the proxy. Slots share that URL and stay isolated because each one has its own Playwright context, seeded from `storageState`.

---

## Deployed targets (direct mode)

```js
export default {
  name: 'my-app',
  target: { url: 'https://staging.example.com' },
  slots: [
    {
      id: 'user-a',
      storageState: './.autoqa/auth/user-a.json',
      journey: 'Read-only browse as account A.',
    },
    {
      id: 'user-b',
      storageState: './.autoqa/auth/user-b.json',
      journey: 'Read-only browse as account B.',
    },
  ],
};
```

`storageState` is a Playwright [storage state](https://playwright.dev/docs/auth) file or object (`cookies` plus `origins` / `localStorage`). Paths are resolved from the config file. Omit it for an anonymous context. A runnable sample pointed at a public page is in [examples/deployed-web/autoqa.config.mjs](./examples/deployed-web/autoqa.config.mjs).

```bash
npx autoqa start
```

In this mode `start`:

- Requires `target.url` to already be up. AutoQA does not launch the site, a backend, or a frontend.
- Opens that URL in one headless browser per slot. Cookies and `localStorage` are not shared across slots.
- Loads each slot's `storageState` into that slot's context before the first navigation.
- Does not start the fault-injection proxy. `autoqa faults` refuses to apply presets or `fail-next` rules.

> **Do not run writes against production.** Direct mode drives a real deployed host. Form submits, deletes, checkouts, and seed hooks change data there. There is no fault proxy in front of those requests. Prefer a staging URL and read-only journeys. Point `target.url` at production only when you intend to modify real data.

`autoqa start` prints that warning. Hosts whose names do not look like staging, dev, test, or local get an extra confirmation line.

---

## CLI Reference

| Command | Description |
|---|---|
| `autoqa init [--dir <path>] [--force]` | Scaffold `autoqa.config.mjs` and `.autoqa/{personas.mjs,by-design.md,journeys.md}` |
| `autoqa doctor [--config <path>]` | Preflight Node.js, Playwright Chromium and system libraries, free control/slot/driver ports, config, backend/frontend reachability, and docs. Runs automatically at the start of `start`. On a machine missing Chromium or its libraries, the output names `npx playwright install --with-deps chromium`. In direct mode, checks the deployed URL and the driver ports. |
| `autoqa start [--config <path>] [--run-dir <path>] [--fault-preset <preset>] [--viewport <preset\|WxH>] [--locale <bcp47>] [--color-scheme <light\|dark>] [--no-browsers] [--skip-seed] [--rebuild]` | Run `doctor`, then start backend/frontend (or attach), the multi-origin proxy, an optional seed hook, and per-slot browsers. With `target.url`, open that deployed URL in one isolated Playwright context per slot (no proxy; auth from `storageState`). Pass `--run-dir` from `autoqa workflow open` so the run folder keeps the artifact contract. |
| `autoqa status` | Inspect process health, active slots, and live `/_autoqa/status` |
| `autoqa faults <preset>` | Live-switch fault preset on the local proxy: `off`, `flaky`, `transient-503`, `write-500`, `rate-limit-429`, `offline`, `slow`, `hang`, `html-502`, `auth-401`, `custom`. Refused in direct mode. |
| `autoqa faults fail-next <METHOD\|*> <PATH\|*> <STATUS\|drop\|hang\|html-502\|delay> [--count N]` | Queue a deterministic one-shot fault rule (takes priority even when preset is `off`) |
| `autoqa faults clear-rules` | Clear all pending `fail-next` rules |
| `autoqa logs [--tail 80] [--errors]` | Tail backend logs and the `faults.jsonl` audit ledger |
| `autoqa dedup [--run-dir <path>] [--out <dir>] [--threshold 0.98]` | Deduplicate screenshots (exact + perceptual hash) and emit `design-review-shots/` + `INDEX.md` |
| `autoqa graph [--run-dir <path>] [--out <dir>] [--threshold 0.98]` | Build `nav-graph.json` from unique screens. Edges carry the transition action and its frequency. Entry points and dead ends are flagged. |
| `autoqa stop` | Stop all spawned processes while keeping logs, screenshots, and `manifest.json` |
| `autoqa workflow` | Show the run-folder artifact contract (`app-model.md` through `report.md` / `report.html`) and the append-only `.autoqa/decisions.jsonl` ledger. `open`, `status`, `next`, and `mark` resume `/autoqa qa` or `/autoqa design`. The advocate and the judge are separate subagents. |

### Per-Slot Driver Commands (`<runDir>/slots/<slot>/drive`)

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
| `press <key>` / `scroll [dy]` / `back` / `reload` | Keyboard, nested-ScrollView-aware scrolling, and navigation |
| `wait <ms> \| --text <t> \| --gone <t> \| --idle` | Bounded wait primitives |
| `shot <name> [--full]` | Capture `<name>.png` + `<name>.meta.json` sidecar (route, viewport, scroll metrics, recent network, layout audit warnings, `prevShot`, and the transition action) |
| `audit` | Run the passive DOM layout & chaos auditor on the current view |
| `netlog [limit] [--errors] [--json]` | Inspect recent HTTP requests with status, timing, `X-AutoQA-Fault` attribution, and capped error preview |
| `errors [--all\|--since-last\|--clear]` | Non-draining error log (`--all` returns full session history) |
| `eval <js>` / `where` | Evaluate JS in page / print current URL and title |

`open`, `back`, `reload`, and any click that changes the URL silently re-run `inspect`, so `open /` followed by `fill @1` targets the current layer. A stale `@N` returns that refreshed list together with the error.

`batch` accepts a JSON array of argv lists (`[["open","/"],["fill","@1","hi"]]`), command strings, `{cmd,args}` objects, or stdin (the same JSON, or one command per line). Add `--json` to print the step report as JSON. `double-click @3 --gap-ms 50` and `click-then @3 --after-ms 150 @2` issue the two clicks inside one command so the gap stays under a CLI round trip.

### Viewport Presets

`iphone-se` (`375×667`), `iphone-15` (`390×844`, default), `pixel-8` (`412×915`), `desktop-1440` (`1440×900`), or any custom `WxH` (e.g. `1280x800`).

---

## Portable Agent Skills

`autoqa` ships a router skill and two sub-skills under `skills/`:

- **[skills/autoqa/SKILL.md](./skills/autoqa/SKILL.md)** — Entry point (`/autoqa qa`, `/autoqa design`). Runs the phases in order, including ledger-match, advocate, and adjudicate, and owns the artifact contract.
- **[skills/autoqa-cuj/SKILL.md](./skills/autoqa-cuj/SKILL.md)** — Execute phase: multi-user CUJ and chaos testing, with [triage-rubric.md](./skills/autoqa-cuj/references/triage-rubric.md).
- **[skills/autoqa-design-review/SKILL.md](./skills/autoqa-design-review/SKILL.md)** — Capture phase: principal design review of deduplicated screens and DOM audit telemetry across 6 design dimensions, with concrete **Before → After** specs.

---

## Testing

```bash
npm test
```

Runs Node's built-in test runner (`node --test test/*.test.mjs`) with zero external services required.

## License

[MIT](./LICENSE)
