# Deployed targets (direct mode)

A deployed site uses `target.url` on its own (or `npx ptal start --url <url>`). In direct mode, PTAL does not start a fault-injection proxy, a backend, or Vite — it launches only the local control server (`/_ptal/sync`) and prints a run directory and safety advisory.

```js
export default {
  name: 'my-app',
  target: { url: 'https://staging.example.com' },
  slots: [
    {
      id: 'user-a',
      storageState: './.ptal/auth/user-a.json',
      journey: 'Read-only browse as account A.',
    },
    {
      id: 'user-b',
      storageState: './.ptal/auth/user-b.json',
      journey: 'Read-only browse as account B.',
    },
  ],
};
```

Drive the deployed URL directly with Playwright (using one `browser.newContext({ storageState })` per user so cookies and `localStorage` stay isolated) or `curl`/`fetch` for HTTP APIs. A runnable sample pointed at a public page is in [examples/deployed-web/ptal.config.mjs](../examples/deployed-web/ptal.config.mjs).

Because direct mode does not route traffic through the local proxy, `ptal faults` and `ptal chaos` do not intercept live deployed traffic. If you need simulated network failures on a deployed target, use Playwright's `page.route(...)` directly in your test script. Combining `target.url` with `target.backend` or `target.frontend` is rejected; use the [Vite + API config](vite-api.md) when PTAL should launch or proxy local processes.

> **Do not run writes against production.** Direct mode targets a real deployed host. Form submits, deletes, checkouts, and mutations change real data there. Prefer a staging URL and read-only journeys. Point `target.url` at production only when you intend to modify real data.

`ptal start` prints that warning. Hosts whose names do not look like staging, dev, test, or local get an extra confirmation line.
