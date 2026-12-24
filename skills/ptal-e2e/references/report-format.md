<!-- Synced from scripts/skill-sources/qa-report-format.md via npm run plugin:sync. Edit the source file instead. -->

# HTML Report Input Format

`scripts/ptal.mjs report` (or `npx ptal report`) accepts **any** JSON array,
JSONL file, or `{ title, items }` object — there is **no** strict ID or schema
validation. Missing fields are simply omitted, and extra fields are harmless.

## Suggested fields per finding

| Field | Shown as | Notes |
| :--- | :--- | :--- |
| `severity` | Severity pill | e.g. `P0`, `P1`, `P2` (or `high`, `med`, `low`) |
| `title` | Title column | Symptom-first headline naming *what breaks and when* |
| `what` *(or `observed`)* | **What & Why** (paragraph 1) | What happened / what was seen (backticks render as inline code) |
| `why` *(or `why_it_matters`)* | **What & Why** (paragraph 2) | Why it matters to the user |
| `fix` *(or `suggested_fix`)* | **Fix & Risks** (paragraph 1) | Concrete proposed change: 1–2 sentences, or an array of 2–4 short bullets |
| `risks` *(or `risk`)* | **Fix & Risks** (paragraph 2) | Optional trade-offs or regressions to watch for |
| `steps` *(or `traces`, `repro`)* | Expandable drilldown (top) | 3–6 short, chronological causal steps with inline `` `file:line` `` citations — either `string[]` or `[{ label, steps }]` when one root cause has two distinct failure modes |
| `caveat` | Expandable drilldown | Optional single brief parenthetical note after `steps` for secondary caveats |
| `decision` | Initial Decision dropdown | `""` (undecided), `"fix"`, `"file issue"`, or `"reject"` |
| `comment` | Optional comment field | Pre-fills the always-visible per-issue comment box (also editable in the UI) |
| `id` | Optional subtle tag | Any label (`1`, `DF-0001`, `cart-bug`, etc.) |
| `evidence` | Expandable details | Array of strings (`file:line`, `shots/a.png`, `#1`, `proposals/x.html`) or `{ screenshots, log_refs, netlog_ids }` |
| `advocate` | Expandable details | Optional plain-text summary (or `{ position, argument }`) |
| `judge` | Expandable details | Optional plain-text summary (or `{ verdict, rationale }`) |

## Writing the drilldown explanation

Follow these rules so a reviewer can verify each finding in seconds:

- **Symptom-first title:** Name what breaks and when (e.g., ``Total stays stale after adding an expense``). Order findings from highest to lowest impact and drop low-impact nitpicks.
- **Numbered causal trace (`steps`):** Walk the execution path in 3–6 short, chronological steps from trigger to observable failure, citing `` `path/to/file:line` `` inline at the exact step where each behavior happens.
- **Multiple failure modes:** If one root cause produces two distinct failures, pass `steps: [{ "label": "scenario A", "steps": [...] }, { "label": "scenario B", "steps": [...] }]`.
- **Brief caveat (`caveat`):** Keep secondary caveats to a single short line rendered in parentheses after the steps.
- **Trivial non-behavioral issues:** Skip `steps` for 1-line doc/copy mismatches; 1–2 direct sentences in `what` are enough.
- **Concrete fix (`fix`):** 1–2 sentences or 2–4 short bullets naming the exact change. When multiple findings share a fix, note the shared fix clearly.
- **Verify every citation:** Confirm every cited `file:line`, symbol, and behavior before writing.

## Optional top-level `cujs` / `lenses` (coverage clicker UI)

When passing an object (`{ title, note, roundMeta, cujs, items }`), include a
coverage array so the report renders an interactive checklist with a progress
bar above the findings table:
- Use `cujs` (aliases: `journeys`, `scenarios`) for `/ptal-e2e` runtime QA — renders **CUJs tested**.
- Use `lenses` (alias: `areas`) for `/ptal` multi-angle review — renders **Areas reviewed**.

Each entry can be a string or `{ id, title, slot, status, notes, steps, shots }`:

```json
"lenses": [
  { "id": "correctness", "title": "Correctness, Invariants & State Lifecycle", "status": "issue", "notes": "2 findings (src/proxy.mjs, src/sync.mjs)" },
  { "id": "security", "title": "Security & Trust Boundaries", "status": "passed", "notes": "No high-impact issues" },
  { "id": "performance", "title": "Performance & Resource Bounds", "status": "passed", "notes": "No unbounded growth found" }
]
```

Optional `roundMeta` (`{ kind, commit, scope, lenses, personasSummary, faultSeed, chaosSeed }`) renders metadata pills in the header and sets `<meta name="ptal-kind">` (use `kind: "review"` for `/ptal` reviews so `ptal ui` badges them as `review`).

## Example

```json
{
  "title": "SplitTab QA — 2026-12-18",
  "note": "Code-only pass; Playwright screenshots were not captured.",
  "items": [
    {
      "severity": "P1",
      "title": "Cart total stays stale after adding an expense",
      "what": "Submitting a new expense appends the row to the list, but the summary card keeps showing the previous total until you reload or switch tabs.",
      "why": "Users see conflicting numbers on the same screen and may re-submit the expense twice.",
      "fix": "Replace local state with `result.summary` returned by `POST /api/expenses`.",
      "risks": "Minor: ensure `result.summary` always includes the newly created item in order.",
      "steps": [
        "User submits the form in `ExpensesTab.jsx:160`, triggering `handleAddExpense` (`src/App.jsx:60`).",
        "`POST /api/expenses` (`server.mjs:187`) returns `{ expense, summary }`, but `src/App.jsx:64` appends only `result.expense` and discards `result.summary`.",
        "Switching back to Expenses does not refetch (`src/App.jsx:53-58`), so the hero card keeps showing the pre-add total."
      ],
      "caveat": "Reloading the page refreshes `/api/state` and shows the right total.",
      "evidence": ["src/App.jsx:58", "shots/alice/02-after-add.png"]
    }
  ]
}
```

## Invoking `ptal report`

Run the skill's bundled CLI runner from the project root (falls back to local `node_modules/ptal` or global `ptal` when skills were copied standalone):

```bash
node <skill-dir>/scripts/ptal.mjs report \
  --input <runDir>/report-input.json \
  --run-dir <runDir> \
  --title "SplitTab QA" \
  --rejections .ptal/rejections.md
```

- Writes a **new** unique file under your OS temp directory (`<tmpdir>/ptal-reports/`, i.e. `os.tmpdir()` — never overwrites previous reports or any `report.md`).
- Serves the HTML on `http://127.0.0.1:<random-port>/` and prints the clickable link.
- Selecting `reject` in the UI records the rejection (with the comment as reason, if provided) to both `.ptal/decisions.jsonl` and `.ptal/rejections.md`.
- Every row includes an optional **comment** field; **Copy decisions** copies an LLM-ready Markdown summary associating each decision and comment (including comments on undecided items) with its finding.
