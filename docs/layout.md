# Layout

| Path | What it is |
| :--- | :--- |
| `plugin.json` | Canonical [Agent Plugins](https://agent-plugins.org/) v1.1.0 manifest (source of truth for `.claude-plugin/plugin.json`) |
| `assets/` | Portable plugin icon (`icon.png`, `icon.svg`) |
| `bin/ptal.mjs` | CLI entrypoint: `ptal ui` hub, HTML report/book templates (`report`, `mind-map`), and optional fault/chaos proxy (`start`, `stop`, `faults`, `chaos`) |
| `src/` | Focused utilities: `proxy`, `chaos`, `sync`, `harness`, `findings-report`, `design-review-html`, `product-map`, `ui-hub`, `ui-shared`, `decisions`, `rejections`, `skills`, `config` |
| `skills/` | 5 self-contained workflow skills (`ptal`, `ptal-e2e`, `ptal-design`, `ptal-redesign`, `ptal-mind-map`), each bundling its own `references/` role playbooks and `scripts/ptal.mjs` CLI launcher |
| `scripts/` | Plugin sync tooling (`sync-plugin.mjs`) and shared `skill-sources/` synced into `skills/` and `.claude-plugin/` |
| `examples/` | Runnable samples: `basic-web`, `catalog`, `buggy-shop`, `buggy-api`, `buggy-cli`, `deployed-web`, `rn-splittab` |
| `docs/` | GitHub Pages site, CLI reference, HTML report samples, history |
| `test/` | Node built-in test runner (`npm test`) |

<a id="vite-api"></a>
