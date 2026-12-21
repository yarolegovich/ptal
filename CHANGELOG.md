# Changelog

## Unreleased

### Added

- Local `ptal ui` project hub browsing saved QA and Design Review reports, the on-demand Product Book & mind map, and `.ptal/` knowledge files with live `/api/reject` ledger sync.
- Non-visual target support (`target.kind`: `web`, `api`, `cli`) alongside seeded, replayable process-level chaos (`ptal chaos`) scoped to PTAL-managed backend PIDs and logged to `chaos.jsonl`.
- Unified "Studio Monograph" light/dark styling with live Hub-to-iframe theme synchronization and distinct `P0`/`P1`/`P2` severity badges across `ptal ui`, QA reports, Design Review reports, and the Product Book.
- GitHub Pages docs site under `docs/` (landing, quickstart, QA, design, advocate, decisions, examples) plus `.github/workflows/pages.yml`.
- `AGENTS.md` documenting README/docs conventions and the skill-driven architecture.
- Workflow-level skills (`/ptal`, `/ptal-design`, `/ptal-redesign`, `/ptal-mind-map`) and dedicated fresh-context role skills (`ptal-cuj`, `ptal-verify`, `ptal-advocate`, `ptal-adjudicate`).

### Changed

- **Skill-driven architecture:** Refactored PTAL to let coding agents drive Playwright, `curl`/`fetch`, and isolated temp-`HOME` shells directly using sharp skill playbooks, while `bin/ptal.mjs` focuses on reusable utilities (`ui`, `report`, `mind-map`, `init`, `skills install`, and optional multi-origin fault/chaos proxy commands `start`/`stop`/`status`/`logs`/`faults`/`chaos`).
- **Reconciled decisions ledger & rejections baseline:** Selecting `reject` in a served HTML report or in `ptal ui` records a final `human:ui` verdict to `.ptal/decisions.jsonl` and mirrors a concise bullet to `.ptal/rejections.md`.
- **Compact interactive HTML reports:** `ptal report` and `ptal report --design` write unique, non-overwriting offline HTML reports under `<tmpdir>/ptal-reports/` and serve them locally on `127.0.0.1` (`--no-serve` to skip), with per-item decisions, comments, and **Copy decisions** / **Copy feedback** Markdown export.
- **Permissive inputs & plain-Markdown debate:** Subagents (`ptal-verify`, `ptal-advocate`, `ptal-adjudicate`) respond in plain Markdown with checkable pointers instead of strict JSONL schemas; `findings.mjs` and `decisions.mjs` accept flexible shapes.
- **On-demand Product Book & mind map:** `.ptal/product-map.{json,md,html}` and `.ptal/product-summary.md` compile strictly on demand via `/ptal-mind-map` (`ptal mind-map`) from `.ptal/product-book.json` and `.ptal/decisions.jsonl`.
- **Renamed from `autoqa` to PTAL** (Please Take Agentic Look): `ptal` CLI/package, `ptal.config.mjs`, `.ptal/`, `PTAL_*` env vars, `/_ptal/…` control API.
- README kept as a short front door (~60–80 lines); detailed guides and CLI reference live under `docs/`.

### Removed

- Legacy `autoqa` compatibility shims (`autoqa.config.mjs`, `.autoqa/`, `AUTOQA_*`, `/_autoqa/…`).
- Bespoke driver DSLs, heuristic crawlers/scanners, and deterministic LLM-phase JSONL pipelines (`src/driver.mjs`, `src/cli-driver.mjs`, `src/crawl.mjs`, `src/dedup.mjs`, `src/graph.mjs`, `src/doctor.mjs`, `src/design-review.mjs`, `src/personas.mjs`, `src/recheck.mjs`, `src/rounds.mjs`, `src/discover.mjs`, `src/scenarios.mjs`, `src/verify.mjs`, `src/pushback-eval.mjs`, `src/advocate.mjs`, `src/adjudicate.mjs`, `src/findings-merge.mjs`, `src/ledger-match.mjs`, `src/workflow.mjs`) and `.github/workflows/pushback-eval.yml`.
