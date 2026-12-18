# By design

Intentional decisions for SplitTab. Do not file these as bugs unless a change
introduces concrete user harm.

- **USD only.** Every group displays and stores amounts in USD (`$`). Currency
  switching is intentionally omitted in this version so every member sees the
  exact same rounded figure.
- **Payer-only deletion (plus group admin).** Regular members cannot delete an
  expense paid by someone else; the delete control is intentionally hidden for
  rows they did not pay for.
- **Equal split default.** All expenses split equally among all current group
  members in v1 (custom/unequal splits are out of scope for tactical bug fixes,
  though they may be explored in `/ptal redesign`).
