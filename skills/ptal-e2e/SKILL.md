---
name: ptal-e2e
description: >-
  Run a full end-to-end runtime QA pass (`/ptal-e2e`) for web apps, HTTP APIs,
  or CLIs. Use when asked to test live user journeys, multi-user isolation,
  fault tolerance, or process resilience. Models the product from source,
  rotates behavioral personas, adds a git-diff wildcard pass, drives real
  sessions with Playwright / fetch / isolated shells plus PTAL's fault proxy and
  process chaos, verifies evidence, runs fresh advocate/judge debate, records
  .ptal/rounds.md, and renders an interactive HTML report.
license: MIT
compatibility: Requires Node.js >= 22 for the bundled CLI utilities (scripts/ptal.mjs); web targets also use Playwright Chromium.
---

# PTAL — End-to-End Runtime QA Workflow (`/ptal-e2e`)

`/ptal-e2e` runs a **full functional, multi-user journey, and resilience QA pass**
against a live **web app**, **HTTP API**, or **CLI/daemon**.
For other workflows, invoke them directly:
- `/ptal` — lean multi-angle repository review (default; no app boot or config required)
- `/ptal-design` — tactical UX/DX review (live CSS/DOM before/after PNGs via Playwright, or terminal/JSON diffs for CLI/API)
- `/ptal-redesign` — radical flow, IA, command-tree, or API exploration (standalone HTML/terminal/spec mockups)
- `/ptal-mind-map` — on-demand editorial Product Book & mind map (never auto-run)

PTAL bundles **reusable utilities** via [scripts/ptal.mjs](./scripts/ptal.mjs) (run `node <skill-dir>/scripts/ptal.mjs <command>` from the project root; `npx ptal` also works when installed in `devDependencies`):
- `report` / `report --design` — interactive HTML report templates with live Reject → `.ptal/decisions.jsonl` + `.ptal/rejections.md`
- `mind-map` — offline Product Book & mind-map compiler from `.ptal/product-book.json`
- `ui` — single local hub browsing all reports, Product Book, mind map, and `.ptal/` knowledge
- `start` / `faults` / `chaos` / `logs` / `stop` — optional isolated multi-origin HTTP fault proxy & scoped process chaos

Everything else — inspecting the repo, booting the app, driving Playwright / `curl` / isolated shells, picking personas, and writing findings — **you do directly with standard tools and judgment**.

## Workflow

Adapt to the target and user request — skip ceremony that doesn't fit.

1. **Understand the repo & baseline (no heuristic scanners).**
   - Read `README.md`, package/build manifests (`package.json`, `go.mod`, `pyproject.toml`, `Cargo.toml`, subdirs like `web/` or `frontend/`), router/endpoints/commands, and startup scripts directly.
   - Read `.ptal/by-design.md`, **`.ptal/decisions.jsonl`** (canonical append-only decision ledger; `human:*` lines are final), **`.ptal/rejections.md`** (synced rejections baseline), and **`.ptal/rounds.md`** (if they exist). Read `.ptal/product-summary.md` or `.ptal/journeys.md` as optional context (never rebuild the mind map automatically).
   - **First time on a project:** Before running a big pass, briefly propose your detected stack/startup command, 3–5 concrete user journeys/personas, and any obvious by-design rules, and ask the user if anything is missing. Once confirmed, save `.ptal/journeys.md` and `.ptal/by-design.md` (and `ptal.config.mjs` if using the fault proxy).

2. **Plan scope, behavioral personas & novelty.**
   - Check `.ptal/rounds.md` and recent `git log -n 15 --oneline` + `git status --short`.
   - Assign distinct **behavioral personas** across parallel testers, rotating away from recent rounds:
     `newcomer`, `impatient`, `careless`, `scripter`, `adversary`, `long-session`, and `keyboard-a11y` *(web)*.
   - Dedicate one **wildcard** pass to recently changed files/commits and under-covered areas.
   - Optionally check open PTAL issues (`gh issue list --state open --search '"Found by PTAL" in:body'`) and assign them as **"recheck first"** on clean sessions before chaos begins.

3. **Boot the target & optional fault/chaos proxy.**
   - **Quick pass / already running URL:** Drive the URL directly with Playwright (`web`) or `curl`/Node `fetch` (`api`), or run the binary in isolated temp `HOME` sandboxes (`cli`). **Do not run writes against production.**
   - **Multi-user isolation & live HTTP/process chaos:** Run `node <skill-dir>/scripts/ptal.mjs start` (with `ptal.config.mjs`). It boots optional backend/frontend commands, starts isolated multi-origin localhost proxy slots (`http://127.0.0.1:8101`, `:8102`, `:8199`), and exposes `faults` + `chaos`.

4. **Execute in parallel.** Follow [references/cuj.md](./references/cuj.md) and [references/triage-rubric.md](./references/triage-rubric.md).
   - Launch parallel tester subagents (one per journey/persona), saving screenshots (`<runDir>/shots/<slot>/*.png`), HTTP traces (`traces/<slot>/*.trace.json`), or CLI transcripts (`transcripts/<slot>/*.transcript.json`) as evidence. Prefer keeping `<runDir>` inside the workspace under gitignored `.ptal/runs/<run-id>/` (rather than `/tmp/`) so verifier, advocate, and judge subagents can inspect screenshots and traces without triggering per-file access prompts outside the workspace.
   - For **web apps**, drive **Playwright directly** (short Node scripts using `playwright` or browser tools) — separate `browser.newContext()` per user/slot, capturing console errors, failed network responses, and purposeful screenshots.
   - For **HTTP APIs**, drive directly with `curl` or Node `fetch` scripts (`Promise.all` for concurrent races, SSE streams, cross-user auth checks).
   - For **CLIs/daemons**, run in isolated `mktemp -d` `HOME`/`XDG_*`/`TMPDIR` sandboxes (never touch the user's real `$HOME`).
   - Run HTTP fault presets (`node <skill-dir>/scripts/ptal.mjs faults flaky|write-500|html-502|auth-401|offline|off`, `fail-next`) and/or seeded process chaos (`node <skill-dir>/scripts/ptal.mjs chaos start --seed <n>` or `once server-kill`) after clean rechecks. Inspect `node <skill-dir>/scripts/ptal.mjs logs --errors`.

5. **Verify evidence.** Dispatch a **fresh-context** verifier subagent following [references/verify.md](./references/verify.md) to visually inspect PNGs, traces, transcripts, and server logs and return verified candidate findings in plain Markdown.

6. **Triage.** Deduplicate candidates using [references/triage-rubric.md](./references/triage-rubric.md). Drop graceful fault/chaos handling, unverified claims, low-impact nitpicks, and anything already covered by `.ptal/by-design.md`, `.ptal/decisions.jsonl`, or `.ptal/rejections.md`.

7. **Advocate.** If open findings remain, dispatch a **fresh-context** advocate subagent following [references/advocate.md](./references/advocate.md), passing only the open findings and evidence (not your private notes).

8. **Adjudicate.** Dispatch a **fresh-context** judge subagent (separate from testers and advocate) following [references/adjudicate.md](./references/adjudicate.md) with the open findings, the advocate's reply, `.ptal/by-design.md`, `.ptal/decisions.jsonl`, and `.ptal/rejections.md`. Map `accept`/`accept-modified` → `fix` (or `file issue`), `reject` → `reject`, and `defer-human` → `""` (undecided). Allow at most one `needs-evidence` retest per finding.

9. **Render the HTML report & record the round.**
   - Write `<runDir>/report-input.json` (see [references/report-format.md](./references/report-format.md) — include `cujs`, optional `rechecks`, and `items` citing PNGs, `.trace.json`, `.transcript.json`, and `file:line`).
   - Render & serve:
     ```bash
     node <skill-dir>/scripts/ptal.mjs report --input <runDir>/report-input.json --run-dir <runDir> --title "<app> E2E QA" --rejections .ptal/rejections.md
     ```
   - Append one summary row to `.ptal/rounds.md` (creating it with the standard header if absent: date, commit, kind, slots, personas, seeds/wildcard, finding counts, rechecks, notes).
   - Stop any managed processes (`node <skill-dir>/scripts/ptal.mjs stop`) and share the clickable report URL and saved HTML path (mention `node <skill-dir>/scripts/ptal.mjs ui` or `npx ptal ui` to browse all saved reports, Product Book, mind map, and `.ptal/` knowledge together). Never auto-close GitHub issues without user confirmation.
