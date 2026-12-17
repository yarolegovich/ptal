# Intentional "By Design" Behaviors & Exclusions

Document deliberate product behaviors and local test-environment limitations here
so `autoqa-cuj` and `autoqa-design-review` agents exclude them cleanly during triage.

## Intentional Product Decisions
- Guest users can browse the public catalog but are prompted to sign in before saving items.
- Rate-limited requests return HTTP `429` with a `Retry-After` header and show a non-blocking toast.

## Local / Headless Browser Limitations
- Native OS share sheets, push permission prompts, and hardware camera capture are not exercised in headless Chromium.
- Third-party OAuth redirects are bypassed in local dev mode using per-slot test accounts.
