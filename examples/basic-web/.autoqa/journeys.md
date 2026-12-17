# Basic Web — Journey Charters & Variability Menu

## Charters

1. **`user-primary`**:
   - Complete onboarding or sign-in, create 2 items with varied lengths, edit 1 item, reload the page, and confirm persistence.
   - Inspect all screens with `drive inspect` and capture key states with `drive shot`.
2. **`user-power`**:
   - Exercise search, empty-state queries, filter toggles, form validation errors, settings updates, and item deletion.
   - Check desktop or mobile layout audit warnings via `drive audit`.
3. **`chaos-network`**:
   - Browse under `flaky`, attempt writes under `write-500` and `fail-next POST /api/items html-502`, verify cached browsing under `offline`, and confirm in-place recovery after `autoqa faults off`.

## Variability Menu
- Mix keyboard submission (`press Enter`) and button clicks (`click @N`).
- Test browser `back` and `reload` mid-form to check draft preservation and navigation integrity.
- Submit boundary inputs (empty, 1 char, 120+ chars, emoji/Unicode).
