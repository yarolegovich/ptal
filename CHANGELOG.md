# Changelog

## Unreleased

### Changed

- **Renamed the project from autoqa to PTAL** (Please Take Agentic Look) to avoid association with an unrelated project.
  - Package and CLI: `ptal` (`npx ptal …`)
  - Config: `ptal.config.mjs` (legacy `autoqa.config.mjs` still loads with a deprecation warning)
  - Docs/ledger directory: `.ptal/` (legacy `.autoqa/` still reads with a deprecation warning)
  - Env vars: `PTAL_*` (legacy `AUTOQA_*` still accepted with a deprecation warning)
  - Skills: `ptal`, `ptal-cuj`, `ptal-verify`, `ptal-design-review`
  - Control API: `/_ptal/…` (legacy `/_autoqa/…` still accepted)
