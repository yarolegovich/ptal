<!-- Synced from scripts/skill-sources/design-report-format.md via npm run plugin:sync. Edit the source file instead. -->

# Design Review Input Format

`scripts/ptal.mjs report --design` (or `npx ptal report --design`) reads
`<runDir>/design-review-shots/design-findings.json` (or `--input <file>`). It
accepts a JSON array or `{ title, findings }` — no strict ID or schema
enforcement.

## Suggested fields per change

| Field | Notes |
| :--- | :--- |
| `id` | Optional label (e.g. `DF-0001`); auto-numbered if omitted |
| `title` | Concise headline naming the change |
| `tier` | `"tactical"` (before/after pair) or `"radical"` (current vs. mockup) |
| `dimension` | Optional: `hierarchy`, `typography`, `layout`, `affordance`, `flow`, `accessibility` |
| `route` | Optional route label (e.g. `"/settings"`) |
| `proposal` | What changes (backticks render as inline code) |
| `rationale` | Why it matters |
| `risk` | Optional risks or trade-offs |
| `before` / `after` | Paths to before/after PNGs (resolved relative to `<runDir>` or `design-review-shots/`) |
| `mockup` | Path to a standalone `.html` mockup or rendered PNG (resolved the same way) |
| `regressions` | Optional array of counter-case screenshot paths or `{ viewport, screenshot, note }` objects |
| `advocate` | Optional `{ position, argument, evidence? }` (e.g. `concede`, `fix-regresses`) |
| `judge` | Optional `{ verdict, rationale }` (`accept`, `accept-modified`, `reject`, `defer-human`) |
| `steps` | Optional array of 3–6 chronological causal steps (rendered as a collapsible `Steps (N)` block) |
| `caveat` | Optional single brief parenthetical note under `steps` |

## Example

```json
{
  "title": "App Design Review — 2026-12-18",
  "findings": [
    {
      "id": "DF-0001",
      "title": "Dim disabled reminder switches to 0.4 opacity",
      "tier": "tactical",
      "dimension": "affordance",
      "route": "/settings",
      "proposal": "Apply `opacity: 0.4` once per disabled row (`settings.tsx:325`).",
      "rationale": "Disabled switches currently render at full contrast.",
      "risk": "Low; avoid applying opacity on both wrapper and `Switch`.",
      "before": "df01-before.png",
      "after": "df01-after.png",
      "regressions": [{ "viewport": "iphone-se", "screenshot": "df01-after-se.png", "note": "No overflow." }],
      "advocate": { "position": "concede", "argument": "Confirmed missing disabled opacity." },
      "judge": { "verdict": "accept", "rationale": "Ship once per wrapper row." }
    }
  ]
}
```
