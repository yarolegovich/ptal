# Install

Requires **Node.js >= 22**.

## Agent Plugin (recommended)

PTAL is packaged as a conforming [Agent Plugin](https://agent-plugins.org/) (`plugin.json` at the package root, portable icon under `assets/`, and 5 self-contained workflow skills under `skills/`). Point any Agent Plugins client at `https://github.com/yarolegovich/ptal` (or a local checkout) and run `/ptal`, `/ptal-e2e`, `/ptal-design`, `/ptal-redesign`, or `/ptal-mind-map` in any repository — each skill bundles `scripts/ptal.mjs` to invoke PTAL's bundled CLI without requiring a per-repo `npm install`.

## Per-project npm install

For clients without a native Agent Plugins loader, install into a project directly:

```bash
npm i -D github:yarolegovich/ptal
npx ptal skills install
npx ptal init
```

## Registry & SSH alternatives

- **SSH**: `npm i -D git+ssh://git@github.com/yarolegovich/ptal.git`
- **Private registry**:

```bash
npm i -D ptal --registry https://your-private-registry.example
```

## Notes

- `npx ptal skills install` copies all 5 self-contained workflow skills (`ptal`, `ptal-e2e`, `ptal-design`, `ptal-redesign`, `ptal-mind-map`) into `.claude/skills` and `.agents/skills` (use `--dir` or `--target` to narrow). Re-running refreshes PTAL skills, cleans up superseded internal role skill directories, and leaves unrelated skills alone.
- The package root ships `plugin.json` (Agent Plugins v1.1.0) plus synced `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` compatibility manifests (Claude Code: `/plugin install ptal --marketplace yarolegovich/ptal`, or `claude plugin marketplace add yarolegovich/ptal && claude plugin install ptal@ptal`).
- For web targets, install Chromium once with `npx playwright install chromium`. API and CLI targets do not need Playwright.
