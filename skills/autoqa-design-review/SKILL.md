---
name: autoqa-design-review
description: >-
  Capture-phase design review for /autoqa design. Reviews each screen and each
  navigation-graph edge for surprise, consistency, and ergonomics. Writes
  design-findings.json (tier tactical or radical, each with direction) and a
  one-page assessment. Not the router entry point.
---

# AutoQA Principal Design Reviewer

This skill is the **capture** phase of the [autoqa](../autoqa/SKILL.md) router
(`/autoqa design`). It is not the entry point. Return `design-findings.json`
and a one-page assessment as candidate findings. Do not update
`.autoqa/decisions.jsonl`. The solution advocate and the judge are separate subagents
dispatched by the parent skill.

Review **per screen and per flow**. A screen is a node in
`nav-graph.json`. A flow is an edge: the transition action that links two
screens, with how often it was captured.

## Inputs to Read First

1. `<runDir>/design-review-shots/INDEX.md` — route-grouped unique captures,
   viewport, theme, fault preset, and DOM audit warnings.
2. Every unique PNG plus its `*.meta.json` (`layoutAudit`, `scroll`,
   `viewport`, `activeFaultPreset`, `pendingFailNextRules`, `lastAction`,
   `prevShot`, `transition`). Normal slots record `null` for both fault
   fields. Chaos slots record the live preset and any pending `fail-next` rules.
3. `<runDir>/design-review-shots/nav-graph.json` — nodes, edges, entry points,
   and dead ends.
4. `.autoqa/by-design.md` when it exists, and `.autoqa/brand-rubric.md` when
   it exists.
5. `.autoqa/product-summary.md` when it exists. It is the product mind map:
   features, loops, mechanics, and decision ids. It is context, not a finding.

`autoqa capture` writes this bundle without QA testers. It crawls or replays scenarios across viewports, light/dark, and font scales, and records empty, loading, and error states with the fault presets.

If those files are missing, run:

```bash
npx autoqa capture --run-dir <runDir>
```

When screenshots already exist, rebuild the bundle and the graph, then the structural pass:

```bash
npx autoqa dedup --run-dir <runDir>
npx autoqa graph --run-dir <runDir>
npx autoqa design-review --run-dir <runDir>
```

`autoqa design-review` writes a structural pass:

- `design-review-shots/design-findings.json`
- `design-review-shots/design-assessment.md`

Re-running `autoqa graph` first keeps node ids aligned with the latest dedup.
The structural pass is the start, not the whole review. Walk every node and
every edge yourself and add findings in the same schema. Do not drop a
structural finding unless `by-design.md` excludes it. When you drop one, say
so in one line of the assessment.

The structural pass records the proposed change in `proposal`. It leaves
`before`, `after`, and `mockup` null. Capture those screenshots before you
hand the findings back. This skill does not write `design-review.html`.
The report phase writes that page with `npx autoqa design-review --html`.

## Lenses

Judge every screen and every edge under these lenses:

1. **Surprise** (`surprise`) — the next screen breaks what the action or the
   route led the person to expect. Same route captured as two nodes, a
   refresh that opens a different destination, a label that does not match
   where it lands.
2. **Consistency** (`consistency`) — components, patterns, and copy do not
   match across the graph. Sibling branches that do not share a return, a
   screen with no path from the rest of the product, the same control styled
   or named differently on neighboring screens.
3. **Ergonomics** (`ergonomics`) — reach, hit area, occlusion, and whether the
   person can leave the screen they just opened.

Also walk the six inspection dimensions. Put the matching id in `dimension`
when one of them is the main evidence. `dimension` may be null.

| `dimension` | What to check |
|---|---|
| `hierarchy` | Primary purpose and one primary action readable in about two seconds. Competing filled buttons. Type scale. |
| `typography` | `mid-word-wrap`, clipped labels, broken dates or numbers, walls of text, copy that is not the product's voice. |
| `layout` | `small-tap-target` (under 44×44px on touch), `fixed-bar-occlusion`, scroll clipping, padding rhythm, thumb reach on `iphone-se`, `iphone-15`, and `pixel-8`. |
| `affordance` | What is tappable versus static. Empty, loading, disabled, error, and offline states. `offscreen-alert`. |
| `flow` | Back affordances, the active tab, destructive actions, progress, and whether an edge continues or dies. |
| `accessibility` | Contrast, color-only status, clipping at 375px, stretch on `desktop-1440`, dark and light parity. |

## Tiers

`tier` is `tactical` or `radical`.

- **Tactical** — a local change on the screen you are looking at: control,
  spacing, copy, target size, or a back button on that screen. `changeKind`
  is `local`. `rationale` and `risk` may be null.
- **Radical** — a flow or information-architecture change. `changeKind` is
  `flow` or `ia`. Say what should change in `proposal`, why in `rationale`,
  and what could go wrong in `risk`. A radical item is not a restyle of one
  control.

## Direction, advocate, taste

Every finding has `direction`: a kebab-case name for which way the product
would move (`add-exit`, `enlarge-target`, `keep-state-on-existing-screen`,
`increase-separation`). Later rounds use it to see an opposite proposal.

Every radical item goes through the solution advocate. Set `advocate` to
`required`. Tactical items use `optional` unless the harm is severe enough
that you want the advocate anyway (`required` is allowed).

Set `tasteOnly` to true only when the disagreement is preference (look, tone,
density, where a control sits) and neither side has harm evidence: nobody is
stuck, misreading a state, or hitting an inconsistent pattern. Those findings
default to `defaultVerdict` `defer-human`. Leave `tasteOnly` false, and
`defaultVerdict` null, when a person can get stuck, miss a state, or meet an
inconsistent pattern. Do not adjudicate in this skill.

## Before, after, and mockups

The linked node screenshot is the before shot. Stay on that screen in the
slot driver.

For each **tactical** finding, write the proposed CSS or DOM change and apply
it live. Pass the finding id so the after sidecar can be paired:

```bash
<runDir>/slots/<slot>/drive inject-css proposals/enlarge-pay.css --finding DF-0001
<runDir>/slots/<slot>/drive patch --css proposals/enlarge-pay.css --dom proposals/enlarge-pay.json --finding DF-0001
<runDir>/slots/<slot>/drive shot 04-cart-after
```

`patch` reads a `.css` file, a `.json` file (`css` plus `dom` operations), or
stdin JSON. A DOM operation has a `selector` and at least one of `text`,
`attributes`, `style`, or `hidden`. `shot` then writes the after screenshot
with `capture` `after` and the same route, viewport, slot, locale, and color
scheme as the before shot. `inject-css` and `patch` are not navigation, so
they do not replace `transition`.

The patch stays applied across `open`, `back`, `reload`, and `viewport`. The
solution advocate uses that to show the fix regressing on another viewport or
screen. Those extra shots are regressions, not the matching pair:

```bash
<runDir>/slots/<slot>/drive viewport iphone-se
<runDir>/slots/<slot>/drive shot 04-cart-iphone-se
<runDir>/slots/<slot>/drive open /settings
<runDir>/slots/<slot>/drive shot settings-after
```

`drive patch --clear` reloads the page without the patch.

For each **radical** finding, write an HTML mockup and optional CSS. The
driver renders that document, screenshots it (`capture` `mockup`), and
restores the live page:

```bash
<runDir>/slots/<slot>/drive mockup proposals/settings.html --css proposals/settings.css --finding DF-0002 --shot settings-mockup
```

Then check every tactical pair and every radical mockup:

```bash
npx autoqa design-review --captures --run-dir <runDir>
```

`--captures` writes `before`, `after`, `mockup`, and `regressions` onto
`design-findings.json`. A tactical after shot counts only when its route and
viewport match the before shot. A radical finding needs the rendered mockup.
Do not write `design-review.html` in this skill. The report phase runs
`npx autoqa design-review --html` after verdicts exist.

## Output

1. **Assessment** — `design-assessment.md`, one page (500 words or fewer).
   Counts of tactical and radical items, the three lenses, and the highest
   leverage lines. Not a second copy of the JSON.
2. **Findings** — `design-findings.json`. Link each finding to `nodes`,
   `edges`, or both. Use the ids from `nav-graph.json`.

```json
{
  "id": "DF-0001",
  "tier": "tactical",
  "lens": "ergonomics",
  "dimension": "layout",
  "changeKind": "local",
  "direction": "enlarge-target",
  "title": "Enlarge Pay on /cart",
  "nodes": ["014_user-primary_cart"],
  "edges": [],
  "proposal": "Make the Pay control at least 44 by 44 pixels on /cart.",
  "rationale": null,
  "risk": null,
  "tasteOnly": false,
  "advocate": "optional",
  "defaultVerdict": null,
  "before": "shots/user-primary/04-cart.png",
  "after": "shots/user-primary/04-cart-after.png",
  "mockup": null,
  "regressions": ["shots/user-primary/04-cart-iphone-se.png"]
}
```

```json
{
  "id": "DF-0002",
  "tier": "radical",
  "lens": "consistency",
  "dimension": "flow",
  "changeKind": "ia",
  "direction": "relocate-destructive-action",
  "title": "Move account deletion out of settings",
  "nodes": ["014_user-primary_settings"],
  "edges": [],
  "proposal": "Move account deletion out of the settings information architecture and into its own confirmation flow.",
  "rationale": "The disagreement is whether deletion belongs on the settings screen. The capture shows no mis-tap, no mismatched destination, and no broken pattern.",
  "risk": "A separate flow adds a step someone who already found the control would have to learn.",
  "tasteOnly": true,
  "advocate": "required",
  "defaultVerdict": "defer-human",
  "before": null,
  "after": null,
  "mockup": "shots/user-primary/settings-mockup.png",
  "regressions": []
}
```

`npx autoqa design-review --check --run-dir <runDir>` rejects a file that
breaks these rules. Fix the file. Do not hand back invalid JSON.

Hand both files to the `autoqa` orchestrator. During the findings phase, record
each item with `npx autoqa finding add` as a `category` `design` candidate
that matches the findings schema. Copy `direction` into `fingerprint.direction`
and this lens into `fingerprint.lens`. Leave `status` `candidate` and
`advocate` null. Keep `tier`, `nodes`, `edges`, and `defaultVerdict` on
`design-findings.json`; they are not findings.jsonl fields. A radical item
still goes through the solution advocate. The judge records `defer-human`
when `defaultVerdict` says the dispute is only about taste. `report.md` and
`report.html` come after that.
