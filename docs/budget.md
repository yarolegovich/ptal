# Budget and run controls

`ptal.config.mjs` may set `budget.preset` to `quick` or `deep` (the default is deep). CLI flags win: `--quick`, `--deep`, `--max-subagents`, `--screenshots-per-slot`, `--wall-clock-ms`, `--advocate-severity`, and `--max-advocate-calls`.

| Preset | Subagents | Screenshots / slot | Wall clock | Advocate |
|---|---:|---:|---:|---|
| `quick` | 2 | 4 | 180000 ms (3 minutes) | severity at least P1, 2 advocate calls |
| `deep` | 8 | 40 | 1800000 ms (30 minutes) | severity at least P2, 24 advocate calls |

P0 is the most severe. The default threshold P2 means the advocate runs for P0, P1, and P2. A radical finding qualifies at any severity and still counts as one advocate call. `shot` refuses another PNG after the slot cap, and refuses after `deadlineAt`. `npx ptal budget summary` writes `durationMs`, `screenshotCount`, and `findingCount`.

```bash
npx ptal budget plan --quick --dir examples/basic-web --run-dir /tmp/ptal-quick
npx ptal start --quick
```

The stated limit for `--quick` is 180000 ms. A quick pass of the example finishes inside that limit. Command details are in [docs/cli.md](docs/cli.md).
