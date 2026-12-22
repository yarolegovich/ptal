# Layout

| Path | What it is |
| :--- | :--- |
| `bin/ptal.mjs` | CLI entrypoint: `ptal ui` hub, HTML report/book templates (`report`, `mind-map`), and optional fault/chaos proxy (`start`, `stop`, `faults`, `chaos`) |
| `src/` | Focused utilities: `proxy`, `chaos`, `sync`, `harness`, `findings-report`, `design-review-html`, `product-map`, `ui-hub`, `ui-shared`, `decisions`, `rejections`, `skills`, `config` |
| `skills/` | High-craft LLM playbooks & role rubrics: `ptal` (multi-angle review), `ptal-e2e` (runtime QA), `ptal-design`, `ptal-redesign`, `ptal-mind-map`, `ptal-cuj`, `ptal-verify`, `ptal-advocate`, `ptal-adjudicate` |
| `examples/` | Runnable samples: `basic-web`, `catalog`, `buggy-shop`, `buggy-api`, `buggy-cli`, `deployed-web`, `rn-splittab` |
| `docs/` | GitHub Pages site, CLI reference, HTML report samples, history |
| `test/` | Node built-in test runner (`npm test`) |

<a id="vite-api"></a>
