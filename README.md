# PTAL — Please Take Agentic Look

PTAL (Please Take Agentic Look) is a skill-driven QA, design review, redesign,
and product mind-map toolkit for real web apps. Skills teach your coding agent
the workflow and role rubrics; isolated localhost browser slots, a live
fault-injection proxy, and offline HTML renderers run underneath.

## Quickstart

Paste this repository (`https://github.com/yarolegovich/ptal`) into your coding
agent and ask it to install PTAL. Then restart your agent session so the new
skills reload, and run:

```text
/ptal qa
```

Other modes: `/ptal design`, `/ptal redesign`, and `/ptal mind-map` (on-demand).
You do not need to invoke `ptal` CLI commands yourself.

**Agent install steps** (Node.js ≥ 22):

```bash
npm i -D github:yarolegovich/ptal
npx ptal skills install
npx ptal init          # if ptal.config.mjs does not exist yet
npx ptal doctor        # run `npx playwright install chromium` if missing
```

## Overview

- **`/ptal qa`** — model the app, plan multi-user journeys, drive isolated
  slots, inject live faults, verify screenshots, and write offline `report.html`.
- **`/ptal design`** — tactical screen and flow review with live CSS/DOM
  before/after pairs and `design-review.html`.
- **`/ptal redesign`** — radical flow and IA exploration with rendered HTML/CSS
  mockups; every item goes through the advocate; taste-only defaults to
  `defer-human`.
- **`/ptal mind-map`** — explicit, on-demand build/update of
  `.ptal/product-map.{json,md,html}` and `product-summary.md` (never auto-run).
- **Advocate, judge & ledger** — fresh-context `ptal-advocate` and
  `ptal-adjudicate` subagents debate open findings before appending verdicts to
  `.ptal/decisions.jsonl`.

## Docs

Site: [https://yarolegovich.github.io/ptal/](https://yarolegovich.github.io/ptal/)

| Doc | Contents |
| :--- | :--- |
| [Quickstart](https://yarolegovich.github.io/ptal/quickstart.html) / [install.md](docs/install.md) | Agent install, doctor, Vite and direct mode |
| [QA flow](https://yarolegovich.github.io/ptal/qa.html) / [artifacts.md](docs/artifacts.md) | QA flow and run artifacts |
| [Design](https://yarolegovich.github.io/ptal/design.html) | Tactical design review & radical redesign |
| [Advocate](https://yarolegovich.github.io/ptal/advocate.html) | Pushback / solution advocate |
| [Decisions](https://yarolegovich.github.io/ptal/decisions.html) / [review-rounds.md](docs/review-rounds.md) | Ledger, on-demand mind map, adjudication |
| [cli.md](docs/cli.md) | Internal utility CLI (invoked by skills) |
| [vite-api.md](docs/vite-api.md) / [direct-mode.md](docs/direct-mode.md) | Vite + API and deployed targets |
| [layout.md](docs/layout.md) / [budget.md](docs/budget.md) | Repository layout and run budgets |
| [history](docs/history/SURVEY-AND-ARCHITECTURE.md) / [rename.md](docs/rename.md) | Original survey and rename note |

## License

[MIT](./LICENSE)
