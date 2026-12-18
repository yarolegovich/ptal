# SplitTab (`examples/rn-splittab`)

A simple 3-tab **React Native** expense-splitter built to test-review PTAL
(`/ptal qa`, `/ptal design`, `/ptal redesign`, and `/ptal mind-map`).

All UI code uses standard `react-native` primitives (`View`, `Text`,
`TextInput`, `Pressable`, `ScrollView`, `Modal`, `Switch`, `StyleSheet`),
rendered for the browser via `react-native-web` + Vite so PTAL can drive it
fast in Playwright without a simulator or Metro.

A zero-dependency Node API (`server.mjs`) shares state across every isolated
PTAL slot (`alice`, `bob`, `chaos`, `iphone-se`).

## Run locally

```bash
cd examples/rn-splittab
npm install
npm run dev:api   # http://127.0.0.1:18090
npm run dev       # http://127.0.0.1:5174
```

## Review with PTAL

From `examples/rn-splittab` (or pointing your agent at
`examples/rn-splittab/ptal.config.mjs`):

- `/ptal qa` — multi-user expense/invite flows, fault injection, and screenshot verification.
- `/ptal design` — tactical layout, tap-target, and visual polish review.
- `/ptal redesign` — radical flow/IA review (tabs, modal, group/settings screen).
- `/ptal mind-map` — build `.ptal/product-map.{json,md,html}` on demand.

The app includes realistic correctness, resilience, layout, and UX issues
alongside intentional rules in `.ptal/by-design.md` (USD-only currency,
payer-only deletion) so the advocate and judge have real trade-offs to weigh.
