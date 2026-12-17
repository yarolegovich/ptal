---
name: autoqa-cuj
description: >-
  Orchestrates multi-user end-to-end Critical User Journey (CUJ) UI testing and
  live chaos/fault-injection testing against a real backend using AutoQA's
  isolated multi-origin proxy, per-slot Playwright drivers, DOM layout linter,
  and screenshot curator. Use when asked to run E2E UI testing, CUJ testing,
  multi-user QA, or network resilience testing on any web or hybrid app.
---

# AutoQA Multi-User CUJ & Chaos UI Testing

This skill is the **execute** phase of the [autoqa](../autoqa/SKILL.md) router
(`/autoqa qa`). It is not the entry point. Testers report evidence back to the
orchestrator. They do not match the decision ledger, advocate for the current
solution, adjudicate, or write `.autoqa/decisions.jsonl`.

Run realistic, concurrent multi-user UI testing by launching parallel tester
subagents, each driving its own isolated headless browser on its own localhost
origin (`127.0.0.1:8101..8199`), against **one shared real backend**. Dedicated
chaos slots sit behind AutoQA's live fault-injection proxy so resilience is
verified without restarting tabs or losing in-memory state.

## Deployed targets (direct mode)

When `autoqa.config.mjs` sets `target: { url }`, AutoQA does not start the proxy.
`autoqa start` opens that URL in a separate Playwright context per slot. Auth
comes from the slot's `storageState` (omit it for an anonymous session).

Slots with `faultInjected: true` apply the same presets and `fail-next` rules
in the browser, including cross-origin APIs such as `https://api.example/...`.
`autoqa faults` switches them live. Injected responses carry `X-AutoQA-Fault`
and are appended to `faults.jsonl`. Slots without `faultInjected` are unchanged.
The direct-mode default preset is `off`.

**Do not run writes against production.** Clicks that submit, delete, or check
out mutate that deployed host when the request is not faulted. Prefer a staging
URL and read-only journeys unless the user explicitly asked for production writes.

Smoke-test with `<runDir>/slots/<slot>/drive open /`. Direct mode exposes
`/_autoqa/faults` on its fault-control port (not a proxy).

## Prerequisites & Project References

Before dispatching tester subagents, read the target repository's AutoQA files
(configured in `autoqa.config.mjs`):

- `autoqa.config.mjs` — target backend/frontend, API prefixes, viewport/locale
- `<runDir>/scenarios.md` — journey charters for this run, when the orchestrator
  has written them; otherwise use `.autoqa/journeys.md`. A scenario can name
  several actors, the ordered steps for each actor, sync points, and the effect
  the other actor should observe. Follow the steps for your slot in that order.
- `.autoqa/journeys.md` — journey charters and action variability menu
- `.autoqa/by-design.md` — intentional behaviors & local-preview exclusions
- [Triage, Deduplication & Report Template](./references/triage-rubric.md)

## Workflow

### 1. Start the Multi-Origin Harness

From the target repo root:

```bash
npx autoqa doctor   # same preflight also runs at the beginning of start
npx autoqa start
```

Optional overrides: `--viewport iphone-se|iphone-15|pixel-8|desktop-1440`,
`--locale en-US`, `--color-scheme dark`, `--fault-preset flaky`, `--skip-seed`.

Verify the output prints:
- The run directory and `manifest.json` path
- The backend and frontend endpoints
- The control endpoint (`/_autoqa/status`)
- One isolated slot URL and token-scoped `drive` script per persona (`<runDir>/slots/<slot>/drive`)

Smoke-test one slot before dispatching subagents:

```bash
<runDir>/slots/<slot>/drive open /
<runDir>/slots/<slot>/drive inspect
```

### 2. Dispatch Parallel CUJ Tester Subagents

Launch one subagent per slot listed in `<runDir>/manifest.json` concurrently.

For **every** subagent brief:
1. Give it its exact slot URL, its `drive` script path, and its charter from
   `.autoqa/journeys.md`. Instruct it to use **only** its assigned `drive`
   script.
2. **Enforce UI action variability**: pick a fresh combination of inputs, tab
   navigation order, back-navigation detours, reloads, and edge values so
   consecutive runs explore different code paths.
3. **Require survey-hardened driver primitives**:
   - Use `inspect` first to discover visible active-layer interactive controls
     (`@1`, `@2`, …) and check `disabled`/`selected` states, then `click @N` or
     `fill @N "<value>"`. `@N` refs refresh on their own after `open`, `back`,
     `reload`, and clicks that navigate, so `open /` then `fill @1 "..."` works
     without another `inspect`. A stale ref prints the current list.
   - Prefer `batch` for multi-step chains (JSON argv list, or stdin as JSON or
     one command per line) so five steps stay one round trip.
   - For chaos races, use `double-click @N --gap-ms 50` and
     `click-then @N --after-ms 150 @M` instead of timing clicks with `eval`.
   - Use `shot <step-name>` on every meaningful state transition — each shot
     automatically writes `<step-name>.meta.json` with route, scroll metrics,
     recent network calls, and passive DOM layout audit warnings. Stop when
     `shot` reports the slot's screenshot cap from `budget.json`.
   - Use `netlog --errors` to inspect failed HTTP responses (including response
     error previews and `[injected:<reason>]` tags from `X-AutoQA-Fault`).
   - Use `errors --all` at the end of the session (non-draining) to capture the
     complete console/page/network error ledger.
   - At a sync point, the slot that acts runs `sync signal <name>` (an invite
     signals `invited`). Each slot that observes runs `sync wait <name>` and
     only then opens the screen that should show the other user's change.
     The control server appends both to `<runDir>/scenario.log`. Do not ask
     the orchestrator to relay the signal.
4. Record each finding with `drive note --json '<object>'` using the
   [findings schema](../autoqa/references/findings-schema.md). Do not write
   free-prose notes. `drive note` appends one candidate to
   `<runDir>/findings.jsonl` and rejects an invalid object without writing it.
   Cover four lenses — **Correctness / Bugs** (`correctness`), **Network
   Resilience** (`network`), **UX / Usability** (`ux`), and **Clarity & Copy**
   (`clarity`). Each candidate includes `scenario`, `step`, `category`,
   `severity` (`P0`, `P1`, or `P2`), `observed`, `expected`, `why_it_matters`,
   `suggested_fix`, `risk`, `evidence` (`screenshots`, `netlog_ids`,
   `log_refs`), and `fingerprint` (including `direction`). Leave `status` as
   `candidate`. Do not set `decision_ref` or `advocate`. The slot's `drive`
   script fills `slot`.

Wait for all tester subagents to report evidence back to the orchestrator.
The orchestrator records findings and continues with the parent phases.

### 3. Drive Multi-Phase Fault Injection on Chaos Slots

Keep the chaos subagent's live browser tab open across phases (resume the same
subagent conversation so in-memory client state persists):

1. **Phase A — `flaky` (mixed transient errors)**: Verify browsing, auth, and
   retry flows recover cleanly with no blank screens or raw error objects.
2. **Phase B — `write-500` (mutation failures)**:
   ```bash
   npx autoqa faults write-500
   ```
   Submit form mutations. Verify user input is preserved, spinners/disabled
   buttons reset, and actionable error messages appear.
3. **Phase C — Deterministic edge faults (`html-502`, `auth-401`, `fail-next`, `hang`)**:
   ```bash
   npx autoqa faults fail-next POST /api/items html-502
   ```
   Verify non-JSON gateway HTML responses do not crash JSON parsers, expired
   sessions (`auth-401`) prompt re-auth cleanly, and slow/hanging requests do
   not leave stuck buttons.
4. **Phase D — `offline` -> `off` (offline & in-place recovery)**:
   ```bash
   npx autoqa faults offline
   ```
   Navigate cached screens and attempt a refresh/save. Verify cached data stays
   visible and offline feedback is clear. Then restore connectivity:
   ```bash
   npx autoqa faults off
   ```
   Retry the failed action and confirm full recovery without reloading or
   re-authenticating.

### 4. Inspect Backend Logs & Curate Screenshots

Correlate non-injected server errors against the fault ledger:

```bash
npx autoqa logs --errors --tail 100
```

Deduplicate screenshots across all slots and build the route-grouped review
bundle (`design-review-shots/INDEX.md`):

```bash
npx autoqa dedup
npx autoqa graph
```

`nav-graph.json` sits next to that bundle: one node per unique screen, edges labelled with the transition action and its frequency, plus entry points and dead ends.

### 5. Stop the Harness

Tear down all spawned processes cleanly (logs, `faults.jsonl`, screenshots,
`manifest.json`, and `design-review-shots/` stay preserved):

```bash
npx autoqa stop
```

### 6. Hand findings back to the orchestrator

Do not write the final report from this sub-skill. Testers append candidates
with `drive note --json`. If the orchestrator still needs to record one, it
uses `npx autoqa finding add --run-dir <runDir> --json '<object>'` and the same
schema. Free prose is rejected. Also return screenshot paths, sidecar audit
warnings, `netlog` lines, `errors --all`, and backend log refs. The
orchestrator then runs the screenshot verifier, which walks those screenshots
in scenario order and appends more candidates. It does not adjudicate. The
orchestrator runs `npx autoqa timeline` and `npx autoqa timeline analyze`
to record `timeline.jsonl` and append candidate UX findings. Those candidates
are not a verdict. It then runs merge-filter, ledger-match, the solution
advocate, and the judge.

Use [triage-rubric.md](./references/triage-rubric.md) and `.autoqa/by-design.md`
as the evidence checklist for what testers must attach. Filtering,
adjudication, and `report.md` / `report.html` belong to the parent skill.
