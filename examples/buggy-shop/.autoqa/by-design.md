# Intentional behaviors

## Intentional Product Decisions

- Guest prices stay in USD. The decision is the `autoqa-intentional: currency-switcher` comment in `public/app.js`. Currency switching is account-only so a shared cart link cannot change the amount the sender saw.

## Local / Headless Browser Limitations

- Native share sheets and wallet sheets are not exercised in headless Chromium.
