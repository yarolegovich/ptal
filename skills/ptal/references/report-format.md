# HTML Report Input Format

`npx ptal report` accepts **any** JSON array, JSONL file, or `{ title, items }`
object — there is **no** strict ID or schema validation. Missing fields are
simply omitted, and extra fields are harmless.

## Suggested fields per finding

| Field | Shown as | Notes |
| :--- | :--- | :--- |
| `severity` | Severity pill | e.g. `P0`, `P1`, `P2` (or `high`, `med`, `low`) |
| `title` | Title column | Short, scannable headline |
| `what` *(or `observed`)* | **What & Why** (paragraph 1) | What happened / what was seen |
| `why` *(or `why_it_matters`)* | **What & Why** (paragraph 2) | Why it matters to the user |
| `fix` *(or `suggested_fix`)* | **Fix & Risks** (paragraph 1) | Concrete proposed change |
| `risks` *(or `risk`)* | **Fix & Risks** (paragraph 2) | Optional trade-offs or regressions to watch for |
| `decision` | Initial Decision dropdown | `""` (undecided), `"fix"`, `"file issue"`, or `"reject"` |
| `comment` | Optional comment field | Pre-fills the always-visible per-issue comment box (also editable in the UI) |
| `id` | Optional subtle tag | Any label (`1`, `DF-0001`, `cart-bug`, etc.) |
| `evidence` | Expandable details | Array of strings (`file:line`, `shots/a.png`, `#1`, `proposals/x.html`) or `{ screenshots, log_refs, netlog_ids }` |
| `repro` | Expandable details | Optional array of repro steps or single string |
| `advocate` | Expandable details | Optional plain-text summary (or `{ position, argument }`) |
| `judge` | Expandable details | Optional plain-text summary (or `{ verdict, rationale }`) |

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
      "evidence": ["src/App.jsx:58", "shots/alice/02-after-add.png"]
    }
  ]
}
```

## Invoking `ptal report`

```bash
npx ptal report \
  --input <runDir>/report-input.json \
  --run-dir <runDir> \
  --title "SplitTab QA" \
  --rejections .ptal/rejections.md
```

- Writes a **new** unique file under `/tmp/ptal-reports/` (never overwrites previous reports or any `report.md`).
- Serves the HTML on `http://127.0.0.1:<random-port>/` and prints the clickable link.
- Selecting `reject` in the UI saves the entry (with the comment as reason, if provided) to `.ptal/rejections.md`.
- Every row includes an optional **comment** field; **Copy decisions** copies an LLM-ready Markdown summary associating each decision and comment (including comments on undecided items) with its finding.
