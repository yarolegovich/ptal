# PTAL — agent notes

Conventions for humans and agents that change this repository. They match the
documentation style used in [a2a-serve](https://github.com/yarolegovich/a2a-serve)
(README layout and tone). That repo has no `AGENTS.md` of its own; the rules
below are taken from how its docs are actually written, not invented.

## Documentation

1. **README is the front door.** Open with one sentence that says what the tool
   is, then a copy-pasteable quickstart. Do not lead with marketing copy.
2. **Layout table early.** Near the top, a `Path | What it is` table that maps
   the tree a newcomer needs (`bin/`, `src/`, `skills/`, `examples/`, `docs/`,
   `test/`).
3. **Prefer tables for mappings.** When relating A→B (artifact → phase, harness
   event → status, preset → limits), use a compact markdown table instead of
   long prose.
4. **Keep the README short.** Deep walkthroughs, CLI flag lists, and history
   belong under `docs/`, not in the README. Link them from a short "Further
   reading" or "Documentation" section.
5. **Tone.** Crisp, technical, short paragraphs. Show commands as fenced shell
   blocks. No emoji decoration, no stock launch-page clichés.
6. **Status belongs in the README.** Say what is tested and what is not, when
   that list is useful. Prefer honesty over polish.
7. **Pages site mirrors the README.** The GitHub Pages site under `docs/` uses
   the same sectioning and tone: quickstart first, then the QA flow, design
   review, advocate, decisions / mind map, examples. Do not invent a second
   product story.
8. **No third-party brand name-drops** in user-facing docs unless the feature
   truly depends on that product. Keep product prose free of unrelated org names.

## Code and compat

- Do not change runtime behavior in a docs-only change.
- Keep the autoqa → PTAL compatibility shims (`autoqa.config.mjs`, `.autoqa/`,
  `AUTOQA_*`, `/_autoqa/…`) until the changelog says they are gone.
- Prefer the `ptal` names in new prose and new code paths.

## Tests

- `npm test` must pass before a PR is merged.
- `test/docs.test.mjs` locks README structure (quickstart → artifacts → Vite
  integrate → review rounds) and the presence of `docs/cli.md` and
  `docs/history/SURVEY-AND-ARCHITECTURE.md`. Update that test when you
  intentionally change the doc contract.
