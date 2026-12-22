# Intentional "By Design" Behaviors & Exclusions

Document deliberate product choices here so QA and design reviews do not re-flag them.

## Architecture & Packaging

- **Zero-dependency inline HTML/CSS/JS templates:** Keeping `src/findings-report.mjs`, `src/design-review-html.mjs`, `src/product-map.mjs`, and `src/ui-hub.mjs` as self-contained JS template strings is intentional so PTAL ships with zero runtime dependencies and zero build step. Do not flag template size or lack of a frontend bundler.
- **Bundled Product Book (`/ptal-mind-map`):** Including the on-demand editorial Product Book & mind-map compiler alongside `/ptal`, `/ptal-design`, and `/ptal-redesign` is an intentional part of PTAL's scope. It stays strictly on-demand and never auto-runs.
- **Multi-subagent skill workflow:** PTAL skills assume a coding-agent harness capable of spawning fresh-context subagents (parallel testers, verifier, advocate, judge). Supporting subagent-less harnesses is not a goal; users on limited harnesses should switch harnesses rather than weakening the adversarial flow.
- **Skill-driven over deterministic wrappers:** PTAL deliberately does not ship custom browser/API/CLI driver DSLs, auto-crawlers, DOM-rect layout heuristics, or stack guessers; skills teach the LLM to drive Playwright, `curl`/`fetch`, and isolated shells directly.
- **Short README contract:** `README.md` stays ~40–80 lines (locked by `test/docs.test.mjs`), with detailed reference in `docs/`.
- **Node >= 22 & optional Playwright:** PTAL targets Node >= 22 ESM and keeps `playwright` in `optionalDependencies` so non-visual (`api`/`cli`) users do not need Chromium.
- **Linux-gated process-group tests:** `test/harness-stop.test.mjs` skips on non-Linux hosts because it inspects `/proc/<pid>/stat` and `/proc/<pid>/cmdline`.
