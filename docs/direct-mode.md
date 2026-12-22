# Deployed targets (direct mode)

Point PTAL at a deployed URL with `target.url` alone (or `npx ptal start --url <url>`). Direct mode starts only the local control server (`/_ptal/sync`) — no backend, Vite, or fault proxy.

```js
export default {
  name: 'my-app',
  target: { url: 'https://staging.example.com' },
  slots: [
    { id: 'user-a', storageState: './.ptal/auth/user-a.json', journey: 'Read-only browse as A.' },
    { id: 'user-b', storageState: './.ptal/auth/user-b.json', journey: 'Read-only browse as B.' },
  ],
};
```

## Behavior

- **Isolation**: Drive Playwright with one `browser.newContext({ storageState })` per slot (or `curl`/`fetch` for APIs).
- **Faults**: Because traffic does not pass through the local proxy, `ptal faults` and `ptal chaos` do not intercept deployed requests; use Playwright `page.route(...)` for simulated network errors.
- **Validation**: Combining `target.url` with `target.backend` or `target.frontend` is rejected. For local processes, use [vite-api.md](vite-api.md).
- **Sample**: [examples/deployed-web/ptal.config.mjs](../examples/deployed-web/ptal.config.mjs).

> **Do not run writes against production.** Prefer a staging URL and read-only journeys. Non-staging hostnames trigger an extra safety warning on `ptal start`.
