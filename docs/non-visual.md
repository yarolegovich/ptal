# Non-visual targets (`api` & `cli`) and continuous rounds

PTAL supports three target kinds via `target.kind` in `ptal.config.mjs`: `web` (default), `api`, and `cli`. Non-visual targets do not require Playwright Chromium, while reusing the same isolated slots, `/_ptal/sync`, HTTP fault/process chaos injection, Advocate + Judge debate, and interactive HTML report.

## Target kinds

| Kind | Isolation | Direct driving tools | Evidence artifacts |
| :--- | :--- | :--- | :--- |
| `web` | Per-slot localhost proxy origin or Playwright `BrowserContext` | Playwright scripts / browser tools | `shots/<slot>/*.png`, `faults.jsonl`, `server.log` |
| `api` | Per-slot localhost proxy origin + separate auth headers/cookies | `curl`, Node `fetch`, `Promise.all` concurrency scripts | `traces/<slot>/*.trace.json`, `server.log`, `faults.jsonl` |
| `cli` | Per-slot `mktemp -d` (`HOME`, `XDG_*`, `TMPDIR`) sandbox | Isolated shell commands, background jobs, `SIGINT` tests | `transcripts/<slot>/*.transcript.json`, `chaos.jsonl` |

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
  proxy: {
    controlPort: 8100,
    apiPrefixes: ['/'],
    healthPaths: ['/healthz'],
  },
  slots: [
    { id: 'client-primary', port: 8101, role: 'user', faultInjected: false },
    { id: 'chaos-api', port: 8199, role: 'user', faultInjected: true },
  ],
};
```

Scaffold with `npx ptal init --kind api` (or attach directly with `npx ptal start --url http://127.0.0.1:8080 --kind api`).

## CLI config example

```js
export default {
  name: 'my-cli',
  target: {
    kind: 'cli',
  },
  proxy: {
    controlPort: 8100,
  },
};
```

Scaffold with `npx ptal init --kind cli`. For CLI runs, tester subagents create a fresh `mktemp -d` directory per slot (`HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `TMPDIR`) so tests never touch the user's real `$HOME`, scrub secrets before writing `.transcript.json`, and clean up temp dirs after the run.

## Seeded HTTP & process chaos

| Layer | Command | Faults & replay |
| :--- | :--- | :--- |
| HTTP proxy | `npx ptal start --fault-seed 4242` / `npx ptal faults seed 4242` | Deterministic PRNG for probabilistic `custom` rates; seed logged in `faults.jsonl` and `manifest.json`. |
| Process chaos | `npx ptal chaos start --seed 4242 --interval 60:180 --hold 5:30` | `server-freeze` (`SIGSTOP`/`SIGCONT`), `server-kill` (`SIGKILL` + respawn), `server-restart`, and `config.chaos.custom`. Logged to `chaos.jsonl`; scoped strictly to PIDs in `state.json`. |

Use `npx ptal chaos once <fault> --hold 2` to inject a single deterministic fault.

## Cross-round memory, wildcard pass, and behavioral personas

| Feature | Files / Mechanism | Purpose |
| :--- | :--- | :--- |
| Rounds log | `.ptal/rounds.md` | Append-only table of date, commit, kind, slots/scope, personas/lenses, seeds, findings, and rechecks updated at the end of `/ptal` and `/ptal-e2e`, and displayed in `ptal ui`. |
| Wildcard pass | `git log -n 15 --oneline` + `git status --short` | Dedicated tester pass targeting recently changed files/commits and under-covered areas. |
| Behavioral personas | Rotated by `/ptal-e2e` from `.ptal/rounds.md` | Assigns orthogonal personas (`newcomer`, `impatient`, `careless`, `scripter`, `adversary`, `long-session`, `keyboard-a11y`) across slots without repeating the previous round. |

## Optional open-issue rechecks

During `/ptal-e2e`, the agent can optionally run `gh issue list --state open --search '"Found by PTAL" in:body'` and assign matching issues as "recheck first" on clean sessions before chaos begins. Results included in `report-input.json` under `rechecks` render in the HTML report's **Open-issue rechecks** panel. If `gh` is unavailable or unauthenticated, rechecks skip cleanly.
