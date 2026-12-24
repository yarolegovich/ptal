---
name: ptal
description: >-
  Run a lean, multi-angle repository code review (`/ptal`) focusing on
  correctness, invariants, local state lifecycle & robustness, security, and
  performance. Use when asked to review a codebase, branch, PR, or diff with
  PTAL. Fans out parallel read-only reviewer subagents, deduplicates and filters
  out nitpicks, runs fresh-context advocate and judge subagents, records
  .ptal/rounds.md, renders an interactive HTML report, and prints a summary table.
license: MIT
compatibility: Requires Node.js >= 22 for the bundled report renderer (scripts/ptal.mjs).
---

# PTAL — Multi-Angle Review Workflow (`/ptal`)

`/ptal` runs a **lean, multi-angle repository review** — no server boot,
`ptal.config.mjs`, or browser setup required. It works on any repository (web
apps, APIs, CLIs, libraries, services, or a targeted diff/path) while keeping
PTAL's full adversarial debate, decision ledger, and interactive HTML report.

For other workflows, invoke them directly:
- `/ptal-e2e` — full end-to-end runtime QA (Playwright / API / CLI sessions, behavioral personas, HTTP fault proxy, process chaos)
- `/ptal-design` — tactical UX/DX review (live CSS/DOM before/after PNGs via Playwright, or terminal/JSON diffs for CLI/API)
- `/ptal-redesign` — radical flow, IA, command-tree, or API exploration (standalone HTML/terminal/spec mockups)
- `/ptal-mind-map` — on-demand editorial Product Book & mind map (never auto-run)

PTAL bundles **reusable utilities** via [scripts/ptal.mjs](./scripts/ptal.mjs) (run `node <skill-dir>/scripts/ptal.mjs <command>` from the project root; `npx ptal` also works when installed in `devDependencies`):
- `report` / `report --design` — interactive HTML report templates with live Reject → `.ptal/decisions.jsonl` + `.ptal/rejections.md`
- `mind-map` — offline Product Book & mind-map compiler from `.ptal/product-book.json`
- `ui` — single local hub browsing all reports, Product Book, mind map, and `.ptal/` knowledge

## Workflow

Adapt scope and lens count to the target and user request — skip ceremony that doesn't fit.

1. **Read baseline & determine scope (no setup prompt or server boot).**
   - Read `.ptal/by-design.md`, **`.ptal/decisions.jsonl`** (canonical append-only decision ledger; `human:*` lines are final), **`.ptal/rejections.md`** (synced rejections baseline), `.ptal/rounds.md`, and optional `.ptal/product-summary.md` if they exist. Do **not** require `ptal.config.mjs`, `ptal init`, or a first-time setup confirmation.
   - Resolve scope from the user request and git state (explicit user scope always wins):
     - **Targeted paths / modules** when named by the user, or **whole repository** if the user explicitly asks for a full audit.
     - **Diff-scoped (default on feature branches or dirty trees):** When on a non-default branch (anything other than the repo's default branch, e.g. `main`/`master`) or when uncommitted changes exist, automatically audit the diff (`git diff <base>...HEAD` plus any staged/unstaged/untracked changes) and include the **Diff Regression & Contract Drift** lens.
     - **Whole repository (default on a clean default branch or non-git dir):** Audit the whole repository, prioritizing entrypoints, core state/I/O/concurrency/auth modules, and recent `git log -n 10 --oneline`.
   - Build a brief in-memory architecture/scope map (key modules, entrypoints, state boundaries) so parallel reviewers start oriented instead of repeating repo discovery.

2. **Fan out parallel multi-angle reviewer subagents.**
   - Launch read-only fresh-context reviewer subagents in parallel — one per lens (adapt or narrow if the user specifies focus areas; scale to 2–3 on small diffs):
     - **Correctness, Invariants & State Lifecycle** — logic bugs, broken invariants across module boundaries, local state cleanup, resource/timer/handle/listener leaks, partial-failure rollback, idempotency, concurrency/races, error/signal/restart robustness, silent data corruption.
     - **Security & Trust Boundaries** — injection, path/symlink traversal, authz/authn gaps, CSRF/origin checks, secret/token leaks, untrusted input parsing, sandbox escapes.
     - **Performance & Resource Bounds** — unbounded memory/cache/queue growth, `O(n²)` hot paths, blocking I/O on hot paths, N+1 calls/queries, redundant work, missing backpressure/limits.
     - *(Included on branch/diff reviews)* **Diff Regression & Contract Drift** — behavioral regressions, broken callers/exports, or config/doc drift introduced by the diff.
   - Pass each reviewer the scope/module map plus `.ptal/by-design.md` and `.ptal/rejections.md` (if present) so they skip already-settled behavior.
   - **Hard evidence bar (every candidate must include):**
     - Verified `file:line` citations read directly from disk.
     - A 3–6 step causal execution trace (`steps`) proving **reachability** (trigger → broken invariant / observable failure), not speculation.
     - Concrete `fix` proposal, initial `risks`, severity (`P0`/`P1`/`P2`), and lens `category`.
   - **Verification poking allowed (read-only):** Reviewers do not boot full app stacks, but may run fast read-only checks (existing unit tests, a short targeted repro snippet, or read-only requests against an already-running local app URL) to verify reachability. **Never run writes against production.**
   - **Noise ban:** Instruct reviewers to drop style nits, readability-only refactors, and unreachable theoretical super-edge-cases. Prefer 3 high-signal bugs over 15 weak ones.

3. **Deduplicate & filter aggressively.**
   - Merge overlapping findings across lenses into a **single root-cause finding** (keeping the clearest causal trace and noting affected lenses).
   - Spot-check cited `file:line` references and symbols directly.
   - Drop anything already covered by `.ptal/by-design.md`, `human:*` in `.ptal/decisions.jsonl`, or `.ptal/rejections.md`, plus super-edge-cases, low-impact nitpicks, and unverified claims.

4. **Advocate.**
   - If open findings remain, dispatch fresh-context advocate subagent(s) following [references/advocate.md](./references/advocate.md), passing only the open findings and cited evidence (not your private notes).
   - For larger finding sets (>6–8 findings), shard into parallel fresh-context advocate subagents (4–6 findings per batch, grouped by module or lens) so context stays sharp.
   - The advocate defends intentional or guarded-upstream behavior with checkable evidence **and** surfaces concrete **fix risks / blast radius** even when conceding.

5. **Adjudicate.**
   - Dispatch a separate fresh-context judge subagent following [references/adjudicate.md](./references/adjudicate.md) with the open findings, advocate reply(ies), `.ptal/by-design.md`, `.ptal/decisions.jsonl`, and `.ptal/rejections.md`.
   - Map `accept`/`accept-modified` → `fix` (folding in advocate/judge fix adjustments and surfaced `risks`), `reject` → `reject`, and `defer-human` → `""` (undecided).
   - Allow at most one `needs-evidence` targeted verification check per finding (reading a caller/guard, running a quick read-only snippet/test, or poking an already-running local URL).

6. **Render HTML report, record `.ptal/rounds.md`, and summarize.**
   - Write `<runDir>/report-input.json` (prefer gitignored `.ptal/runs/<run-id>/` when `.ptal/runs` is gitignored, otherwise `<tmpdir>/ptal-runs/<run-id>/`; see [references/report-format.md](./references/report-format.md)):
     - Set `roundMeta: { kind: "review", commit, scope, lenses }`.
     - Populate `lenses` with one coverage entry per lens reviewed (`status: "issue"` or `"passed"`, with concise `notes`).
     - Populate `items` ordered highest to lowest impact, with `severity`, `title`, `what`, `why`, `fix`, `risks`, `steps`, `caveat`, `evidence` (`file:line`), `advocate`, `judge`, and `decision`.
   - Render & serve using the bundled CLI runner:
     ```bash
     node <skill-dir>/scripts/ptal.mjs report --input <runDir>/report-input.json --run-dir <runDir> --title "<app> Review" --rejections .ptal/rejections.md
     ```
   - **Always record the round:** Ensure `.ptal/rounds.md` exists (creating `.ptal/rounds.md` with the standard PTAL Rounds table header if absent) and append one summary row (`date`, `commit`, `review`, `scope`, `lenses`, `diff/novelty`, `finding counts`, `-`, `notes`).
   - Share the clickable report URL and saved HTML path (mention `node <skill-dir>/scripts/ptal.mjs ui` or `npx ptal ui` to browse all saved reports, Product Book, mind map, and `.ptal/` knowledge together), **and** include a concise Markdown summary table right in your reply:
     ```markdown
     | Sev | What's broken | Fix proposal | Risks |
     | :--- | :--- | :--- | :--- |
     ```
