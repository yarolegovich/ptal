# PTAL — agent notes

Conventions for humans and agents that change this repository. They match the
documentation style used in [a2a-serve](https://github.com/yarolegovich/a2a-serve)
(README layout and tone). That repo has no `AGENTS.md` of its own; the rules
below are taken from how its docs are actually written, not invented.

## Documentation

1. **README is a short front door only.** Keep `README.md` to about **40–80
   lines** (hard ceiling ~80). It may contain: title + 1–2 sentence pitch,
   quickstart, a handful of overview bullets, links into `docs/` / the Pages
   site, and a license line. No detailed tables, CLI flags, config dumps,
   architecture breakdowns, or long examples in the README.
2. **Detailed reference lives in `docs/`.** Move walkthroughs, Vite/direct-mode
   setup, budgets, review-round rules, layout maps, and CLI details under
   `docs/` (markdown and/or the Pages HTML). Link them from the README and the
   docs nav. Do not leave useful content only in chat or PR text.
3. **Prefer tables for mappings** in `docs/` (artifact → phase, preset →
   limits, path → role), not long prose.
4. **Tone.** Crisp, technical, short paragraphs. Show commands as fenced shell
   blocks. No emoji decoration, no stock launch-page clichés.
5. **Pages site mirrors the product story.** The GitHub Pages site under
   `docs/` uses the same sectioning and tone: quickstart first, then QA flow,
   design review, advocate, decisions / mind map, examples.
6. **No third-party brand name-drops** in user-facing docs unless the feature
   truly depends on that product. Keep product prose free of unrelated org names.

## Code and compat

- Do not change runtime behavior in a docs-only change.
- PTAL is **skill-driven**: `skills/` teaches the LLM the workflow and role
  rubrics; `bin/ptal.mjs` exposes the user-facing `ptal ui` hub plus internal
  utilities invoked by skills (`start`, `stop`, `capture`, `report`, `faults`,
  `chaos`, `rounds`, `mind-map`).
- The legacy `autoqa` → `ptal` compatibility shims (`autoqa.config.mjs`,
  `.autoqa/`, `AUTOQA_*`, `/_autoqa/…`) have been removed. Use `ptal` names only.

## Tests

- `npm test` must pass before a PR is merged.
- `test/docs.test.mjs` locks the short-README contract and that detailed
  reference files exist under `docs/` (`cli.md`, artifacts, vite-api,
  review-rounds, history survey, and the Pages landing). Update that test when
  you intentionally change the doc contract.
