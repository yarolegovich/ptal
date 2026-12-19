# Non-visual targets (`api` & `cli`) and continuous rounds

PTAL supports three target kinds via `target.kind` in `ptal.config.mjs`: `web` (default), `api`, and `cli`. Non-visual targets skip Playwright Chromium in `ptal doctor` and `ptal start`, while reusing the same isolated slots, `sync`, fault/chaos injection, Advocate + Judge debate, and interactive HTML report.

## Target kinds

| Kind | Isolation | Slot `drive` commands | Evidence artifacts |
| :--- | :--- | :--- | :--- |
| `web` | Per-slot localhost origin or Playwright context | `open`, `inspect`, `click`, `fill`, `shot`, `patch`, `netlog`, `sync`, `note` | `shots/<slot>/*.png` + `.meta.json`, `nav-graph.json` |
| `api` | Per-slot localhost proxy origin + `session.json` | `req`, `auth`, `race`, `stream`, `batch`, `netlog`, `errors`, `sync`, `note` | `traces/<slot>/*.trace.json`, `server.log`, `faults.jsonl` |
| `cli` | Per-slot `HOME`, `XDG_*`, `TMPDIR`, `work/`, `bin/`, `env.sh` | `run`, `pty`, `bg`, `fs-snapshot`, `fs-diff`, `race`, `env`, `sync`, `note` | `transcripts/<slot>/*.transcript.json`, `bg-*.log`, `chaos.jsonl` |

## API config example

```js
export default {
  name: 'orders-api',
  target: {
    kind: 'api',
    backend: {
      url: 'http://127.0.0.1:8080',
      health: '/healthz',
      cmd: 'node server.mjs',
      logFile: 'server.log',
    },
  },
  smoke: { cmd: 'curl -sf http://127.0.0.1:8080/healthz' },
  slots: './.ptal/personas.mjs',
};
```

Scaffold with `npx ptal init --kind api` (or attach directly with `npx ptal start --url http://127.0.0.1:8080 --kind api`).

## CLI config example

```js
export default {
  name: 'my-cli',
  target: {
    kind: 'cli',
    buildCmd: 'npm run build',
    binDir: './bin',
    stubBrowser: true,
  },
  smoke: { cmd: 'my-cli --version' },
  teardown: { cmd: '' },
  secrets: ['MY_API_KEY'],
  slots: './.ptal/personas.mjs',
};
```

Scaffold with `npx ptal init --kind cli`. Every slot gets its own `HOME`, `XDG_*`, `TMPDIR`, `work/`, stubbed `xdg-open`/`open`, and sourceable `env.sh`. Secrets matching `config.secrets` or `*_API_KEY` / `*_TOKEN` / `*_SECRET` are scrubbed before writing `.transcript.json` or `.trace.json`. Run `npx ptal stop --clean` to wipe temp directories and session files while keeping transcripts and findings.

## Seeded HTTP & process chaos

| Layer | Command | Faults & replay |
| :--- | :--- | :--- |
| HTTP proxy | `npx ptal start --fault-seed 4242` / `npx ptal faults seed 4242` | Deterministic PRNG for probabilistic `custom` rates; seed logged in `faults.jsonl` and `manifest.json`. |
| Process chaos | `npx ptal chaos start --seed 4242 --interval 60:180 --hold 5:30` | `server-freeze` (`SIGSTOP`/`SIGCONT`), `server-kill` (`SIGKILL` + respawn), `server-restart`, `slot-bg-freeze`, `slot-bg-kill`, and `config.chaos.custom`. Logged to `chaos.jsonl`; scoped strictly to PIDs in `state.json` and slot `bg.json`. |

Use `npx ptal chaos once <fault> --hold 2` to inject a single deterministic fault.

## Cross-round memory, wildcard slot, and behavioral personas

| Feature | Files / Command | Purpose |
| :--- | :--- | :--- |
| Rounds log | `.ptal/rounds.md`, `npx ptal rounds record --run-dir <dir>` | Append-only table of date, commit, kind, slots, personas, seeds, findings, and rechecks. |
| Wildcard slot | `<runDir>/wildcard-context.md`, `npx ptal rounds plan` | Generates `git log <last-commit>..HEAD` and touched files so a wildcard slot explores recent changes and under-covered areas. |
| Behavioral personas | `<runDir>/round-plan.json` | Rotates orthogonal personas (`newcomer`, `impatient`, `careless`, `scripter`, `adversary`, `long-session`, `keyboard-a11y`) across slots without repeating the previous round. |

## Optional open-issue rechecks

Enable with `--recheck` on `ptal start` or `recheck: { enabled: true }` in `ptal.config.mjs` (or run `npx ptal recheck list --run-dir <dir>`). PTAL queries open issues containing `"Found by PTAL"` via `gh`, maps them to non-chaos slots in `<runDir>/rechecks.md`, and renders verified results in the HTML report. If `gh` is unavailable or unauthenticated, recheck skips cleanly without failing the run.
