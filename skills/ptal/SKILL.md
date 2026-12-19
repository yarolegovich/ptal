---
name: ptal
description: >-
  Run an end-to-end PTAL QA pass (default) for web apps, HTTP APIs, or CLIs.
  Models the product, rotates behavioral personas, adds a git-diff wildcard
  slot, optionally rechecks open PTAL issues, drives isolated slots with seeded
  HTTP/process chaos, verifies screenshots/traces/transcripts, runs fresh
  advocate/judge debate, records the round in .ptal/rounds.md, and serves an
  interactive HTML report on a random localhost port.
---

# PTAL — QA Workflow (`/ptal`)

`/ptal` runs a **functional, multi-user journey, and chaos QA pass** against
**web apps (`web`)**, **HTTP APIs (`api`)**, or **CLIs/daemons (`cli`)**.
For other workflows, invoke them directly:
- `/ptal-design` — tactical UX/DX review (live CSS/DOM before/after pairs for web; terminal/API output diffs for CLI/API)
- `/ptal-redesign` — radical flow, IA, command-tree, or API exploration (HTML/terminal/spec mockups)
- `/ptal-mind-map` — on-demand product mind map (never auto-run)

End users run workflows via `/ptal*` skills and run `npx ptal ui` directly in
the project directory to browse reports, the Product Book, the mind map, and
`.ptal/` knowledge files — they do not need to run internal harness commands
(`start`, `stop`, `faults`, `chaos`, `report`, etc.). Communicate between
subagents in plain Markdown, and call `npx ptal` utilities for actions,
capturing, round logging, and rendering/serving the final HTML report.

## Workflow

Adapt the steps below to the target kind (`web`, `api`, or `cli`) and the user's
request — skip ceremony that doesn't fit (e.g., single-user apps don't need
multi-user sync, and a pasted URL doesn't need a new `ptal.config.mjs`).

0. **First-time bootstrap (interactive — run once per project).**
   - Skip this step if the user pasted a one-off URL (`--url`) or if
     `ptal.config.mjs` exists and `.ptal/personas.mjs` no longer contains
     `// ptal:unbootstrapped` (unless the user explicitly asks to re-bootstrap).
   - Run `npx ptal init --inspect` and read the repo's README, manifests,
     routes/screens/endpoints/commands, auth/plan/billing logic, rate limits,
     and safety guardrails.
   - Run `npx ptal init --kind <web|api|cli>` if `ptal.config.mjs` does not
     exist yet.
   - **Propose a tailored setup to the user before running QA:** present a short
     summary of:
     1. Detected target kind (`web` / `api` / `cli`) and startup/build/health commands
     2. Proposed **slot personas** (slot ID, tier/role, seeded vs. fresh,
        fault-injected, and specific journey/edge cases each slot covers)
     3. Proposed core **journeys** (`.ptal/journeys.md`) and detected
        **by-design / guardrail rules** (`.ptal/by-design.md`)
   - **Ask the user** if any personas, user tiers, critical flows, guardrails,
     or by-design behaviors are missing or should be changed.
   - Once the user confirms or adjusts the proposal, write the customized
     `ptal.config.mjs`, `.ptal/personas.mjs` (**removing** the
     `// ptal:unbootstrapped` marker), `.ptal/journeys.md`, and
     `.ptal/by-design.md` (plus `.ptal/seed.mjs` if seeded slots need fixtures),
     then proceed.

1. **Check the target & baseline.**
   - **Already-running server / pasted URL:** Attach directly with
     `npx ptal start --url <url>` (add `--kind api` for an HTTP API without a
     frontend; no `ptal.config.mjs` needed). Otherwise use `ptal.config.mjs`
     (which declares `target.kind: 'web' | 'api' | 'cli'`).
   - Read `.ptal/by-design.md`, **`.ptal/decisions.jsonl`** (canonical decision
     ledger), **`.ptal/rejections.md`** (human-readable rejections baseline), and
     **`.ptal/rounds.md`** (if they exist). Never re-raise items already rejected
     or covered by a final `human:*` ledger decision unless something changed.
     Also read `.ptal/product-summary.md` or `.ptal/journeys.md` as optional
     context (do not rebuild the mind map automatically).
2. **Start the harness (with round plan & optional recheck).**
   - Run `npx ptal start` (or `npx ptal start --url <url>`). `start` runs
     preflight checks (skipping Chromium for `api`/`cli`), executes any
     configured `smoke` check, creates `<workDir>/current` as `<runDir>`,
     rotates **behavioral personas**, and writes `<runDir>/round-plan.json` and
     `<runDir>/wildcard-context.md` from recent `git log` + `.ptal/rounds.md`.
   - Pass `--fault-seed <n>` to replay a previous HTTP fault schedule,
     `--recheck` to discover open PTAL-filed GitHub issues into
     `<runDir>/rechecks.md` (skipped cleanly if `gh` is unavailable), `--quick`
     for a short pass, or `--wall-clock 60m` when chaining QA + design review.
3. **Plan scope & novelty.**
   - Read `<runDir>/round-plan.json` for each slot's assigned **behavioral
     persona** (`newcomer`, `impatient`, `careless`, `scripter`, `adversary`,
     `long-session`, or `keyboard-a11y`).
   - Include a **wildcard** tester briefed with `<runDir>/wildcard-context.md`
     so recent commits and under-covered areas always get fresh coverage.
   - If `<runDir>/rechecks.md` lists open issues, assign them as **"recheck
     first"** on clean (non-chaos) slots before chaos begins.
   - Include multi-user `drive sync signal` / `drive sync wait` only when the
     product has multi-user or shared-state interactions.
4. **Execute.** Follow [ptal-cuj](../ptal-cuj/SKILL.md). Launch tester
   subagents in parallel (each using only its own `drive` script and adopting
   its assigned behavioral persona). Require testers to flush confirmed findings
   immediately via `drive note` so a wall-clock timeout never drops work.
   - Run HTTP fault presets (`npx ptal faults ...`) on chaos slots when
     configured, and optionally run seeded process-level chaos
     (`npx ptal chaos start --seed <n>` or `npx ptal chaos once server-kill`)
     on local managed backends/daemons in a chaos wave (after clean rechecks).
   - Inspect `npx ptal logs --errors` (shows backend logs, `faults.jsonl`, and
     `chaos.jsonl`). For `web` runs, run
     `npx ptal capture --from-shots --run-dir <runDir>` to deduplicate PNGs.
5. **Verify evidence.** Dispatch a fresh verifier subagent with
   [ptal-verify](../ptal-verify/SKILL.md) to inspect PNGs + `.meta.json` (`web`),
   HTTP `.trace.json` + server logs (`api`), or CLI `.transcript.json` + exit
   codes + `fs-diff` (`cli`), and return candidate findings in plain Markdown.
6. **Triage.** Deduplicate candidates across slots. Drop graceful fault/chaos
   handling, items lacking evidence, low-impact nitpicks, and anything already
   covered by `.ptal/by-design.md`, `.ptal/decisions.jsonl`, or `.ptal/rejections.md`.
7. **Advocate.** If open findings remain, dispatch a **fresh-context** advocate
   subagent with [ptal-advocate](../ptal-advocate/SKILL.md), passing only the
   open findings and evidence (not your private notes).
8. **Adjudicate.** Dispatch a **fresh-context** judge subagent (separate from
   reviewers and advocate) with [ptal-adjudicate](../ptal-adjudicate/SKILL.md),
   the open findings, the advocate's reply, `.ptal/by-design.md`,
   `.ptal/decisions.jsonl`, and `.ptal/rejections.md`. Map
   `accept`/`accept-modified` → `fix` (or `file issue`), `reject` → `reject`,
   and `defer-human` → `""` (undecided). Allow at most one `needs-evidence`
   retest per finding.
9. **Record the round, generate & serve the HTML report.**
   - Write `<runDir>/report-input.json` (see
     [references/report-format.md](./references/report-format.md) — include
     `cujs`, optional `rechecks` with `fixed` / `still-reproduces` / `blocked`
     results, and `items` citing PNGs, `.trace.json`, `.transcript.json`, and
     `file:line`).
   - Run `npx ptal report --input <runDir>/report-input.json --run-dir <runDir> --title "<app> QA" --rejections .ptal/rejections.md`.
   - Record the round in `.ptal/rounds.md` with
     `npx ptal rounds record --run-dir <runDir> --notes "<wildcard area & highlights>"`.
   - Stop the harness (`npx ptal stop`, adding `--clean` for CLI/API runs to
     scrub temp secrets while preserving artifacts) and share the clickable
     report URL and saved HTML path (the user can also run `npx ptal ui` in the
     project directory anytime to browse all saved reports, the Product Book,
     the mind map, and `.ptal/` knowledge files). Never auto-close GitHub issues
     without user confirmation.
