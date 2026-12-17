# Changelog

## Unreleased

### Added

- GitHub Pages docs site under `docs/` (landing, quickstart, QA, design, advocate, decisions, examples) plus `.github/workflows/pages.yml`.
- `AGENTS.md` documenting README/docs conventions mirrored from a2a-serve's layout and tone.

### Changed

- README gains a Layout table and links into the docs site; further reading lists the Pages pages.
- Package `homepage` / `repository` URLs point at `yarolegovich/ptal` and `https://yarolegovich.github.io/ptal/`.

### Changed

- **Renamed the project from autoqa to PTAL** (Please Take Agentic Look) to avoid association with an unrelated project.
  - Package and CLI: `ptal` (`npx ptal …`)
  - Config: `ptal.config.mjs` (legacy `autoqa.config.mjs` still loads with a deprecation warning)
  - Docs/ledger directory: `.ptal/` (legacy `.autoqa/` still reads with a deprecation warning)
  - Env vars: `PTAL_*` (legacy `AUTOQA_*` still accepted with a deprecation warning)
  - Skills: `ptal`, `ptal-cuj`, `ptal-verify`, `ptal-design-review`
  - Control API: `/_ptal/…` (legacy `/_autoqa/…` still accepted)
