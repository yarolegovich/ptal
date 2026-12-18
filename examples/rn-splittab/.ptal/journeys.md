# Journeys

1. **Add expense & total reflection (Alice):** Open Expenses, note the total and
   per-person share, tap `+ Add`, enter title and amount, submit, and verify
   both the list and summary card update immediately.
2. **Cross-user sync (Alice → Bob):** Alice adds a new expense and signals
   `expense-added`. Bob waits on `expense-added` and checks whether the new
   expense appears in his Expenses list and Balances tab.
3. **Invalid input validation:** Open `+ Add`, enter a non-numeric amount
   (`abc`) or `0`, check the preview text and submission feedback.
4. **Permissions (Bob):** Verify Bob can delete his own expense (`Pastéis de
   Belém & coffee`) and does not see a delete button on Alice's expenses.
5. **Chaos settle-up (Carol):** Queue `fail-next POST /api/settle html-502` on
   the `chaos` slot, open Balances, tap `Settle up`, verify no raw parser error
   leaks and the button recovers cleanly.
6. **Group invite & destructive controls (Alice):** Open Group, invite
   `dave@example.test`, accept the pending invite, toggle dark mode, and check
   layout around the `Reset demo data` button.
7. **Compact viewport (iphone-se):** Scroll to the bottom of Expenses, inspect
   the last row behind the `+ Add` button, and inspect delete button tap targets.
