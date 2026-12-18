# Findings schema

`findings.jsonl` in the run directory is one JSON object per line. Testers append
a candidate with `drive note --json` (or when writing `findings.jsonl` for `ptal report`). The screenshot
verifier appends candidates for screenshot mismatches the same way. Free prose is
rejected and is not written. An invalid object is rejected with an error that
names the bad field, and the file is left unchanged.

Merge, ledger match, the advocate, and adjudication update these records later.
They do not invent a second shape. The orchestrator may add the optional
fields below. Candidates from `drive note` cannot set
them.

## Fields

| Field | Required | Notes |
|---|---|---|
| `id` | yes | `F-0001` style. Unique in the file. |
| `slot` | yes | Slot id such as `user-primary`. `drive note` fills the slot it is driving. |
| `scenario` | yes | Journey or screen scenario. |
| `step` | yes | Step where it was observed. |
| `category` | yes | `correctness`, `network`, `ux`, `clarity`, or `design`. |
| `severity` | yes | `P0`, `P1`, or `P2`. |
| `observed` | yes | What happened. |
| `expected` | yes | What should have happened. |
| `why_it_matters` | yes | Impact on the user. |
| `suggested_fix` | yes | Proposed change. |
| `risk` | yes | How that change could go wrong. |
| `evidence` | yes | Object with `screenshots`, `netlog_ids`, and `log_refs`. At least one entry across the three. |
| `fingerprint` | yes | Stable identity, including `direction`. |
| `status` | yes | `candidate`, `suppressed`, `contested`, `accepted`, `rejected`, or `deferred`. |
| `decision_ref` | no | Ledger id such as `D-0042`, or null before a verdict. |
| `advocate` | no | Object with `position`, `argument`, and `evidence`, or null before the advocate runs. |

`evidence.screenshots` are screenshot paths. `evidence.netlog_ids` are ids from
`drive netlog` (`12` or `"#12"` are stored as `"#12"`). `evidence.log_refs` are
log lines such as `server.log:40` or `faults.jsonl:3`.

`advocate.evidence` is a list of checkable refs. An advocate case without
evidence is invalid. The advocate writes one position from
[ptal-advocate](../../ptal-advocate/SKILL.md): `intentional`, `fix-regresses`,
`not-reproducible`, `artifact`, `inconsistent`, `severity-overstated`,
`cheaper-alternative`, or `concede`. A candidate becomes `contested` once that
case is recorded. The judge has not verdicted it yet.

## Fingerprint

| Field | Notes |
|---|---|
| `kind` | Same values as `category`. |
| `screen` | Path starting with `/`, such as `/settings`. |
| `component` | Stable component name, such as `button.delete-account`. |
| `lens` | Short lens label, such as `ergonomics`. |
| `claim` | The claim in one line. |
| `direction` | Slug for which way the change would move the product, such as `increase-separation`. |

The same fingerprint fields produce the same identity. A later round uses
`direction` to see an opposite proposal.

## Status

- `candidate` — recorded, not yet decided. `decision_ref` and `advocate` are null.
- `suppressed` — held back by merge/filter or by a ledger match.
- `contested` — the advocate has written a case and the judge has not verdicted.
- `accepted`, `rejected`, `deferred` — adjudicated. `decision_ref` points at the ledger line.

`drive note` records candidates only. It rejects any
other status, a `decision_ref`, an `advocate` case, `slots`, or `merged_from`.

## After merge

The orchestrator rewrites candidates in this file during triage/adjudication.

| Field | Notes |
|---|---|
| `slots` | Every slot the collapsed finding was seen on, including `slot`. Sorted. |
| `merged_from` | Other candidate ids absorbed into this finding. Omitted when nothing was absorbed. |

A filtered cluster stays in this file with `status` `suppressed` and
`decision_ref` pointing at the filter's ledger line. The reason code is not a
column on the finding. It is recorded in `filtered.jsonl` and on the ledger
(`by-design`, `graceful-fault`, `nitpick`, `edge-case`, or `no-evidence`).

## After ledger-match

The orchestrator matches open candidates against `.ptal/decisions.jsonl`.

| Outcome | Finding update |
|---|---|
| Previously decided | `status` `suppressed`, `decision_ref` set to the prior id |
| Flip-flop (opposite direction, no new evidence) | `status` `rejected`, new ledger reject with reason `flip-flop` |
| Reopen (`reopen_if` fired) | Stays open; prior decision is attached for the advocate |
| Regression (accepted item reappears) | Stays open; audit trail records `regression_of` the prior id |

Human final lines are never reopened. Details are in `<runDir>/ledger-match.jsonl`.

## Candidate

```json
{
  "id": "F-0001",
  "slot": "user-primary",
  "scenario": "delete-account",
  "step": "confirm-dialog",
  "category": "ux",
  "severity": "P1",
  "observed": "Delete sits 8px from Save on /settings.",
  "expected": "The destructive action is separated from the primary action.",
  "why_it_matters": "A mis-tap can delete the account.",
  "suggested_fix": "Move delete into a secondary menu.",
  "risk": "The only delete path can become hard to reach on a narrow viewport.",
  "evidence": {
    "screenshots": ["shots/user-primary/01-settings.png"],
    "netlog_ids": [],
    "log_refs": []
  },
  "fingerprint": {
    "kind": "ux",
    "screen": "/settings",
    "component": "button.delete-account",
    "lens": "ergonomics",
    "claim": "destructive CTA too close to primary",
    "direction": "increase-separation"
  },
  "status": "candidate",
  "decision_ref": null,
  "advocate": null
}
```

## After adjudication

```json
{
  "id": "F-0002",
  "slot": "user-primary",
  "scenario": "delete-account",
  "step": "confirm-dialog",
  "category": "ux",
  "severity": "P1",
  "observed": "Delete sits 8px from Save on /settings.",
  "expected": "The destructive action is separated from the primary action.",
  "why_it_matters": "A mis-tap can delete the account.",
  "suggested_fix": "Move delete into a secondary menu.",
  "risk": "The only delete path can become hard to reach on a narrow viewport.",
  "evidence": {
    "screenshots": ["shots/user-primary/01-settings.png"],
    "netlog_ids": ["#12"],
    "log_refs": ["server.log:40"]
  },
  "fingerprint": {
    "kind": "ux",
    "screen": "/settings",
    "component": "button.delete-account",
    "lens": "ergonomics",
    "claim": "destructive CTA too close to primary",
    "direction": "increase-separation"
  },
  "status": "accepted",
  "decision_ref": "D-0042",
  "advocate": {
    "position": "concede",
    "argument": "The screenshot shows the 8px gap.",
    "evidence": ["shots/user-primary/01-settings.png"]
  }
}
```
