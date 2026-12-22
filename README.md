# PTAL — Please Take Agentic Look

PTAL (Please Take Agentic Look) is a skill-driven QA, design review, redesign,
and Product Book toolkit for web apps, HTTP APIs, and CLIs. Skills teach your
coding agent how to test directly with standard tools (Playwright, `curl`/`fetch`,
isolated shells) and fresh-context adversarial debate; PTAL ships only the
reusable utilities an LLM would otherwise waste tokens reinventing: interactive
HTML report templates, the local `ptal ui` hub, and an optional multi-origin
HTTP fault & process chaos proxy.

## Quickstart

Paste this repository (`https://github.com/yarolegovich/ptal`) into your coding
agent and ask it to install PTAL. Then restart your agent session so the skills
reload, and run:

```text
/ptal
```

Workflows: `/ptal` (multi-angle review, default), `/ptal-e2e` (live runtime QA),
`/ptal-design`, `/ptal-redesign`, and `/ptal-mind-map` (on-demand). Run
`npx ptal ui` in your project directory to browse saved reports, the Product
Book, the mind map, and `.ptal/` knowledge.

**Agent install steps** (Node.js ≥ 22):

```bash
npm i -D github:yarolegovich/ptal
npx ptal skills install
npx ptal init          # optional: scaffold .ptal/ baseline files & ptal.config.mjs
```

## Overview

- **`/ptal` (multi-angle review, default)** — lean, zero-config repository
  review across correctness/invariants/state-lifecycle, security, and
  performance lenses; deduplicates and filters noise, debates findings and fix
  risks with fresh advocate/judge subagents, records `.ptal/rounds.md`, and
  renders an interactive HTML report plus a chat summary table.
- **`/ptal-e2e` (runtime QA)** — rotate behavioral personas, drive live web apps
  with Playwright, APIs with `fetch`/`curl`, or CLIs in isolated sandboxes,
  inject HTTP/process chaos when useful, and adjudicate verified evidence.
- **`/ptal-design`** — tactical UX/DX polish with live Playwright CSS/DOM
  before/after PNGs (or terminal/JSON diffs for CLI/API).
- **`/ptal-redesign`** — radical flow and IA exploration with standalone
  HTML/CSS or spec mockups; every proposal is debated by the advocate and judge.
- **`/ptal-mind-map`** — explicit, on-demand editorial Product Book & mind map
  (`.ptal/product-book.json` → `.ptal/product-map.{json,md,html}` + `product-summary.md`).
- **HTML templates, `ptal ui` hub & reconciled ledger** — `ptal report` renders
  unique reports under `<tmpdir>/ptal-reports/`; `npx ptal ui` browses all
  reports, Product Book, mind map, and `.ptal/` knowledge on localhost. Rejecting
  an item records to both `.ptal/decisions.jsonl` and `.ptal/rejections.md`.

## Docs

Site: [https://yarolegovich.github.io/ptal/](https://yarolegovich.github.io/ptal/)

| Doc | Contents |
| :--- | :--- |
| [Quickstart](https://yarolegovich.github.io/ptal/quickstart.html) / [install.md](docs/install.md) | Agent install, Vite and direct mode |
| [QA flow](https://yarolegovich.github.io/ptal/qa.html) / [artifacts.md](docs/artifacts.md) | QA flow and run artifacts |
| [Design](https://yarolegovich.github.io/ptal/design.html) | Tactical design review & radical redesign |
| [Advocate](https://yarolegovich.github.io/ptal/advocate.html) | Pushback / solution advocate |
| [Decisions](https://yarolegovich.github.io/ptal/decisions.html) / [review-rounds.md](docs/review-rounds.md) | Decisions ledger, rejections, mind map, adjudication |
| [cli.md](docs/cli.md) / [non-visual.md](docs/non-visual.md) | `ptal ui` hub, report templates, fault proxy & process chaos |
| [vite-api.md](docs/vite-api.md) / [direct-mode.md](docs/direct-mode.md) | Vite + API and deployed targets |
| [layout.md](docs/layout.md) / [history](docs/history/SURVEY-AND-ARCHITECTURE.md) | Repository layout and original survey |
| [rename.md](docs/rename.md) | Rename note (`autoqa` → `ptal`) |

## License

[MIT](./LICENSE)
