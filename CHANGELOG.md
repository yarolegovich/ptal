# Changelog

## Unreleased

### Added

- GitHub Pages docs site under `docs/` (landing, quickstart, QA, design, advocate, decisions, examples) plus `.github/workflows/pages.yml`.
- `AGENTS.md` documenting README/docs conventions mirrored from a2a-serve's layout and tone.
- Dedicated role skills: `ptal-advocate`, `ptal-adjudicate`, and `ptal-mind-map` (alongside `ptal`, `ptal-cuj`, `ptal-verify`, and `ptal-design-review`).
- Four router modes: `/ptal qa`, `/ptal design` (tactical), `/ptal redesign` (radical), and `/ptal mind-map` (on-demand only).

### Changed

- **Workflow-level routing:** Replaced the single `/ptal` skill router with direct workflow skills: `/ptal` (defaults to QA), `/ptal-design` (tactical), `/ptal-redesign` (radical), and `/ptal-mind-map` (on-demand), alongside role skills (`ptal-cuj`, `ptal-verify`, `ptal-advocate`, `ptal-adjudicate`).
- **Dropped programmatic ID/schema enforcement:** Simplified `findings.mjs`, `decisions.mjs`, `design-review.mjs`, and `drive note` to be permissive (accepting any ID, extra fields, or prose) and dropped `ptal decisions` from `bin/ptal.mjs` (now 12 pure action/capture/render utilities).
- **Compact interactive HTML report & rejection log:** `ptal report` writes a unique, non-overwriting HTML file under `/tmp/ptal-reports/` (never clobbering `report.md`) and serves it on a random `127.0.0.1` port (`--no-serve` to skip). Compact columns: Severity, Title, What & Why (2 paragraphs), Fix & Risks, and user-changeable Decision (`fix`, `file issue`, `reject`), with a **Copy decisions** button in the top bar for LLM pasting and automatic logging of rejected items to `.ptal/rejections.md` as a baseline of non-issues.
- Pushed triage, deduplication, ledger matching, advocacy, and adjudication completely into role skills (`ptal`, `ptal-verify`, `ptal-design-review`, `ptal-advocate`, `ptal-adjudicate`) — subagents reply in plain Markdown with checkable pointers instead of strict JSONL pipelines.
- Made the product mind map strictly **on-demand** via `/ptal mind-map` (`ptal mind-map`); removed automatic rebuilds from `graph.mjs`, `discover.mjs`, and the `onDecisionsAppended` module-load listener.
- Fixed `<` escaping in `proxy.mjs` HTML injection and broken raw-HTML / `.md` links between `README.md` and GitHub Pages.
- README is a short front door (~60 lines); detailed guides live under `docs/`.
- Package `homepage` / `repository` URLs point at `yarolegovich/ptal` and `https://yarolegovich.github.io/ptal/`.
- **Renamed the project from autoqa to PTAL** (Please Take Agentic Look): `ptal` CLI/package, `ptal.config.mjs`, `.ptal/`, `PTAL_*` env vars, `/_ptal/…` control API.

### Removed

- Legacy `autoqa` compatibility shims (`autoqa.config.mjs`, `.autoqa/`, `AUTOQA_*`, `/_autoqa/…`).
- Deterministic LLM-phase and JSONL-pipeline modules (`src/discover.mjs`, `src/scenarios.mjs`, `src/verify.mjs`, `src/pushback-eval.mjs`, `src/advocate.mjs`, `src/adjudicate.mjs`, `src/findings-merge.mjs`, `src/ledger-match.mjs`, `src/workflow.mjs`) and `.github/workflows/pushback-eval.yml`. Shared constants live in `src/constants.mjs`, and the read-only GET crawler used by `capture` lives in `src/crawl.mjs`.
