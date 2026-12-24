# PTAL Journey & Chaos Execution

This playbook is the **execute** phase of `/ptal-e2e`. Testers report verified
findings and artifact paths back to the orchestrator in plain Markdown. Testers
do **not** advocate or adjudicate.

Use `node <skill-dir>/scripts/ptal.mjs` (or `npx ptal` when installed in
`devDependencies`) for the `faults`, `chaos`, and `logs` commands below.

## How to Drive Each Target Directly

Use standard tools — no bespoke wrapper DSLs. Store `<runDir>` inside the workspace under gitignored `.ptal/runs/<run-id>/` (rather than `/tmp/`) when handing off to verifier/advocate/judge subagents so they can read screenshots, traces, and transcripts directly without per-file permission prompts.

### Web apps (`playwright`)
- Use **Playwright** directly (a concise Node `.mjs` script importing `playwright`, or your agent's Playwright/browser tools).
- Point each user/slot at its isolated proxy origin from `manifest.json` (`http://127.0.0.1:8101`, `:8102`, `:8199`) — or create a fresh `browser.newContext({ viewport, colorScheme })` per user when running directly against a URL.
- Always attach listeners for `page.on('console')`, `page.on('pageerror')`, and `page.on('response')` (capturing `>= 400` responses and `X-PTAL-Fault` headers).
- Save purposeful screenshots to `<runDir>/shots/<slot>/<step>.png` (desktop `1440×900`, mobile `390×844` and `375×667`). Inspect screenshots with your own eyes — do not rely on noisy DOM-rect heuristics.
- Test multi-user flows directly in one script with two `BrowserContext`s (e.g., User A invites/publishes → User B reloads/accepts) or synchronize parallel subagents via `POST <controlUrl>/_ptal/sync/signal` & `/wait`.

### HTTP APIs (`curl` / Node `fetch`)
- Send requests against the target URL or each slot's proxy origin (`http://127.0.0.1:8101`, `:8199`).
- Keep per-user tokens/cookies separate across slots.
- Test concurrent writes and idempotency directly with `Promise.all([...])` in a short Node script, and test SSE/streaming endpoints with `fetch` + `response.body.getReader()`.
- Save failing or noteworthy request/response pairs as `<runDir>/traces/<slot>/<name>.trace.json` (scrubbing tokens/secrets).

### CLIs & local daemons (isolated temp sandboxes)
- **Never** run destructive or stateful CLI commands against the user's real `$HOME`.
- Give every slot its own sandbox directory:
  ```bash
  SANDBOX=$(mktemp -d)
  HOME="$SANDBOX/home" XDG_CONFIG_HOME="$SANDBOX/config" XDG_DATA_HOME="$SANDBOX/data" TMPDIR="$SANDBOX/tmp" <cli> ...
  ```
- Check exit codes (`0` vs non-zero), stdout vs stderr separation, `--json` output validity, non-TTY piped execution, `SIGINT` (`Ctrl-C`) cleanup, concurrent invocations (`cmd & cmd & wait`), and unexpected filesystem mutations (`diff -rq` before/after).
- Save noteworthy runs to `<runDir>/transcripts/<slot>/<name>.transcript.json` (`{ command, exitCode, stdout, stderr, durationMs }`, secrets scrubbed).

## Behavioral Personas

Adopt your assigned behavioral persona throughout your session:
- **`newcomer`**: follow README/quickstart verbatim; flag doc-vs-output mismatches and confusing defaults.
- **`impatient`**: double-submit, reload/Back/`Ctrl-C` mid-flight, retry immediately; watch for stuck spinners, duplicate writes, or orphaned locks.
- **`careless`**: invalid flags, stale IDs, empty/overlong/Unicode/emoji inputs, wrong directories, malformed payloads.
- **`scripter`**: strict JSON output, Content-Type headers, pagination cursors, exit codes, non-TTY pipes, stderr/stdout split.
- **`adversary`**: cross-user read/write/delete attempts with valid own credentials, expired/revoked/missing tokens, secret/stack-trace leaks in errors or logs.
- **`long-session`**: sustain state across many turns, reloads, token refreshes, and backend restarts.
- **`keyboard-a11y`** *(web)*: Tab/Enter/Space/Escape navigation, focus traps, visible focus, narrow (`375px`) viewports, light/dark parity.

## Live HTTP Faults & Process Chaos (When Applicable)

- **HTTP faults (on `faultInjected` proxy slots):**
  ```bash
  node <skill-dir>/scripts/ptal.mjs faults write-500            # or flaky, html-502, rate-limit-429, auth-401, offline, slow, off
  node <skill-dir>/scripts/ptal.mjs faults fail-next POST /api/items 503
  ```
- **Process chaos (local managed backends):**
  Run clean rechecks first, then inject seeded chaos:
  ```bash
  node <skill-dir>/scripts/ptal.mjs chaos start --seed 4242 --interval 60:180 --hold 5:20 --minutes 15
  # Or one deterministic fault:
  node <skill-dir>/scripts/ptal.mjs chaos once server-kill --hold 3
  ```
- Check `<runDir>/faults.jsonl`, `<runDir>/chaos.jsonl`, and `node <skill-dir>/scripts/ptal.mjs logs --errors` before filing: an injected fault itself is expected — the bug is **poor handling** (stuck UI, silent data loss, corrupted state, leaked secrets, unhelpful error, or failed recovery).

## Reporting Back

See [triage-rubric.md](./triage-rubric.md) for severity definitions and filtering criteria. Return concise Markdown listing each confirmed bug (severity `P0`/`P1`/`P2`, slot/persona, observed vs. expected, repro steps, and exact evidence pointers: PNG path, `.trace.json`, `.transcript.json`, `file:line`, and `faults.jsonl`/`chaos.jsonl` lines).
