# PTAL — Please Take Agentic Look

PTAL (Please Take Agentic Look) is agentic QA and design review for real web apps. Each slot gets its own browser and its own localhost origin, and those browsers share one backend. On a local app, a fault-injection proxy can fail that backend's API without restarting the page.

## Run a QA pass / design review in your repo in 10 minutes

Install the package and skills, run `npx ptal doctor`, then ask your agent for `/ptal qa` (a functional and resilience pass) or `/ptal design` (a design review).

```bash
npm i -D github:yarolegovich/ptal
npx ptal skills install
npx ptal doctor
```

Requires **Node.js >= 22**. Doctor checks Node, Chromium, ports, `ptal.config.mjs`, the Vite app and the API (or that `start` will launch them), and `.ptal/journeys.md`, `.ptal/by-design.md`, and `.ptal/brand-rubric.md`. A Vite app needs the config in [Integrate a Vite + API app](#vite-api) before those checks can pass. `npx ptal init` writes the config and those files.

When doctor prints `[ptal] all checks passed`, start a round from the agent that can see the installed skills:

```text
/ptal qa
```

The `ptal` router runs the phases in order, starts the harness, and writes `report.html` in the run directory. Ask for `/ptal design` when you want a screen review of the same app. The [artifact walkthrough](#artifact-walkthrough) is what that round leaves on disk. Command details are in [docs/cli.md](docs/cli.md). The same story is on the [docs site](docs/index.html).

<a id="artifact-walkthrough"></a>
## Artifact walkthrough

A pass writes these files, in order. `npx ptal workflow open` prints the run directory. Pass that path to `npx ptal start --run-dir <runDir>` so the harness and the report share one folder. `/ptal qa` and `/ptal design` do this for you.

| Order | File | Mode | What it contains |
|---|---|---|---|
| 1 | `app-model.md` | qa, design | What the product is, who it is for, the screens, entities, roles, permissions, and key states. `ptal discover` writes it from a read-only crawl |
| 2 | `scenarios.md` | qa | Critical journeys ranked by risk, value, and coverage, including one case where two actors interact. `ptal scenarios` writes it from the app model |
| 3 | `findings.jsonl` | qa, design | One JSON object per candidate line. Later phases update this file in place |
| 4 | `timeline.jsonl` | qa | Time-ordered driver actions, requests, console errors, server log, faults, and finding ids. `ptal timeline analyze` appends candidate UX findings |
| 5 | `report.md` | qa, design | Accepted findings in the body, and an audit trail for everything else |
| 6 | `report.html` | qa, design | The same report as one file you can open offline, with the screenshots in the page |

```text
<runDir>/
  app-model.md
  scenarios.md
  findings.jsonl
  timeline.jsonl
  report.md
  report.html
  shots/<slot>/01-settings.png
  shots/<slot>/01-settings.meta.json
  slots/<slot>/drive
  slots/<slot>/trace.jsonl
  design-review-shots/nav-graph.json
  design-review-shots/design-findings.json
  design-review-shots/design-assessment.md
  design-review-shots/design-review.html
.ptal/decisions.jsonl
.ptal/product-map.json
.ptal/product-map.md
.ptal/product-map.html
.ptal/product-summary.md
```

`.ptal/decisions.jsonl` is not inside the run directory. It lives in the repo and is still there for the next round. `.ptal/product-map.json` is the product mind map beside that ledger: features, screens, loops, mechanics, and decision ids. `ptal product-map` also writes `product-map.md`, an offline `product-map.html` (zoom, filter, and select a node), and `product-summary.md` for a newcomer, a reviewer, the solution advocate, and the judge. Discover seeds it from `app-model.md`. The navigation graph and each new ledger line refresh it. Each screenshot is a PNG plus a `.meta.json` sidecar (route, viewport, scroll, recent network, layout audit, `prevShot`, and the transition action that opened the screen). A design pass also runs `npx ptal dedup`, which writes `design-review-shots/` and `INDEX.md` inside the run directory. `npx ptal graph` deduplicates first, then writes `design-review-shots/nav-graph.json`: one node per unique screen, edges labelled with the transition action and its frequency, plus entry points and dead ends. `npx ptal capture` does that sweep without QA testers: it crawls or replays scenarios across viewports, light and dark, and font scales, captures empty, loading, and error states with the fault presets, then writes the same deduplicated bundle and `nav-graph.json`. `npx ptal design-review` reads that graph and writes `design-findings.json` plus a one-page `design-assessment.md`. Each finding has `tier` (`tactical` or `radical`) and `direction`. Radical items go through the solution advocate. A taste-only dispute defaults to `defer-human`. `drive inject-css` or `drive patch` applies a tactical CSS or DOM change on the live page, and `drive shot` writes the after screenshot with the same route and viewport. `drive viewport` or `open` while that patch is still applied shows the fix on another viewport or screen. `drive mockup` renders a radical HTML/CSS mockup to a screenshot. `npx ptal design-review --captures` checks that every tactical finding has that before/after pair and every radical finding has a mockup. After adjudication, `npx ptal design-review --html` writes `design-review-shots/design-review.html`. That page opens offline. The assessment is at the top, the navigation graph is clickable, and choosing a screen shows its findings. A tactical fix compares before and after with a slider or side by side. A radical redesign shows the rendered mockup. The advocate's counter-case screenshots sit next to those views. Filters cover tier, dimension, and verdict.

`npx ptal report` writes `report.html` from `findings.jsonl`. The main table sorts and filters by severity, title, what happened, why it matters, fix, risks, and decision. A contested finding has a badge. Each row opens onto the repro steps, a screenshot strip with a lightbox, netlog and log excerpts, the scenario, the advocate's case, and the judge's rationale. Accepted findings stay in that table with their screenshots. Rejected items (with reasons), deferred-to-human items, and previously decided items are separate sections. Filtered-out items are an appendix. The file has no external images or scripts, so it opens offline. The pictures below are an example of that page (a made-up settings screen, so you can see the shape before your first run). The same page is [docs/samples/report.html](docs/samples/report.html).

![Example report.html: an accepted finding and the screenshot it cites](docs/samples/report-findings.png)

![Example report.html: the audit trail of previously decided, rejected, and deferred items](docs/samples/report-decisions.png)


## Layout

| Path | What it is |
| :--- | :--- |
| `bin/ptal.mjs` | CLI entry (`ptal <command>`) |
| `src/` | Harness, proxy, driver, discover, capture, report, design-review, decisions, product-map, advocate, adjudicate |
| `skills/` | Agent skills: `ptal`, `ptal-cuj`, `ptal-verify`, `ptal-design-review` |
| `examples/` | Runnable samples: `basic-web`, `catalog`, `buggy-shop`, `deployed-web` |
| `docs/` | GitHub Pages site, CLI reference, HTML report samples, history |
| `test/` | Node built-in test runner (`npm test`) |

<a id="vite-api"></a>
## Integrate a Vite + API app

These steps are enough to point PTAL at a Vite frontend and a separate API. Run them in the app repo.

1. Scaffold the files doctor requires:

```bash
npx ptal init
```

2. Replace the generated `ptal.config.mjs` with this. `cmd` is what `ptal start` launches. The URLs are what doctor and the proxy call. Change the script names if your `package.json` differs.

```js
export default {
  name: 'my-app',
  target: {
    backend: {
      cmd: 'npm run dev:api',
      url: 'http://127.0.0.1:8080',
      health: '/healthz',
      logFile: 'server.log',
    },
    frontend: {
      mode: 'proxy',
      cmd: 'npm run dev',
      url: 'http://127.0.0.1:5173',
      health: '/',
    },
  },
  proxy: {
    // Paths the slot proxy forwards to the API. Everything else is the Vite app.
    apiPrefixes: ['/api/'],
    healthPaths: ['/healthz'],
    // Sign-in routes. The auth-401 preset leaves these alone; write-500 does not fail them.
    authPaths: ['/api/auth'],
    writeMethods: ['POST', 'PUT', 'PATCH', 'DELETE'],
    // Make injected faults use your API's error JSON.
    errorEnvelope: (status, code, message) => ({ error: { code, message } }),
    bootstrapStorage: {
      // Uncomment when the client reads its API origin from localStorage.
      // Keys are written only when missing. {{slot.origin}} is http://127.0.0.1:<slot port>.
      // 'app.apiBaseUrl': '{{slot.origin}}',
    },
  },
  driver: {
    viewport: 'iphone-15',
    locale: 'en-US',
    colorScheme: 'light',
    autoAuditOnShot: true,
    dedupThreshold: 0.98,
  },
  slots: './.ptal/personas.mjs',
  docs: {
    journeys: './.ptal/journeys.md',
    byDesign: './.ptal/by-design.md',
    brandRubric: './.ptal/brand-rubric.md',
  },
};
```

3. Bind Vite to the URL in `frontend.url`:

```js
// vite.config.js
import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
});
```

4. Call the API on the page's own origin. The browser opens a slot such as `http://127.0.0.1:8101`, and that origin's proxy forwards `/api/` to `http://127.0.0.1:8080`.

```js
export function api(path, options) {
  return fetch(path, { credentials: 'same-origin', ...options });
}

await api('/api/items');
```

If the client today uses `VITE_API_URL`, leave that variable empty during a PTAL run so `fetch(\`${import.meta.env.VITE_API_URL}/api/items\`)` stays on the slot origin. A client that calls `http://127.0.0.1:8080` talks to the API directly, so slot isolation and fault injection do not apply to those requests.

The proxy sets `Host` to the API host and forwards the browser's `Origin` (the slot). If the API checks `Origin`, allow the slot origins from `.ptal/personas.mjs` (`http://127.0.0.1:8101`, `http://127.0.0.1:8102`, and `http://127.0.0.1:8199` in the scaffold). Store session cookies without a `Domain` attribute so they stick to the slot host. The proxy forwards the `Cookie` header.

5. Make the API listen on `127.0.0.1:8080` and return a 2xx from `/healthz` (or set `backend.health` to a path that does). `healthPaths` are extra paths the slot proxy sends to the API instead of Vite. Keep frontend routes out of that list.

```json
{
  "scripts": {
    "dev": "vite",
    "dev:api": "node server.js"
  }
}
```

6. `npx ptal init` wrote `.ptal/personas.mjs`, `.ptal/journeys.md`, `.ptal/by-design.md`, `.ptal/brand-rubric.md`, and an empty `.ptal/decisions.jsonl`. Doctor fails when those Markdown files are missing. An existing ledger is not overwritten. The scaffold slots are `user-primary` (`8101`), `user-power` (`8102`), and `chaos-network` (`8199`, `faultInjected: true`). Fault presets land on `chaos-network` only. Edit `journeys.md` with the flows you care about, `by-design.md` with intentional behavior the review should leave alone, and `brand-rubric.md` with voice, palette, and type.

7. Run `npx ptal doctor`. With `cmd` set, a stopped Vite process and a stopped API still pass: the check says `start` will launch them. Then `/ptal qa`.

`start` prints a run directory, `manifest.json`, the control URL `http://127.0.0.1:8100/_ptal/status`, and one `drive` script per slot at `<runDir>/slots/<slot>/drive`. The slot pages load Vite over HTTP through the proxy. The proxy does not upgrade WebSocket connections, so reload the slot page to see source edits.

To attach to servers you already started, delete both `cmd` lines. Doctor then requires `http://127.0.0.1:5173/` and `http://127.0.0.1:8080/healthz` to be up. A runnable local sample in this repo is [examples/basic-web/ptal.config.mjs](examples/basic-web/ptal.config.mjs). [examples/catalog](examples/catalog/) is the app `ptal discover` crawls.

<a id="review-rounds"></a>
## Review rounds & decisions

`/ptal qa` and `/ptal design` are rounds. The run directory is temporary. Decisions stay in the repo.

Each round ends in the same three steps:

1. **Ledger match.** Open candidates are compared with `.ptal/decisions.jsonl` (`npx ptal ledger-match`). Matching is fingerprint identity first, then a semantic pass on the same screen. A candidate a prior decision already covers is held back and listed as previously decided, unless a `reopen_if` trigger fires (`code_refs_changed`, new evidence kind, or severity escalation). Opposite-direction proposals against an accepted decision are flip-flops and auto-rejected without new evidence. An accepted item that reappears is raised as a regression of its original decision id. A missing ledger holds nothing back. A line whose `decided_by` starts with `human:` is never overturned.
2. **Solution advocate.** A separate subagent with a fresh context sees each remaining finding and its evidence, not the reviewer's private notes. It argues for the current behavior with checkable evidence, or it concedes. It records exactly one evidence-backed position per finding and at most one rebuttal, so a later round does not flip that position. One pass. It does not file new findings or append ledger lines. Testers and the design reviewer do not take this role. By default it runs only for findings at least as severe as P2 (P0 is the most severe), and a radical finding qualifies at any severity. Both still count toward the per-run call cap. The advocate and the judge read `.ptal/product-summary.md` when they need the product mind map (features, loops, mechanics, and ledger ids).
3. **Adjudication.** A different subagent, the judge, also with a fresh context, appends one verdict line to `.ptal/decisions.jsonl`. The judge did not write the finding and did not write the advocate's case. Verdicts are `accept`, `accept-modified`, `reject`, `defer-human`, and `needs-evidence`. At most one reviewer rebuttal and one `needs-evidence` retest, then a final verdict other than `needs-evidence`.

`npx ptal pushback-eval` scores that track on a fixed labelled set in `examples/buggy-shop/.ptal/pushback-labels.json` (real bugs, intentional behavior, regressing fixes, taste-only). It prints a scorecard over 3 rounds and fails when real-bug acceptance drops below 90% or the flip-flop count rises above 0. Run it when changing the advocate, judge, or ledger-match skills and prompts.

The ledger is append-only. The next round adds a line and leaves earlier lines as they are. Each line carries a fingerprint (`kind`, `screen`, `component`, `lens`, `claim`) and `direction`, which records which way the change would move the product, so a later round can see an opposite proposal. `npx ptal decisions show <id>` prints the full history of that id. `npx ptal decisions override <id> <verdict> --reason "..."` appends a human line, which is final. `npx ptal decisions reopen <id>` appends a reopen. `npx ptal decisions export` writes Markdown. When one rejection reason is current on 3 or more decisions, `npx ptal decisions list` suggests a `by-design.md` line and does not write that file. A design finding carries the same `direction`. Its `tier` is `tactical` (a local change) or `radical` (a flow or information-architecture change, with rationale and risk). Every radical item goes through the solution advocate. When the dispute is only about taste, `defaultVerdict` is `defer-human`. `reopen_if` records when that later round should look again (for example `code_refs_changed`). `commit` and `code_refs` name the code the verdict cited.

`report.html` keeps accepted findings in the main table, with their screenshots, a decision column, and a contested badge. Each row drills into the advocate's case and the judge's rationale. Rejected, deferred, and previously decided items go in their own sections with the reason.

Resume an unfinished round with `npx ptal workflow status --mode qa` and `npx ptal workflow next --mode qa`. Markers are stored per mode, so a finished qa pass does not skip a design pass. The line shape is in [skills/ptal/references/artifact-contract.md](skills/ptal/references/artifact-contract.md).

## Install

Requires **Node.js >= 22**. From a fresh project, three commands install the package, make the skills visible, and run preflight:

```bash
npm i -D github:yarolegovich/ptal
npx ptal skills install
npx ptal doctor
```

`npm i -D github:yarolegovich/ptal` installs this private git repository (the machine needs read access, via SSH or a GitHub credential helper). If that shorthand cannot authenticate, use `npm i -D git+ssh://git@github.com/yarolegovich/ptal.git`. To consume a build published to a private registry instead:

```bash
npm i -D ptal --registry https://your-private-registry.example
```

`npx ptal skills install` copies the `ptal` router and the `ptal-cuj`, `ptal-verify`, and `ptal-design-review` sub-skills into `.claude/skills` and `.agents/skills` of the current project (pass `--dir` for another root). Limit the copy with `--target .claude/skills` or `--target .agents/skills`. Re-running it refreshes those skills and leaves any other skills in place. The package root is also a Claude Code plugin (`.claude-plugin/plugin.json`). Claude Code loads skills from the default `skills/` directory, including from a checkout or from `node_modules/ptal` via `--plugin-dir`.

`npx ptal doctor` runs the preflight check before `ptal start`. When the playwright check fails, its output names `npx playwright install --with-deps chromium`. Run that, then run doctor again.


## Deployed targets (direct mode)

A deployed site uses `target.url` on its own. That is direct mode: PTAL does not start a proxy, a backend, or Vite. Each slot is a separate Playwright context, and auth comes from that slot's `storageState`.

```js
export default {
  name: 'my-app',
  target: { url: 'https://staging.example.com' },
  slots: [
    {
      id: 'user-a',
      storageState: './.ptal/auth/user-a.json',
      journey: 'Read-only browse as account A.',
    },
    {
      id: 'user-b',
      storageState: './.ptal/auth/user-b.json',
      journey: 'Read-only browse as account B.',
    },
  ],
};
```

`storageState` is a Playwright [storage state](https://playwright.dev/docs/auth) file or object (`cookies` plus `origins` / `localStorage`). Paths are resolved from the config file. Omit it for an anonymous context. A runnable sample pointed at a public page is in [examples/deployed-web/ptal.config.mjs](examples/deployed-web/ptal.config.mjs).

`ptal start` requires `target.url` to already be up. It opens that URL in one headless browser per slot. Cookies and `localStorage` are not shared across slots. PTAL does not start a proxy. Slots with `faultInjected: true` apply the same presets and `fail-next` rules in the browser, including cross-origin APIs such as `api.example`. `ptal faults` updates that engine, appends `faults.jsonl`, and marks responses with `X-PTAL-Fault`. Slots without `faultInjected` are unchanged, and the default preset is `off`. Combining `target.url` with `target.backend` or `target.frontend` is rejected. Use the [Vite + API config](#vite-api) when PTAL should launch or proxy local processes.

> **Do not run writes against production.** Direct mode drives a real deployed host. Form submits, deletes, checkouts, and seed hooks change data there. Requests that are not faulted still reach that host. Prefer a staging URL and read-only journeys. Point `target.url` at production only when you intend to modify real data.

`ptal start` prints that warning. Hosts whose names do not look like staging, dev, test, or local get an extra confirmation line.

## Budget and run controls

`ptal.config.mjs` may set `budget.preset` to `quick` or `deep` (the default is deep). CLI flags win: `--quick`, `--deep`, `--max-subagents`, `--screenshots-per-slot`, `--wall-clock-ms`, `--advocate-severity`, and `--max-advocate-calls`.

| Preset | Subagents | Screenshots / slot | Wall clock | Advocate |
|---|---:|---:|---:|---|
| `quick` | 2 | 4 | 180000 ms (3 minutes) | severity at least P1, 2 advocate calls |
| `deep` | 8 | 40 | 1800000 ms (30 minutes) | severity at least P2, 24 advocate calls |

P0 is the most severe. The default threshold P2 means the advocate runs for P0, P1, and P2. A radical finding qualifies at any severity and still counts as one advocate call. `shot` refuses another PNG after the slot cap, and refuses after `deadlineAt`. `npx ptal budget summary` writes `durationMs`, `screenshotCount`, and `findingCount`.

```bash
npx ptal budget plan --quick --dir examples/basic-web --run-dir /tmp/ptal-quick
npx ptal start --quick
```

The stated limit for `--quick` is 180000 ms. A quick pass of the example finishes inside that limit. Command details are in [docs/cli.md](docs/cli.md).

## Further reading

- [docs/index.html](docs/index.html) — landing page (GitHub Pages)
- [docs/quickstart.html](docs/quickstart.html) — install, doctor, Vite and direct mode
- [docs/qa.html](docs/qa.html) — QA flow and artifacts
- [docs/design.html](docs/design.html) — design review, before/after, mockups
- [docs/advocate.html](docs/advocate.html) — pushback / solution advocate
- [docs/decisions.html](docs/decisions.html) — decision ledger and product mind map
- [docs/examples.html](docs/examples.html) — sample apps in `examples/`
- [docs/cli.md](docs/cli.md) — commands, per-slot `drive`, viewport presets, run budgets, and `ptal workflow`
- [skills/ptal/SKILL.md](skills/ptal/SKILL.md) — `/ptal qa` and `/ptal design`
- [skills/ptal-cuj/SKILL.md](skills/ptal-cuj/SKILL.md) — the execute phase
- [skills/ptal-verify/SKILL.md](skills/ptal-verify/SKILL.md) — the screenshot correctness step
- [skills/ptal-design-review/SKILL.md](skills/ptal-design-review/SKILL.md) — the capture phase: per-screen and per-flow review, tactical and radical findings
- [examples/buggy-shop/](examples/buggy-shop/) — planted bugs. `node examples/buggy-shop/run-ci.mjs` runs start, drive, faults, dedup, and report twice.
- [docs/history/SURVEY-AND-ARCHITECTURE.md](docs/history/SURVEY-AND-ARCHITECTURE.md) — the original 8-agent usability survey and architecture blueprint

## Testing

```bash
npm test
```

Runs Node's built-in test runner (`node --test test/*.test.mjs`) with zero external services required.

## Rename from autoqa

This project was previously named **autoqa**. It was renamed to **PTAL** to avoid association with an unrelated project. Prefer `ptal.config.mjs`, `.ptal/`, `PTAL_*` env vars, and the `ptal` CLI. Legacy `autoqa.config.mjs`, `.autoqa/`, and `AUTOQA_*` still work with a deprecation warning.

## License

[MIT](./LICENSE)
