<!-- Synced from scripts/skill-sources/design-rubric.md via npm run plugin:sync. Edit the source file instead. -->

# Design Inspection Rubric

## Lenses

1. **Surprise** — the next screen breaks what the action or route led the user
   to expect (mismatched destination, unexpected refresh, confusing label).
2. **Consistency** — components, patterns, or copy diverge across neighboring
   screens or sibling branches.
3. **Ergonomics** — reach, tap target size, occlusion, keyboard safety, and
   whether the user has a clear way back/out.

## Dimensions

| Dimension | What to check |
| :--- | :--- |
| `hierarchy` | Primary purpose and primary action readable in ~2 seconds; competing filled buttons; type scale. |
| `typography` | Mid-word wrapping, clipped labels, broken dates/numbers, walls of text, voice alignment. |
| `layout` | Tap targets `<44×44px` on touch, fixed-bar/FAB occlusion, scroll clipping, padding rhythm, 375px overflow. |
| `affordance` | Tappable vs. static clarity; empty, loading, disabled, error, and offline states; offscreen alerts. |
| `flow` | Back/cancel affordances, active tab, destructive confirmation, progress, dead ends. |
| `accessibility` | Contrast, color-only status, clipping at 375px, stretch on desktop, light/dark parity. |

## Tactical vs. radical

- **Tactical (`/ptal-design`):** Local change on one screen (spacing, copy,
  target size, back button). Show a live before/after screenshot pair.
- **Radical (`/ptal-redesign`):** Flow or information-architecture change across
  screens/states. Show a standalone HTML/CSS mockup and always run the advocate.
