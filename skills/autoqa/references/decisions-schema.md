# Decision ledger schema

`.autoqa/decisions.jsonl` is one JSON object per line, committed in the target
repo. Run directories are temporary. This file is not. `autoqa decisions` and
the ledger writer reject an invalid line with an error that names the bad
field. The file is left unchanged.

Lines are append-only. Do not edit, delete, or reorder earlier lines. The same
`id` may appear again. The last line for an id is current. `autoqa decisions show <id>`
prints the full history. A product map should link the id (`D-0042`), not a
line number. `autoqa product-map` writes that link into `.autoqa/product-map.json`.
See [product-map.md](./product-map.md).

`computeFingerprint` in `src/decisions.mjs` is the deterministic fingerprint.
Pass a finding, a review item, or a fingerprint object. The same `kind`,
`screen`, `component`, `lens`, `claim`, and `direction` produce the same
fingerprint on a later run. Key order, run ids, and evidence paths do not
change it. Screen text is trimmed and otherwise kept, so `/` and
`/?fix=lift-cta` stay different. A different `direction` is a different
fingerprint. Later rounds use that to see an opposite proposal.

## Fields

| Field | Required | Notes |
|---|---|---|
| `id` | yes | `D-0001`. Stable for one fingerprint. Four to eight digits. |
| `fingerprint` | yes | Same object as a finding fingerprint, including `direction`. |
| `verdict` | yes | `accept`, `accept-modified`, `reject`, `defer-human`, or `needs-evidence`. |
| `reason` | yes | Reason code or a short human reason. One line. |
| `rationale` | yes | Why this line was written. One line. |
| `evidence` | yes | Checkable refs. At least one. |
| `advocate_position` | yes | One advocate position, a filter reason, or null when nobody advocated. |
| `decided_by` | yes | `judge`, `filter`, or `human:<name>` for a person. |
| `run_id` | yes | Run id, or `cli` for a decisions command. |
| `commit` | yes | Hex sha, or empty when the tree is not a git commit. |
| `code_refs` | yes | `path` or `path:line`. May be empty. |
| `reopen_if` | yes | When a later round may look again. May be empty. |
| `date` | yes | `YYYY-MM-DD`. |
| `finding_id` | no | Finding id such as `F-0001`. Omitted when unset. |
| `action` | no | `override` or `reopen`. Omitted means `decide`. |

`advocate_position` is one of `intentional`, `fix-regresses`,
`not-reproducible`, `artifact`, `inconsistent`, `severity-overstated`,
`cheaper-alternative`, `concede`, or null.

`decided_by` `judge` is the judge subagent. `filter` is a lightweight reject
from `autoqa findings merge`. Those lines use a filter `reason` (`by-design`,
`graceful-fault`, `nitpick`, `edge-case`, `no-evidence`) and store that same
code in `advocate_position`. The decisions CLI writes `human:<name>`. An agent
write cannot set `human:` and cannot supersede a settled line. A current human line is final unless its `action` is `reopen`.
`autoqa decisions override` appends an `override` line and is shown as final.
`autoqa decisions reopen` appends a `reopen` line, which is not final, so the
next verdict can continue the same id.

`reopen_if` entries are `code_refs_changed`, `new_evidence_kind:<kind>`
(`user_report`, `screenshot`), or `severity>=P0`, `severity>=P1`, or
`severity>=P2`. P0 is the most severe, so `severity>=P1` means P0 or P1.
An empty list means no automatic reopen.

Common `reason` codes include `reproduced`, `intentional`, `fix-regresses`,
`inconsistent`, `not-reproducible`, `artifact`, `severity-overstated`,
`cheaper-alternative`, and `reopened`. A human override may use a short
phrase instead of a code. Unknown codes are allowed. The field is still
required.

## Writes

`autoqa init` and `autoqa decisions init` create an empty ledger. They do not
overwrite a ledger that is already there.

`autoqa decisions list` prints the current line for each id. `show` prints
history. `export` writes Markdown. When the same `reason` is the current
verdict on 3 or more `reject` lines, list and export suggest one
`by-design.md` bullet. Reopened ids do not count. The suggestion is not
written into `by-design.md`.

## Judge line

```json
{
  "id": "D-0042",
  "fingerprint": {
    "kind": "design",
    "screen": "/settings",
    "component": "button.delete-account",
    "lens": "ergonomics",
    "claim": "destructive CTA too close to primary",
    "direction": "increase-separation"
  },
  "verdict": "reject",
  "reason": "fix-regresses",
  "rationale": "The cited counter-case shows the proposed move hides the primary action on a narrow viewport.",
  "evidence": ["shots/user-primary/01-settings.png"],
  "advocate_position": "fix-regresses",
  "decided_by": "judge",
  "run_id": "run-2026-12-17T00-00-00-000Z",
  "commit": "abc123",
  "code_refs": ["app/settings.tsx:88"],
  "reopen_if": ["code_refs_changed", "new_evidence_kind:user_report", "severity>=P1"],
  "date": "2026-12-17"
}
```

## Human override

A later line. The fingerprint and the id stay. `list` and `show` mark the
current human line final.

```json
{
  "id": "D-0042",
  "fingerprint": {
    "kind": "design",
    "screen": "/settings",
    "component": "button.delete-account",
    "lens": "ergonomics",
    "claim": "destructive CTA too close to primary",
    "direction": "increase-separation"
  },
  "verdict": "reject",
  "reason": "product-call",
  "rationale": "Human override to reject: product-call",
  "evidence": ["shots/user-primary/01-settings.png"],
  "advocate_position": "fix-regresses",
  "decided_by": "human:yarolegovich",
  "run_id": "cli",
  "commit": "abc123",
  "code_refs": ["app/settings.tsx:88"],
  "reopen_if": ["code_refs_changed", "new_evidence_kind:user_report", "severity>=P1"],
  "date": "2026-12-17",
  "action": "override"
}
```

## Filter reject

`autoqa findings merge` appends this shape. `advocate_position` repeats `reason`.
The line is settled, and it is not a human final line.

```json
{
  "id": "D-0008",
  "fingerprint": {
    "kind": "clarity",
    "screen": "/",
    "component": "text.price",
    "lens": "copy",
    "claim": "guest currency switcher is hidden",
    "direction": "keep-usd"
  },
  "verdict": "reject",
  "reason": "by-design",
  "rationale": "Listed in by-design.md.",
  "evidence": ["shots/user-primary/01-price.png"],
  "advocate_position": "by-design",
  "decided_by": "filter",
  "run_id": "run-fixture",
  "commit": "abc123",
  "code_refs": [],
  "reopen_if": [],
  "date": "2026-12-17"
}
```

## Reopen

The previous verdict stays on the line so history still shows it. `action`
`reopen` means the id is open again.

```json
{
  "id": "D-0042",
  "fingerprint": {
    "kind": "design",
    "screen": "/settings",
    "component": "button.delete-account",
    "lens": "ergonomics",
    "claim": "destructive CTA too close to primary",
    "direction": "increase-separation"
  },
  "verdict": "reject",
  "reason": "reopened",
  "rationale": "Reopened by human:yarolegovich.",
  "evidence": ["shots/user-primary/01-settings.png"],
  "advocate_position": "fix-regresses",
  "decided_by": "human:yarolegovich",
  "run_id": "cli",
  "commit": "abc123",
  "code_refs": ["app/settings.tsx:88"],
  "reopen_if": ["code_refs_changed", "new_evidence_kind:user_report", "severity>=P1"],
  "date": "2026-12-17",
  "action": "reopen"
}
```
