# PTAL CLI

Reference for the `ptal` binary. Run **`npx ptal ui`** directly in your project
directory to browse saved reports, the Product Book, the mind map, and `.ptal/`
knowledge files. The remaining commands are reusable utilities (HTML templates
and optional fault/chaos proxy) invoked by `/ptal`, `/ptal-e2e`, `/ptal-design`,
`/ptal-redesign`, and `/ptal-mind-map` skills.

Requires **Node.js >= 22**.

## Commands

| Command | Description |
| :--- | :--- |
| `ptal ui [--dir <path>] [--port <n>] [--open] [--stop]` | Start the single local project hub (default port `4820`, falling back to any free port) with the **Reports browser**, **Product Book**, interactive **Mind Map**, and **Knowledge Base** (`.ptal/decisions.jsonl`, `rejections.md`, `rounds.md`, `by-design.md`, `journeys.md`), plus live `/api/reject`. |
| `ptal init [--kind web\|api\|cli] [--dir <path>] [--force]` | Scaffold minimal `ptal.config.mjs` and `.ptal/` baseline files (`by-design.md`, `journeys.md`, `rejections.md`, `rounds.md`, `brand-rubric.md`). |
| `ptal skills install [--target .claude/skills\|.agents/skills] [--dir <path>]` | Copy the bundled skills (`ptal`, `ptal-e2e`, `ptal-design`, `ptal-redesign`, `ptal-mind-map`, `ptal-cuj`, `ptal-verify`, `ptal-advocate`, `ptal-adjudicate`) into `.claude/skills` and `.agents/skills`. |
| `ptal report [--design] [--input <file>] [--run-dir <dir>] [--title <text>] [--out <file>] [--rejections <path>] [--no-serve\|--stop]` | Render a self-contained interactive HTML report to a unique file under `<tmpdir>/ptal-reports/` and serve it locally. Pass `--design` for the side-by-side before/after & mockup preview (draggable compare slider + comments + Copy feedback). Selecting **Reject** appends to both `.ptal/decisions.jsonl` (`decided_by: "human:ui"`) and `.ptal/rejections.md`. |
| `ptal mind-map [build\|summary] [--dir <path>] [--run-dir <dir>]` | On-demand compiler turning `.ptal/product-book.json` + `.ptal/decisions.jsonl` into `.ptal/product-map.{json,md,html}` and `.ptal/product-summary.md`. Never runs automatically. |
| `ptal start [--config <path>] [--url <url>] [--kind web\|api\|cli] [--fault-preset <p>] [--fault-seed <n>]` | Optional local harness: boots configured backend/frontend commands, starts isolated multi-origin fault-injection proxy slots (`http://127.0.0.1:8101`, `:8102`, `:8199`), and prints the slot URLs so your agent drives them directly with Playwright or `curl`/`fetch`. **Do not run writes against production.** |
| `ptal stop [--config <path>] [--url <url>]` | Stop managed chaos, proxy, frontend, and backend process groups while preserving run artifacts. |
| `ptal status [--config <path>] [--url <url>]` | Inspect health of managed backend, frontend, and proxy cluster. |
| `ptal logs [--config <path>] [--url <url>] [--tail 80] [--errors]` | Tail backend logs, `faults.jsonl`, and `chaos.jsonl`. |
| `ptal faults [status\|<preset>\|fail-next\|clear-rules\|seed <n>] [--seed <n>] [--verbose\|--json]` | Live-switch HTTP fault presets (`off`, `flaky`, `transient-503`, `write-500`, `rate-limit-429`, `offline`, `slow`, `hang`, `html-502`, `auth-401`, `custom`) or queue one-shot `fail-next` rules on fault-injected proxy slots. |
| `ptal chaos <start\|once\|status\|stop> [--seed <n>] [--interval 60:180] [--hold 5:30] [--minutes 25]` | Seeded process-level chaos (`server-freeze`, `server-kill`, `server-restart`) strictly scoped to PTAL-managed PIDs and logged to `chaos.jsonl`. |
| `ptal help`, `ptal --version` | Print help or package version. |

## Decisions ledger & rejections baseline

- `.ptal/decisions.jsonl` is the **canonical append-only decision ledger** (`D-0001`, verdict, rationale, `decided_by`, fingerprints). Lines with `decided_by: "human:*"` are final unless reopened.
- `.ptal/rejections.md` is the **synced human-readable rejections baseline**. Selecting `reject` in a served HTML report or in `ptal ui` writes to both `.ptal/decisions.jsonl` and `.ptal/rejections.md`.

## Multi-slot sync API (Control Server)

When `ptal start` is running, parallel subagents or Playwright scripts can synchronize directly via the control server (`/_ptal/sync/signal` and `/_ptal/sync/wait`), appending every event to `<runDir>/scenario.log`:

```bash
curl -sS -X POST http://127.0.0.1:8100/_ptal/sync/signal -H 'Content-Type: application/json' -d '{"slot":"user-a","name":"invited"}'
curl -sS -X POST http://127.0.0.1:8100/_ptal/sync/wait   -H 'Content-Type: application/json' -d '{"slot":"user-b","name":"invited","timeoutMs":30000}'
```
