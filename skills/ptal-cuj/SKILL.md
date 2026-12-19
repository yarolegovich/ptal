---
name: ptal-cuj
description: >-
  Orchestrates multi-user end-to-end Critical User Journey (CUJ) and chaos
  testing across web apps, HTTP APIs, and CLIs using PTAL's isolated per-slot
  drivers, seeded HTTP fault proxy, process chaos engine, and cross-slot sync.
---

# PTAL Multi-User Journey & Chaos Testing

This skill is the **execute** phase of [ptal](../ptal/SKILL.md) (`/ptal`).
It is not the entry point. Testers report evidence back to the orchestrator in
plain Markdown and append each confirmed finding live via `drive note`. They do
not advocate or adjudicate.

## Target Kinds

Check `manifest.json` (`kind: "web" | "api" | "cli"`):

- **`web`**: Isolated per-slot Playwright browsers (`open`, `inspect`, `click`,
  `fill`, `double-click`, `click-then`, `batch`, `shot`, `netlog`, `errors --all`).
- **`api`**: Isolated per-slot stateful HTTP clients (`req`, `auth`, `race`,
  `stream`, `batch`, `netlog`, `errors --all`), writing `.trace.json` under
  `<runDir>/traces/<slot>/`.
- **`cli`**: Isolated per-slot sandboxes (`HOME`, `XDG_*`, `TMPDIR`, `work/`,
  `env.sh`, stub browser opener) driven via `drive run`, `drive pty`,
  `drive bg`, `drive fs-snapshot`/`fs-diff`, and `drive race`, writing
  `.transcript.json` under `<runDir>/transcripts/<slot>/`. Never run commands
  against the user's real `HOME`.

All three kinds share `drive sync signal <name>`, `drive sync wait <name>`, and
`drive note`.

## Deployed targets (direct mode)

When `ptal.config.mjs` sets `target: { url }` (for `web` or `api`), PTAL skips
the local proxy. Web slots get isolated Playwright contexts with auth from each
slot's `storageState`; API slots send requests directly to `target.url`.
**Do not run writes against production.** Prefer a staging URL and read-only
journeys unless the user explicitly asked for production writes.

## Brief Every Parallel Tester Subagent

Launch one subagent per slot listed in `<runDir>/manifest.json` concurrently:

1. **Exact assignment:** Give the slot its `drive` script path, charter (from
   `.ptal/journeys.md` or `<runDir>/wildcard-context.md` for a wildcard slot),
   its rotated **behavioral persona** from `<runDir>/round-plan.json`, and any
   assigned open issues from `<runDir>/rechecks.md` to recheck **first**.
2. **Adopt the behavioral persona:**
   - `newcomer`: follow README/docs verbatim; flag doc/output drift.
   - `impatient`: double-submit (`double-click` / `race`), cancel/reload/`Ctrl-C` (`pty --sigint-after`) mid-flight, retry immediately.
   - `careless`: bad flags, stale IDs, wrong dirs, empty/long/Unicode inputs.
   - `scripter`: strict JSON output, exit codes, non-TTY pipes, headers, pagination.
   - `adversary`: probe cross-user reads/writes/cancels, bad/expired tokens, and secret leaks in logs/errors.
   - `long-session`: multi-turn state across reloads, token refreshes, and restarts.
   - `keyboard-a11y` *(web)*: keyboard-only navigation, focus traps, tap targets, narrow viewports.
3. **Flush findings incrementally:** Run `drive note --json '<object>'` (or
   `drive note "<text>"`) as soon as a bug is confirmed so a wall-clock cutoff
   never loses findings. Always attach exact evidence paths (PNG, `.trace.json`,
   `.transcript.json`, `netlog` IDs, `file:line`, and `chaos.jsonl`/`faults.jsonl`
   lines when chaos was active).
4. **Coordinate multi-user flows directly:** Use `drive sync signal <name>`
   (for example, `invited`) and `drive sync wait <name>` rather than routing
   signals through the orchestrator. The control server appends both events to
   `<runDir>/scenario.log`.

## Seeded HTTP & Process Chaos

- **HTTP faults (`web` and `api` chaos slots, or `cli` with `upstreamProxy`):**
  Switch presets live with `npx ptal faults flaky|write-500|html-502|auth-401|offline|off`
  or `npx ptal faults fail-next POST /api/items 503`. Replay probabilistic runs
  with `--fault-seed <n>` or `npx ptal faults seed <n>`.
- **Process chaos (local managed backends and CLI `bg` daemons):**
  Run clean rechecks first, then start seeded process chaos:
  ```bash
  npx ptal chaos start --seed 4242 --interval 60:180 --hold 5:20 --minutes 20
  # Or trigger one deterministic fault:
  npx ptal chaos once server-kill --hold 3
  ```
  Tell slots that chaos is active so they check `chaos.jsonl` / `faults.jsonl`
  before filing: an injected fault is expected; the finding is poor handling
  (stuck state, corrupted data, leaked secrets, unhelpful error, or no recovery).

## Wrap Up Execution

1. Inspect `npx ptal logs --errors --tail 100` (includes backend logs,
   `faults.jsonl`, and `chaos.jsonl`).
2. For `web` targets, deduplicate screenshots and emit `nav-graph.json`:
   ```bash
   npx ptal capture --from-shots --run-dir <runDir>
   ```
3. Stop any running chaos worker (`npx ptal chaos stop`) and stop the harness
   once verification/advocate retests finish (`npx ptal stop`, or
   `npx ptal stop --clean` to wipe slot temp/secret files).
4. Hand findings and evidence paths back to the orchestrator for
   [ptal-verify](../ptal-verify/SKILL.md), triage ([triage-rubric.md](./references/triage-rubric.md)),
   [ptal-advocate](../ptal-advocate/SKILL.md), and
   [ptal-adjudicate](../ptal-adjudicate/SKILL.md).
