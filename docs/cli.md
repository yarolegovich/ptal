# PTAL CLI

Reference for the `ptal` binary (Node.js ≥ 22). Run `npx ptal ui` directly in your project directory to browse reports, the Product Book, mind map, and `.ptal/` files; the remaining commands are utilities invoked by PTAL skills.

## Commands

| Command | Purpose |
| :--- | :--- |
| `ptal ui [--dir <path>] [--port <n>] [--open] [--stop]` | Start the local project hub (default port `4820`) for reports, Product Book, mind map, `.ptal/` knowledge base, and live `/api/reject`. |
| `ptal init [--kind web\|api\|cli] [--dir <path>] [--force]` | Scaffold `ptal.config.mjs` and `.ptal/` baseline files (`by-design.md`, `journeys.md`, `rejections.md`, `rounds.md`, `brand-rubric.md`). |
| `ptal skills install [--target .claude/skills\|.agents/skills] [--dir <path>]` | Install or refresh all 5 self-contained workflow skills into `.claude/skills` and `.agents/skills`. |
| `ptal report [--design] [--input <file>] [--run-dir <dir>] [--title <text>] [--out <file>] [--rejections <path>] [--no-serve\|--stop]` | Render a unique offline HTML report under `<tmpdir>/ptal-reports/` and serve it locally. Pass `--design` for compare-slider / mockup previews. |
| `ptal mind-map [build\|summary] [--dir <path>] [--run-dir <dir>]` | On-demand compiler from `.ptal/product-book.json` + `.ptal/decisions.jsonl` into `.ptal/product-map.{json,md,html}` and `product-summary.md`. |
| `ptal start [--config <path>] [--url <url>] [--kind web\|api\|cli] [--fault-preset <p>] [--fault-seed <n>]` | Boot configured servers and multi-origin fault proxy slots (`:8101`, `:8102`, `:8199`). **Do not run writes against production.** |
| `ptal stop [--config <path>] [--url <url>]` | Stop managed chaos, proxy, frontend, and backend processes while keeping artifacts. |
| `ptal status [--config <path>] [--url <url>]` | Check health of managed backend, frontend, and proxy slots. |
| `ptal logs [--config <path>] [--url <url>] [--tail 80] [--errors]` | Tail backend logs, `faults.jsonl`, and `chaos.jsonl`. |
| `ptal faults [status\|<preset>\|fail-next\|clear-rules\|seed <n>] [--seed <n>] [--verbose\|--json]` | Live-switch HTTP fault presets (`off`, `flaky`, `transient-503`, `write-500`, `rate-limit-429`, `offline`, `slow`, `hang`, `html-502`, `auth-401`, `custom`) or queue `fail-next` rules. |
| `ptal chaos <start\|once\|status\|stop> [--seed <n>] [--interval 60:180] [--hold 5:30] [--minutes 25]` | Seeded process faults (`server-freeze`, `server-kill`, `server-restart`) strictly scoped to PTAL-managed PIDs. |
| `ptal help`, `ptal --version` | Print usage or package version. |

## Ledger & rejections

- `.ptal/decisions.jsonl` — canonical append-only decision ledger (`human:*` lines are final unless reopened).
- `.ptal/rejections.md` — synced human-readable baseline; rejecting in a served report or `ptal ui` updates both files.

## Multi-slot sync API

When `ptal start` is active, parallel sessions coordinate through the control server (`:8100`) and log to `<runDir>/scenario.log`:

```bash
curl -sS -X POST http://127.0.0.1:8100/_ptal/sync/signal -H 'Content-Type: application/json' -d '{"slot":"user-a","name":"invited"}'
curl -sS -X POST http://127.0.0.1:8100/_ptal/sync/wait   -H 'Content-Type: application/json' -d '{"slot":"user-b","name":"invited","timeoutMs":30000}'
```
