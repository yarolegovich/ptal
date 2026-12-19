# Layout

| Path | What it is |
| :--- | :--- |
| `bin/ptal.mjs` | CLI entrypoint: user-facing `ptal ui` hub plus internal utilities invoked by skills |
| `src/` | Harness, proxy, driver, capture, crawl, dedup, graph, timeline, findings, rejections, report, design-review, product-map |
| `skills/` | Workflows & roles: `ptal` (QA), `ptal-design`, `ptal-redesign`, `ptal-mind-map`, `ptal-cuj`, `ptal-verify`, `ptal-advocate`, `ptal-adjudicate` |
| `examples/` | Runnable samples: `basic-web`, `catalog`, `buggy-shop`, `deployed-web`, `rn-splittab` |
| `docs/` | GitHub Pages site, CLI reference, HTML report samples, history |
| `test/` | Node built-in test runner (`npm test`) |

<a id="vite-api"></a>
