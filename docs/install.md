# Install

Requires **Node.js >= 22**. Paste `github:yarolegovich/ptal` to your coding agent and ask it to install PTAL, then restart your agent session and run `/ptal` (multi-angle review), `/ptal-e2e` (runtime QA), `/ptal-design`, `/ptal-redesign`, or `/ptal-mind-map`. Under the hood, the agent runs:

```bash
npm i -D github:yarolegovich/ptal
npx ptal skills install
npx ptal init
```

`npm i -D github:yarolegovich/ptal` installs the package directly from GitHub (or use `npm i -D git+ssh://git@github.com/yarolegovich/ptal.git`). To consume a build published to a private registry instead:

```bash
npm i -D ptal --registry https://your-private-registry.example
```

`npx ptal skills install` copies the `ptal`, `ptal-e2e`, `ptal-design`, `ptal-redesign`, `ptal-mind-map`, `ptal-cuj`, `ptal-verify`, `ptal-advocate`, and `ptal-adjudicate` skills into `.claude/skills` and `.agents/skills` of the current project (pass `--dir` for another root or `--target` to pick one). Re-running it refreshes those skills and leaves any other skills in place. The package root is also a Claude Code plugin (`.claude-plugin/plugin.json`).

For web apps, your agent drives Playwright directly (run `npx playwright install chromium` if Chromium is not installed yet). For APIs and CLIs, Playwright is not needed.
