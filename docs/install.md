# Install

Requires **Node.js >= 22**. Paste `github:yarolegovich/ptal` to your coding agent and ask it to install PTAL, then restart your harness and run `/ptal qa`, `/ptal design`, `/ptal redesign`, or `/ptal mind-map`. Under the hood, the agent runs:

```bash
npm i -D github:yarolegovich/ptal
npx ptal skills install
npx ptal init
npx ptal doctor
```

`npm i -D github:yarolegovich/ptal` installs this private git repository (the machine needs read access, via SSH or a GitHub credential helper). If that shorthand cannot authenticate, use `npm i -D git+ssh://git@github.com/yarolegovich/ptal.git`. To consume a build published to a private registry instead:

```bash
npm i -D ptal --registry https://your-private-registry.example
```

`npx ptal skills install` copies the `ptal` router and the `ptal-cuj`, `ptal-verify`, `ptal-design-review`, `ptal-advocate`, `ptal-adjudicate`, and `ptal-mind-map` role skills into `.claude/skills` and `.agents/skills` of the current project (pass `--dir` for another root). Limit the copy with `--target .claude/skills` or `--target .agents/skills`. Re-running it refreshes those skills and leaves any other skills in place. The package root is also a Claude Code plugin (`.claude-plugin/plugin.json`). Claude Code loads skills from the default `skills/` directory, including from a checkout or from `node_modules/ptal` via `--plugin-dir`.

`npx ptal doctor` runs the preflight check before `ptal start`. When the playwright check fails, its output names `npx playwright install --with-deps chromium`. Run that, then run doctor again.
