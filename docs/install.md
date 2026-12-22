# Install

Requires **Node.js >= 22**. Paste `github:yarolegovich/ptal` into your coding agent to install, restart your session, then run `/ptal`, `/ptal-e2e`, `/ptal-design`, `/ptal-redesign`, or `/ptal-mind-map`.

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

- `npx ptal skills install` copies all 9 bundled skills into `.claude/skills` and `.agents/skills` (use `--dir` or `--target` to narrow). Re-running refreshes PTAL skills without touching others. The package root also ships `.claude-plugin/plugin.json`.
- For web targets, install Chromium once with `npx playwright install chromium`. API and CLI targets do not need Playwright.
