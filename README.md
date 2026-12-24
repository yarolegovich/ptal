# PTAL — Please Take Agentic Look

Skill-driven code review, live multi-user QA, design critique, and Product Book toolkit for web apps, HTTP APIs, and CLIs. Skills teach your coding agent to test directly with Playwright, `curl`/`fetch`, isolated shells, and fresh-context adversarial debate; PTAL ships the local `ptal ui` hub, self-contained HTML reports, and an optional multi-origin fault/chaos proxy.

![PTAL round walkthrough: fan-out, multi-expert review, advocate debate, and Monograph report](docs/assets/ptal-demo.gif)

## Quickstart

Install PTAL directly as an [Agent Plugin](https://agent-plugins.org/) from `https://github.com/yarolegovich/ptal` (root `plugin.json` + 5 self-contained workflow skills), or ask your coding agent to install it. Then run:

```text
/ptal
```

Or install per-project via npm (Node.js ≥ 22):

```bash
npm i -D github:yarolegovich/ptal
npx ptal skills install
npx ptal init          # optional: scaffold .ptal/ baseline & ptal.config.mjs
```

Run `npx ptal ui` in your project directory to browse saved reports, the Product Book, the mind map, and `.ptal/` knowledge on localhost.

## Workflows

| Command | Scope | Output |
| :--- | :--- | :--- |
| **/ptal** *(default)* | Zero-config multi-angle review (invariants, state, security, performance) | Interactive HTML report, `.ptal/rounds.md`, chat table |
| **/ptal-e2e** | Live multi-actor QA with Playwright, `fetch`/`curl`, or sandboxed CLIs + live faults/chaos | Verified findings, traces/shots, HTML report |
| **/ptal-design** | Tactical UX/DX polish with live before/after captures or CLI/JSON diffs | Side-by-side & compare-slider HTML preview |
| **/ptal-redesign** | Radical flow and IA proposals as standalone HTML/CSS or spec mockups | Debated mockup preview (`ptal report --design`) |
| **/ptal-mind-map** | On-demand editorial Product Book & interactive mind map | `.ptal/product-map.{json,md,html}` + `product-summary.md` |

Every workflow shares the same fresh-context **solution advocate** and **judge** subagents, offline HTML reports (`<tmpdir>/ptal-reports/`), and reconciled ledger (`.ptal/decisions.jsonl` + `.ptal/rejections.md`).

## Docs

Site: [https://yarolegovich.github.io/ptal/](https://yarolegovich.github.io/ptal/)

| Topic | Reference |
| :--- | :--- |
| Setup & modes | [Quickstart](https://yarolegovich.github.io/ptal/quickstart.html) · [install.md](docs/install.md) · [vite-api.md](docs/vite-api.md) · [direct-mode.md](docs/direct-mode.md) |
| QA & non-visual | [QA flow](https://yarolegovich.github.io/ptal/qa.html) · [artifacts.md](docs/artifacts.md) · [non-visual.md](docs/non-visual.md) |
| Design & debate | [Design](https://yarolegovich.github.io/ptal/design.html) · [Advocate](https://yarolegovich.github.io/ptal/advocate.html) |
| Decisions & map | [Decisions](https://yarolegovich.github.io/ptal/decisions.html) · [review-rounds.md](docs/review-rounds.md) |
| CLI & internals | [cli.md](docs/cli.md) · [layout.md](docs/layout.md) · [history](docs/history/SURVEY-AND-ARCHITECTURE.md) · [rename.md](docs/rename.md) |

## License

[MIT](./LICENSE)
