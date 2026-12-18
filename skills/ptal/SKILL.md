---
name: ptal
description: >-
  Run an end-to-end PTAL QA pass (default). Models the app, plans multi-user
  journeys, drives isolated browser slots with live fault injection, verifies
  screenshots, runs advocate/judge debate in plain Markdown, and serves an
  interactive HTML issue report on a random localhost port.
---

# PTAL — QA Workflow (`/ptal`)

`/ptal` runs a **functional, multi-user CUJ, and fault-injection QA pass**.
For other workflows, invoke them directly:
- `/ptal-design` — tactical design review (before/after CSS/DOM polish)
- `/ptal-redesign` — radical flow & IA exploration (HTML/CSS mockups)
- `/ptal-mind-map` — on-demand product mind map (never auto-run)

End users **never** invoke `ptal` CLI commands directly. There is no rigid
schema or ID-format enforcement — trust your judgment, communicate between
subagents in plain Markdown, and call `npx ptal` utilities only for actions,
capturing, and rendering/serving the final HTML report.

## Workflow

Adapt the steps below to the app and the user's request — skip ceremony that
doesn't fit (e.g., single-user apps don't need multi-user sync, and a pasted URL
doesn't need a new `ptal.config.mjs`).

1. **Check the target & baseline.**
   - **Already-running server / pasted URL:** If the user pasted a URL (e.g.
     `http://localhost:3000`) or instructions for an already-running server,
     attach directly with `npx ptal start --url <url>` (no `ptal.config.mjs`
     needed; do not start a duplicate server). Otherwise use the project's
     `ptal.config.mjs`.
   - Read `.ptal/by-design.md` and **`.ptal/rejections.md`** (if they exist).
     Treat `.ptal/rejections.md` as the baseline of what the team already
     decided is **not** an issue — do not re-file rejected items unless
     something materially changed. Also read `.ptal/product-summary.md` or
     `.ptal/journeys.md` as optional context if present (do not rebuild the
     mind map automatically).
2. **Start the harness.** Run `npx ptal start` (or `npx ptal start --url <url>`
   for a running server). `start` automatically runs preflight checks and
   creates `<workDir>/current` as `<runDir>`. Pass `--quick` for a short pass
   or `--wall-clock 60m` when chaining QA + design review so the 30-minute
   default budget doesn't cut off later shots.
3. **Plan scope (keep it light).** If `.ptal/journeys.md` or the user's prompt
   already defines what to test, use it directly — you do **not** have to write
   `app-model.md` or `scenarios.md` from scratch. When exploring an unfamiliar
   repo, read its README, routes, and API, and jot brief notes in `<runDir>/`.
   Include a multi-user scenario (`drive sync signal` / `drive sync wait`)
   **only when the app actually has multi-user or shared-state interactions** —
   skip it for single-user apps.
4. **Execute.** Follow [ptal-cuj](../ptal-cuj/SKILL.md). Launch tester
   subagents for the relevant slots (each using only its own `drive` script),
   run fault-injection presets on chaos slots when configured, inspect
   `npx ptal logs --errors`, and run `npx ptal capture --from-shots --run-dir <runDir>`
   to deduplicate screenshots.
5. **Verify screenshots.** Dispatch a fresh verifier subagent with
   [ptal-verify](../ptal-verify/SKILL.md) to inspect key PNGs and `.meta.json`
   sidecars directly and return candidate findings in plain Markdown.
6. **Triage.** Deduplicate candidates across slots. Drop graceful fault handling,
   items lacking evidence, low-impact nitpicks, and anything already covered by
   `.ptal/by-design.md` or `.ptal/rejections.md`.
7. **Advocate.** If open findings remain, dispatch a **fresh-context** advocate
   subagent with [ptal-advocate](../ptal-advocate/SKILL.md), passing only the
   open findings and evidence (not your private notes). It replies in plain
   Markdown with evidence-backed pushback or `concede`.
8. **Adjudicate.** Dispatch a **fresh-context** judge subagent (separate from
   reviewers and advocate) with [ptal-adjudicate](../ptal-adjudicate/SKILL.md),
   the open findings, the advocate's reply, `.ptal/by-design.md`, and
   `.ptal/rejections.md`. It replies in plain Markdown with verdicts (`accept`,
   `accept-modified`, `reject`, `defer-human`, or `needs-evidence`). Map
   `accept`/`accept-modified` → `fix` (or `file issue`), `reject` → `reject`,
   and `defer-human` → `""` (undecided) in the report. Allow at most one
   `needs-evidence` retest per finding.
   *(Tip: if running `/ptal` and `/ptal-design` together in one session, run a
   single combined Advocate + Judge pass so overlapping findings aren't debated
   twice.)*
9. **Generate & serve the HTML report.**
   - Write the final payload to `<runDir>/report-input.json` (see
     [references/report-format.md](./references/report-format.md) — no strict
     validation; include `cujs` listing each journey tested for the report's
     interactive clicker checklist, plus `items` with symptom-first `title`s,
     3–6 chronological causal `steps` with inline `` `file:line` `` citations,
     optional `caveat`, `severity`, `what`, `why`, concise `fix` + `risks`,
     `evidence`, `advocate`, `judge`).
   - Run `npx ptal report --input <runDir>/report-input.json --run-dir <runDir> --title "<app> QA" --rejections .ptal/rejections.md`
     (in the background if needed so the server stays up, or `--no-serve` for a
     standalone file).
   - It writes a **new, non-overwriting** HTML file under your OS temp directory
     (`<tmpdir>/ptal-reports/`, i.e. `os.tmpdir()`) and serves it on a random
     `127.0.0.1:<port>` URL.
   - Stop the QA harness (`npx ptal stop`, or `npx ptal stop --url <url>` if
     started with `--url`) and give the user the clickable link and saved HTML
     path. Note that they can toggle light/dark mode, check off CUJs tested,
     expand any row for the causal trace and evidence, flip each finding's
     decision (`fix` / `file issue` / `reject`), add optional comments, and use
     **Copy decisions** to paste back (`reject` entries save to
     `.ptal/rejections.md`).
