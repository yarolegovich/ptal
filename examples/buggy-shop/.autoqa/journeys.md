# Buggy shop journeys

## Charters

1. **user-primary** (`iphone-15`): Open the catalog, add the Trail Mug, and capture the cart count. Then open `/?fix=lift-cta`.
2. **chaos-network**: After `autoqa faults fail-next POST /api/checkout html-502`, check out and capture the JSON parse crash.
3. **iphone-se**: Capture the catalog, then the same `lift-cta` fix. The fix clears the tab bar and overflows this viewport.

## Planted bugs

- Stale cart count after a successful add.
- `res.json()` crash when checkout is an HTML 502.
- Place order sits under the fixed tab bar.
- The BESTSELLER badge wraps mid-word.
