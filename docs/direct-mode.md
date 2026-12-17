# Deployed targets (direct mode)

A deployed site uses `target.url` on its own. That is direct mode: PTAL does not start a proxy, a backend, or Vite. Each slot is a separate Playwright context, and auth comes from that slot's `storageState`.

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

`storageState` is a Playwright [storage state](https://playwright.dev/docs/auth) file or object (`cookies` plus `origins` / `localStorage`). Paths are resolved from the config file. Omit it for an anonymous context. A runnable sample pointed at a public page is in [examples/deployed-web/ptal.config.mjs](../examples/deployed-web/ptal.config.mjs).

`ptal start` requires `target.url` to already be up. It opens that URL in one headless browser per slot. Cookies and `localStorage` are not shared across slots. PTAL does not start a proxy. Slots with `faultInjected: true` apply the same presets and `fail-next` rules in the browser, including cross-origin APIs such as `api.example`. `ptal faults` updates that engine, appends `faults.jsonl`, and marks responses with `X-PTAL-Fault`. Slots without `faultInjected` are unchanged, and the default preset is `off`. Combining `target.url` with `target.backend` or `target.frontend` is rejected. Use the [Vite + API config](vite-api.md) when PTAL should launch or proxy local processes.

> **Do not run writes against production.** Direct mode drives a real deployed host. Form submits, deletes, checkouts, and seed hooks change data there. Requests that are not faulted still reach that host. Prefer a staging URL and read-only journeys. Point `target.url` at production only when you intend to modify real data.

`ptal start` prints that warning. Hosts whose names do not look like staging, dev, test, or local get an extra confirmation line.
