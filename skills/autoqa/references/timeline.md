# Run timeline

`autoqa timeline` merges one run into `<runDir>/timeline.jsonl`. Each line is a
JSON object with `ts`, `slot` (null for a shared server line), `source`, and
`kind`.

| kind | source | Where it is read from |
|---|---|---|
| `action` | `driver` | `<runDir>/slots/<slot>/trace.jsonl` |
| `request` | `netlog` | the same trace (one line per response, with the netlog id) |
| `console` | `console` | the same trace (console errors and page errors) |
| `server` | `server` | `<runDir>/server.log`, or the config's backend `logFile` |
| `fault` | `fault` | `<runDir>/faults.jsonl` |
| `finding` | `finding` | the trace, or `findings.jsonl` when the trace has no line for that id |

The driver writes the trace when it is started with `--run-dir`. An action's
`ts` is when the command started, so the requests it caused sort after it.
`seq` breaks ties inside one slot.

```bash
npx autoqa timeline --run-dir <runDir> --slot user-primary --json
```

`--slot` prints that slot. Server lines that name no slot stay in the printed
stream, because the backend is shared. `timeline.jsonl` is always the full
stream. `--json` prints a JSON array.

## Candidate pass

```bash
npx autoqa timeline analyze --run-dir <runDir>
```

`analyze` appends candidates to `findings.jsonl`. It does not verdict them.
`status` stays `candidate`. `decision_ref` and `advocate` stay null. Nothing
is written to `.autoqa/decisions.jsonl`. Merge-filter, ledger match, the
solution advocate, and orchestrator adjudication still run. Running analyze
again does not duplicate a candidate with the same slot and fingerprint.

The pass looks for five things.

### Slow actions (more than 1s with no feedback)

A user action (`open`, `click`, `double-click`, `click-then`, `fill`, `press`,
`scroll`, `back`, `reload`) took more than 1000ms, completed successfully, and
a request it triggered also took more than 1000ms. No console error was
recorded during the action. Category `ux`, severity `P2`, direction
`show-pending-state`. An injected delay is still recorded: the user still
waited with no feedback. The observed text says when the delay was injected.

A wait of 1000ms is not slow. The driver's own short settles are not slow
unless a request they caused also took more than 1s.

### Silent failures

A request returned status 0 or 400+ during a successful user action, and no
console error was recorded. Aborted navigations (`ERR_ABORTED`) are not silent
failures. Category `ux`, severity `P1`, direction `surface-error`. Injected
failures are included, and the observed text names the fault. A later filter
can drop one that the app handled on purpose.

### Retry storms

The same slot sent the same method and path 3 or more times, with request
starts inside a 5s window. Static assets are ignored. Category `ux`, severity
`P2`, direction `stop-retry-loop`.

### Errors from the real backend (not injected)

A netlog line with status 500+ and `injected: false`, or a server-log error
that is not an injected fault. A server line is treated as injected when it
names a `faults.jsonl` path or reason within 5s of that fault. Category
`network`, severity `P1`, direction `fix-server-error`.

### Surprising redirects

`open <path>` ended on a different path (trailing slashes match), or a
successful user action changed origin away from `about:blank`. Category `ux`,
severity `P2`, direction `stay-on-target`.
