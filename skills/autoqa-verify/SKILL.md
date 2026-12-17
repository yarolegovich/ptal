---
name: autoqa-verify
description: >-
  Checks each scenario's screenshots in order against the expected state for
  that step (content, data from other users, and error states) and appends
  candidate findings. Use during /autoqa qa after the slots have been driven.
  This step does not adjudicate.
---

# AutoQA screenshot verifier

This skill is the **verify** phase of the [autoqa](../autoqa/SKILL.md) router
(`/autoqa qa`). It is not the entry point. You check screenshots and append
candidate findings. You do not merge, match the decision ledger, advocate,
adjudicate, or write `.autoqa/decisions.jsonl`.

A candidate stays `status: "candidate"` with `decision_ref` and `advocate`
null. Later phases decide.

## What to check

Walk each scenario's steps in the order they are written. For every step, open
that step's screenshot and its `.meta.json` sidecar and compare them with the
expected state:

- **Content** — text the user should see, and text that should not be there.
- **Data from other users** — what this slot should now show because another
  actor wrote it (an invite, a shared cart, a message).
- **Error states** — a raw error that should be absent (`JSON parse crash`,
  `TypeError`, `SyntaxError`, an unhandled error, `NaN`, `undefined`), or an
  error message the step says must be visible.
- **A write the screen should reflect** — when the step names a response field,
  the visible value has to equal that field. A count that stays at the
  pre-write number is a candidate, and the finding cites the screenshot.

Shots under `<runDir>/shots/<slot>/` are checked in that step order. Do not
compare a step with an earlier screenshot.

## Expected state

`scenarios.md` holds one or more `autoqa-scenario` fences. If the scenario
phase wrote the expectation in prose and the fence is missing, add a fence
that states only what the scenario already says, then run the command. Do not
invent an expectation the scenario does not state.

```autoqa-scenario
{
  "id": "add-trail-mug",
  "steps": [
    {
      "id": "catalog",
      "slot": "user-primary",
      "shot": "01-catalog",
      "expect": {
        "content": ["Trail Mug", "Cart count: 0"],
        "errors": "none"
      }
    },
    {
      "id": "after-add",
      "slot": "user-primary",
      "shot": "02-after-add",
      "expect": {
        "content": ["Added Trail Mug"],
        "reflects": {
          "request": { "method": "POST", "path": "/api/cart", "status": 200 },
          "field": "count",
          "visiblePattern": "Cart count:\\s*(\\d+)"
        }
      }
    }
  ]
}
```

`visiblePattern` captures the value on screen in group 1. `request.path` is
the pathname (`/api/cart` does not match `/api/carts`). The sidecar's
`recentNetwork` entry for that write includes `json` when the driver recorded
a small JSON body.

Another actor's data:

```autoqa-scenario
{
  "id": "invite",
  "steps": [
    {
      "id": "alice-sends",
      "slot": "user-a",
      "shot": "03-sent",
      "expect": { "content": ["Invite sent"] }
    },
    {
      "id": "bob-sees",
      "slot": "user-b",
      "shot": "04-inbox",
      "expect": {
        "fromOtherUser": {
          "actor": "user-a",
          "sourceShot": "03-sent",
          "content": ["Invite from Alice"]
        }
      }
    }
  ]
}
```

`errors` may be `"none"`, or `{ "includes": ["Couldn't save"], "absent": ["TypeError"] }`.
`absent` on `expect` is text the screen must not contain.

## Run

```bash
npx autoqa verify --run-dir <runDir>
```

Add `--scenarios <file>` for a markdown or JSON file other than
`<runDir>/scenarios.md`. `--json` prints the candidates just appended.

The command cites `shots/<slot>/<shot>.png` on every candidate. A step that
matches records nothing. Running it again does not duplicate a candidate that
is already in `findings.jsonl`.

When it exits 0, mark the verify phase `complete`. A non-zero exit means a
scenario or a screenshot was missing or invalid; fix that and run it again.
Do not treat the candidates as accepted, rejected, or deferred.
