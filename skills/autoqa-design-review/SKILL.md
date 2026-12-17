---
name: autoqa-design-review
description: >-
  Conducts a Principal Mobile/Web Product Design Review over deduplicated
  AutoQA screenshots, paired sidecar DOM audit telemetry, and the target app's
  brand/product guidelines. Produces prioritized, concrete Before -> After
  redesign recommendations across six design dimensions.
---

# AutoQA Principal Design Reviewer

This skill is the **capture** phase of the [autoqa](../autoqa/SKILL.md) router
(`/autoqa design`). It is not the entry point. Return Before → After specs as
candidate findings. Do not update `.autoqa/decisions.jsonl`. The solution
advocate and the judge are separate subagents dispatched by the parent skill.

Act as a **Principal Product Designer** auditing a real running app from a
curated, deduplicated AutoQA capture bundle (`design-review-shots/`). Combine
direct visual inspection of every unique screen with the machine-generated DOM
geometry telemetry in each shot's `.meta.json` sidecar so zero subtle layout,
typography, or ergonomic issues slip past.

## Inputs to Read First

1. `<runDir>/design-review-shots/INDEX.md` — route-grouped table of unique
   captures, viewport/theme metadata, active fault presets, and DOM audit
   warning rollups.
2. Every unique PNG in `<runDir>/design-review-shots/` plus its paired
   `*.meta.json` sidecar (inspect `layoutAudit`, `scroll`, `viewport`,
   `activeFaultPreset`, `pendingFailNextRules`, `lastAction`, `prevShot`,
   and `transition`).
   Normal slots record `null` for both fault fields. Chaos slots record the
   live preset and any pending `fail-next` rules.
3. `<runDir>/design-review-shots/nav-graph.json` — unique-screen nodes, edges
   labelled with the transition action and its frequency, entry points, and
   dead ends.
4. Target repo's `.autoqa/by-design.md` (to avoid flagging deliberate product
   decisions) and `.autoqa/brand-rubric.md` (if present, for brand voice,
   palette, and typography standards).

If `design-review-shots/` or `nav-graph.json` has not been generated yet for a run directory, run:

```bash
npx autoqa dedup --run-dir <runDir>
npx autoqa graph --run-dir <runDir>
```

## The 6 Evaluation Dimensions

Evaluate every unique screen and cross-screen flow against these six pillars:

### 1. Visual Hierarchy & Scannability
- Can a user identify the primary purpose and single primary CTA within 2 seconds?
- Are competing CTAs fighting for attention (e.g. two high-emphasis filled buttons on one card)?
- Do headings, metadata, and body copy have clear scale/weight/contrast separation?

### 2. Typography, Copy Rhythm & Wrapping/Truncation
- Check `layoutAudit` for `mid-word-wrap` (e.g. badges/pills splitting single words across lines) and `horizontal-overflow` (clipped placeholders or labels).
- Check for awkward orphan words, broken dates/numbers (`2026-12-\n12`), inconsistent casing (`ALL CAPS` vs Sentence case), and walls of text lacking rhythm.
- Check whether copy matches the app's voice and avoids jargon or raw technical codes.

### 3. Layout, Spacing, Safe Areas & Ergonomics
- Check `layoutAudit` for `small-tap-target` (`< 44×44px` on mobile touch screens) and `fixed-bar-occlusion` (controls or forms trapped beneath fixed headers or bottom tab bars).
- Check `scroll` sidecar metrics (`scrollable`, `scrollHeight`, `atBottom`) to distinguish intentional scrolling from accidental clipping.
- Verify consistent padding rhythm, card alignment, safe-area breathing room, and thumb-zone reachability on mobile viewports (`iphone-se`, `iphone-15`, `pixel-8`).

### 4. Component Consistency, States & Affordances
- Are interactive elements unmistakably tappable/clickable (contrast, borders, hit areas) and static text clearly non-interactive?
- Inspect empty states, loading states, disabled buttons, error banners, and offline states (cross-check `activeFaultPreset` and `pendingFailNextRules` in `.meta.json`).
- Check `layoutAudit` for `offscreen-alert` (toasts or validation banners mounting outside the visible viewport).

### 5. Information Architecture, Navigation & Flow Continuity
- Do transitions across routes feel cohesive (consistent back affordances, persistent active-tab indicator, predictable header titles)?
- Are destructive actions properly separated and confirmed without hiding primary positive flows?
- Are multi-step flows transparent about progress and recovery?

### 6. Accessibility, Contrast & Responsive Resilience
- Flag low-contrast text, color-only status indicators, clipped labels at smaller viewports (`iphone-se` 375px), or over-stretched single-column content on desktop (`desktop-1440`).
- Verify dark/light color-scheme parity when both themes are captured.

## Output Format: Concrete Before → After Redesign Report

Produce a structured Markdown report organized into:

1. **Executive Design Health Scorecard** — score (`1–5`) and 1-line verdict for
   each of the 6 dimensions, plus top 3 highest-leverage design upgrades.
2. **Automated Telemetry Summary** — rollup of corroborated DOM audit warnings
   (`mid-word-wrap`, `fixed-bar-occlusion`, `small-tap-target`,
   `horizontal-overflow`, `offscreen-alert`) vs false positives.
3. **Prioritized Redesign Specs (`High Impact` → `Medium Impact` → `Polish`)**:
   Every recommendation MUST use a concrete **Before → After** format so an
   engineer can implement it without guesswork:

   ```markdown
   ### [High Impact] Prevent bottom tab bar from occluding Save CTA on Add Item form
   - **Dimension**: Layout, Spacing, Safe Areas & Ergonomics
   - **Screens**: `014_user-primary_add-item.png` (`route: /items/new`, `iphone-15`)
   - **Telemetry**: `fixed-bar-occlusion` — button `"Save"` overlaps bottom bar by 28px; `scroll.scrollable: true`
   - **Before (Current)**: Form container ends with `padding-bottom: 16px`, leaving the primary Submit button partially buried behind the 72px fixed bottom tab bar.
   - **After (Proposed)**: Add `padding-bottom: calc(88px + env(safe-area-inset-bottom))` to the scroll container (or dock the primary CTA in a sticky footer bar above the tab bar) so the full 48px button sits cleanly with 16px breathing room.
   - **Expected User Impact**: Eliminates mis-taps on the bottom nav when submitting forms on 375–390px viewports.
   ```

4. **Systemic Design Tokens / Component Fixes** — group recurring issues across
   3+ screens into one shared component or token change (e.g. `Badge` gets
   `white-space: nowrap; flex-shrink: 0;`, icon buttons enforce `min-width: 44px; min-height: 44px;`).
5. **Excluded (By Design)** — briefly note any intentional choices skipped per
   `.autoqa/by-design.md`.

Hand this report back to the `autoqa` orchestrator as candidate findings.
The parent skill writes `report.md` and `report.html` only after ledger-match,
the advocate, and the judge have run.
