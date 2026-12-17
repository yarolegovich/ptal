# Product mind map

`.autoqa/product-map.json` is the committed model of the product. It sits next
to `.autoqa/decisions.jsonl` in the target repo. `autoqa product-map` also
writes:

| File | What it is |
|---|---|
| `product-map.md` | The same map as Markdown, including every edge. |
| `product-map.html` | One offline page. Zoom, pan, filter, and select a node. |
| `product-summary.md` | A short get-up-to-speed text for a newcomer or a fresh agent. |

Reviewers, the solution advocate, and the judge read the summary as context.
It is not a verdict. `autoqa product-map answer --question "..."` reads only
that summary file.

## Where it comes from

`autoqa discover` seeds the map from `.autoqa/app-model.md` (screens, controls,
entities, permissions, and declared API operations). `autoqa graph` and
`autoqa capture` refresh it from `design-review-shots/nav-graph.json`.
Appending a line to `.autoqa/decisions.jsonl` refreshes it again.

These files are included when they exist:

- `.autoqa/journeys.md` — charter loops, and a `Planted bugs` or `Features` list
- `.autoqa/by-design.md` — mechanics. A Local / Headless limitations section is skipped
- `scenarios.md` — a scenario with `Interaction: yes`, or two or more actors, becomes a multi-user loop
- `findings.jsonl` and `design-findings.json` — attached to the screen or the decision they cite
- `.autoqa/product-questions.json` — seeded questions

A decision node stores the ledger id (`D-0001`). It does not store a line
number. The current line for that id is the node. Earlier lines stay in the
node summary as history.

## Nodes

| `type` | Meaning |
|---|---|
| `feature` | A control, entity, planted behavior, or the product itself (`feature:product`). |
| `screen` | A path such as `/` or `/?fix=lift-cta`. |
| `loop` | `loopKind` is `core`, `retention`, or `multi-user`. |
| `mechanic` | A rule from by-design, a permission, or a declared API operation. |
| `decision` | One ledger id. `decisionId`, `verdict`, `reason`, and `decidedBy` are the current line. |

## Edges

| `type` | Meaning |
|---|---|
| `depends-on` | A loop depends on the screens and features it names. A screen depends on another screen when the crawl or the nav graph links them. |
| `part-of` | A feature or mechanic is part of a screen, or a screen or loop is part of the product. |
| `decided-by` | A feature or mechanic points at the decision node that covers it. |
| `affects` | A decision points at the screen in its fingerprint. A permission points at screens for that role. |

`label` on a `depends-on` edge is the transition action from the nav graph
(`click Place order`). `count` is how often that transition was captured.

## Summary questions

`.autoqa/product-questions.json` is optional:

```json
{
  "questions": [
    { "id": "guest-currency", "question": "What currency do guest prices use?", "answer": "USD" }
  ]
}
```

The builder copies an answer into `product-summary.md` only when the prose
above the Questions section already contains that answer. Without this file,
the builder writes up to five questions from the map itself.

## Offline page

`product-map.html` inlines its CSS and script. Screenshot `src` values are
relative paths inside the repo. Remote URLs are omitted. Open the file directly.
Zoom in, zoom out, and reset sit in the toolbar. Drag the canvas to pan. The
checkboxes hide node types and the edges that touch them. The side panel lists
decisions, findings, and screenshots for the selected node.
