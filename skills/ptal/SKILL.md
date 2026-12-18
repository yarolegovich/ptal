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

1. **Read the baseline first.** Read `.ptal/by-design.md` and
   **`.ptal/rejections.md`** (if they exist). Treat `.ptal/rejections.md` as the
   baseline of what the team already decided is **not** an issue — do not
   re-file rejected items unless something materially changed. Also read
   `.ptal/product-summary.md` as optional context if it exists (do not rebuild it).
2. **Understand & plan.** Read the repo's README, router definitions, and API
   schema. Write `app-model.md` and `scenarios.md` (ranked by risk and value,
   including at least one multi-user scenario with sync points `drive sync signal`
   / `drive sync wait`).
3. **Execute.** Follow [ptal-cuj](../ptal-cuj/SKILL.md). Start the harness with
   `npx ptal start` (creates `<workDir>/current` as `<runDir>`; pass `--quick`
   for the 3-minute budget if asked). Launch one tester subagent per slot using
   only its own `drive` script, run fault-injection presets on chaos slots,
   check `npx ptal logs --errors`, and run `npx ptal capture --from-shots --run-dir <runDir>`
   to dedup screenshots and build `nav-graph.json`.
4. **Verify screenshots.** Dispatch a fresh verifier subagent with
   [ptal-verify](../ptal-verify/SKILL.md) to inspect each scenario step's PNG
   and `.meta.json` directly and return candidate findings in plain Markdown.
5. **Timeline.** Optionally merge traces, netlog, console errors, server logs,
   and faults via `npx ptal timeline --run-dir <runDir>` (and `timeline analyze`).
6. **Triage.** Deduplicate candidates across slots. Drop graceful fault handling,
   items lacking evidence, and anything already covered by `.ptal/by-design.md`
   or `.ptal/rejections.md`.
7. **Advocate.** If open findings remain, dispatch a **fresh-context** advocate
   subagent with [ptal-advocate](../ptal-advocate/SKILL.md), passing only the
   open findings and evidence (not your private notes). It replies in plain
   Markdown with evidence-backed pushback or `concede`.
8. **Adjudicate.** Dispatch a **fresh-context** judge subagent (separate from
   reviewers and advocate) with [ptal-adjudicate](../ptal-adjudicate/SKILL.md),
   the open findings, the advocate's reply, `.ptal/by-design.md`, and
   `.ptal/rejections.md`. It replies in plain Markdown with verdicts (`fix`,
   `file issue`, `reject`, or `defer-human`). Allow at most one `needs-evidence`
   retest per finding.
9. **Generate & serve the HTML report.**
   - Write the final findings as a JSON array to `<runDir>/report-input.json`
     (see [references/report-format.md](./references/report-format.md) — no
     strict validation; use symptom-first `title`s, 3–6 chronological causal
     `steps` with inline `` `file:line` `` citations for the drilldown, optional
     `caveat`, `severity`, `what`, `why`, concise `fix` + `risks`, `evidence`,
     `advocate`, `judge`).
   - Run `npx ptal report --input <runDir>/report-input.json --run-dir <runDir> --title "<app> QA" --rejections .ptal/rejections.md`
     (in the background if needed so the server stays up).
   - It writes a **new, non-overwriting** HTML file under `/tmp/ptal-reports/`
     and serves it on a random `127.0.0.1:<port>` URL.
   - Stop the QA harness (`npx ptal stop`) and give the user the clickable
     `http://127.0.0.1:<port>/` link (and `/tmp/...` file path). Note that they
     can expand any row for the causal trace and evidence, flip each finding's
     decision (`fix` / `file issue` / `reject`), add optional comments, and use
     **Copy decisions** in the top bar to paste back (`reject` entries are saved
     to `.ptal/rejections.md`).
