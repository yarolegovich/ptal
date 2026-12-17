# PTAL — Please Take Agentic Look

PTAL (Please Take Agentic Look) is agentic QA and design review for real web
apps. Each slot gets its own browser on its own localhost origin; slots share
one backend, and a fault-injection proxy can fail that API without restarting
the page.

## Quickstart

```bash
npm i -D github:yarolegovich/ptal
npx ptal skills install
npx ptal doctor
```

```text
/ptal qa
```

Ask for `/ptal design` for a screen review. Requires Node.js ≥ 22.
`npx ptal init` scaffolds `ptal.config.mjs` and `.ptal/`.

## Overview

- **QA flow** — discover the app, plan multi-user journeys, drive isolated
  slots, inject faults, write an offline `report.html`.
- **Design review** — capture sweeps, navigation graph, tactical before/after
  pairs, radical mockups, and `design-findings.json`.
- **Solution advocate** — a separate subagent pushes back with checkable
  evidence before a judge decides.
- **Decisions & mind map** — append-only `.ptal/decisions.jsonl` plus a product
  mind map that survives rounds.
- **Discover** — `ptal discover` crawls [examples/catalog](examples/catalog/)
  (and your app) into `app-model.md`.

## Docs

Site: [https://yarolegovich.github.io/ptal/](https://yarolegovich.github.io/ptal/)

| Doc | Contents |
| :--- | :--- |
| [docs/quickstart.html](docs/quickstart.html) | Install, doctor, Vite and direct mode |
| [docs/qa.html](docs/qa.html) / [artifacts.md](docs/artifacts.md) | QA flow and run artifacts |
| [docs/design.html](docs/design.html) | Design review, before/after, mockups |
| [docs/advocate.html](docs/advocate.html) | Pushback / solution advocate |
| [docs/decisions.html](docs/decisions.html) / [review-rounds.md](docs/review-rounds.md) | Ledger, mind map, adjudication |
| [docs/vite-api.md](docs/vite-api.md) | Integrate a Vite + API app |
| [docs/direct-mode.md](docs/direct-mode.md) | Deployed targets |
| [docs/budget.md](docs/budget.md) | Quick / deep run budgets |
| [docs/install.md](docs/install.md) | Install details and skills paths |
| [docs/layout.md](docs/layout.md) | Repository layout |
| [docs/cli.md](docs/cli.md) | Full CLI reference |
| [docs/examples.html](docs/examples.html) | Sample apps |
| [docs/history/SURVEY-AND-ARCHITECTURE.md](docs/history/SURVEY-AND-ARCHITECTURE.md) | Original survey |

Rename from autoqa: prefer `ptal` names; legacy shims still work — see
[docs/rename.md](docs/rename.md).

## License

[MIT](./LICENSE)
