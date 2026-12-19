# PTAL — Please Take Agentic Look

PTAL (Please Take Agentic Look) is a skill-driven QA, design review, redesign,
and product mind-map toolkit for real web apps, HTTP APIs, and CLIs. Skills
teach your coding agent the workflow and role rubrics; isolated slots, seeded
HTTP and process chaos, and an interactive HTML report server run underneath.

## Quickstart

Paste this repository (`https://github.com/yarolegovich/ptal`) into your coding
agent and ask it to install PTAL. Then restart your agent session so the skills
reload, and run:

```text
/ptal
```

Workflows: `/ptal` (QA, default), `/ptal-design`, `/ptal-redesign`, and
`/ptal-mind-map` (on-demand). Run `npx ptal ui` in your project directory to
browse saved reports, the Product Book, the mind map, and `.ptal/` knowledge
files; the remaining `ptal` commands are internal utilities invoked by skills.

**Agent install steps** (Node.js ≥ 22):

```bash
npm i -D github:yarolegovich/ptal
npx ptal skills install
npx ptal init          # if ptal.config.mjs does not exist yet
npx ptal doctor        # run `npx playwright install chromium` if missing
```

## Overview

- **`/ptal` (QA)** — model the app, plan multi-user journeys, drive isolated
  slots, inject live faults, verify screenshots, and serve an interactive report.
- **`/ptal-design`** — tactical screen and flow polish with live CSS/DOM
  before/after pairs.
- **`/ptal-redesign`** — radical flow and IA exploration with standalone
  HTML/CSS mockups; every proposal is debated by the advocate and judge.
- **`/ptal-mind-map`** — explicit, on-demand build/update of
  `.ptal/product-map.{json,md,html}` and `product-summary.md` (never auto-run).
- **Interactive HTML report, UI hub & rejection log** — each run writes a new
  report under `/tmp/ptal-reports/` and serves it locally; run `npx ptal ui` in
  your project dir for a single hub with the reports browser, Product Book, mind
  map, and `.ptal/` knowledge base. Flip decisions (`fix`, `file issue`,
  `reject`), click **Copy decisions**, and rejections append to `.ptal/rejections.md`.

## Docs

Site: [https://yarolegovich.github.io/ptal/](https://yarolegovich.github.io/ptal/)

| Doc | Contents |
| :--- | :--- |
| [Quickstart](https://yarolegovich.github.io/ptal/quickstart.html) / [install.md](docs/install.md) | Agent install, doctor, Vite and direct mode |
| [QA flow](https://yarolegovich.github.io/ptal/qa.html) / [artifacts.md](docs/artifacts.md) | QA flow and run artifacts |
| [Design](https://yarolegovich.github.io/ptal/design.html) | Tactical design review & radical redesign |
| [Advocate](https://yarolegovich.github.io/ptal/advocate.html) | Pushback / solution advocate |
| [Decisions](https://yarolegovich.github.io/ptal/decisions.html) / [review-rounds.md](docs/review-rounds.md) | Rejection log, mind map, adjudication |
| [cli.md](docs/cli.md) / [non-visual.md](docs/non-visual.md) | `ptal ui` hub, internal utility CLI, API/CLI targets, chaos, rounds & rechecks |
| [vite-api.md](docs/vite-api.md) / [direct-mode.md](docs/direct-mode.md) | Vite + API and deployed targets |
| [layout.md](docs/layout.md) / [budget.md](docs/budget.md) | Repository layout and run budgets |
| [history](docs/history/SURVEY-AND-ARCHITECTURE.md) / [rename.md](docs/rename.md) | Original survey and rename note |

## License

[MIT](./LICENSE)
