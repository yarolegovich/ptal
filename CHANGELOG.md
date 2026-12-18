# Changelog

## Unreleased

### Added

- GitHub Pages docs site under `docs/` (landing, quickstart, QA, design, advocate, decisions, examples) plus `.github/workflows/pages.yml`.
- `AGENTS.md` documenting README/docs conventions mirrored from a2a-serve's layout and tone.
- Dedicated role skills: `ptal-advocate`, `ptal-adjudicate`, and `ptal-mind-map` (alongside `ptal`, `ptal-cuj`, `ptal-verify`, and `ptal-design-review`).
- Four router modes: `/ptal qa`, `/ptal design` (tactical), `/ptal redesign` (radical), and `/ptal mind-map` (on-demand only).

### Changed

- **Skill-driven architecture & slimmed internal CLI:** Reduced `bin/ptal.mjs` from 27 commands to 13 pure infrastructure utilities (`init`, `doctor`, `skills`, `start`, `stop`, `status`, `logs`, `faults`, `capture`, `timeline`, `decisions`, `report`, `mind-map`). End users paste the repo link to have their agent install PTAL, restart the harness, and run `/ptal <mode>`.
- Pushed triage, deduplication, ledger matching, advocacy, and adjudication completely into role skills (`ptal`, `ptal-verify`, `ptal-design-review`, `ptal-advocate`, `ptal-adjudicate`) — subagents reply in plain Markdown with checkable pointers instead of strict JSONL pipelines.
- Made the product mind map strictly **on-demand** via `/ptal mind-map` (`ptal mind-map`); removed automatic rebuilds from `graph.mjs`, `discover.mjs`, and the `onDecisionsAppended` module-load listener.
- Fixed `<` escaping in `proxy.mjs` HTML injection and broken raw-HTML / `.md` links between `README.md` and GitHub Pages.
- README is a short front door (~60 lines); detailed guides live under `docs/`.
- Package `homepage` / `repository` URLs point at `yarolegovich/ptal` and `https://yarolegovich.github.io/ptal/`.
- **Renamed the project from autoqa to PTAL** (Please Take Agentic Look): `ptal` CLI/package, `ptal.config.mjs`, `.ptal/`, `PTAL_*` env vars, `/_ptal/…` control API.

### Removed

- Legacy `autoqa` compatibility shims (`autoqa.config.mjs`, `.autoqa/`, `AUTOQA_*`, `/_autoqa/…`).
- Deterministic LLM-phase and JSONL-pipeline modules (`src/discover.mjs`, `src/scenarios.mjs`, `src/verify.mjs`, `src/pushback-eval.mjs`, `src/advocate.mjs`, `src/adjudicate.mjs`, `src/findings-merge.mjs`, `src/ledger-match.mjs`, `src/workflow.mjs`) and `.github/workflows/pushback-eval.yml`. Shared constants live in `src/constants.mjs`, and the read-only GET crawler used by `capture` lives in `src/crawl.mjs`.
