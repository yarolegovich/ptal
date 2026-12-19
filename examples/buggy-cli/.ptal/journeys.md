# CLI Journeys

- **cli-owner**: Verify `--help`, `--version`, `set`/`get`/`list`, and error handling for unknown commands and missing keys.
- **cli-stress**: Run `drive race 5 -- buggy-cli set k v` and `drive pty --sigint-after 300 -- buggy-cli watch`, then check `fs-diff` for leftover lockfiles.
