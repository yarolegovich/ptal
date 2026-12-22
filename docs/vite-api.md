# Integrate a Vite + API app

These steps are enough to point PTAL at a Vite frontend and a separate API. Run them in the app repo.

1. Scaffold `ptal.config.mjs` and `.ptal/` baseline files:

```bash
npx ptal init
```

2. Replace the generated `ptal.config.mjs` with this. `cmd` is what `ptal start` launches. The URLs are what `ptal start` polls for readiness and proxies to. Change the script names if your `package.json` differs.

```js
export default {
  name: 'my-app',
  target: {
    backend: {
      cmd: 'npm run dev:api',
      url: 'http://127.0.0.1:8080',
      health: '/healthz',
      logFile: 'server.log',
    },
    frontend: {
      mode: 'proxy',
      cmd: 'npm run dev',
      url: 'http://127.0.0.1:5173',
      health: '/',
    },
  },
  proxy: {
    // Paths the slot proxy forwards to the API. Everything else is the Vite app.
    apiPrefixes: ['/api/'],
    healthPaths: ['/healthz'],
    // Sign-in routes. The auth-401 preset leaves these alone; write-500 does not fail them.
    authPaths: ['/api/auth'],
    writeMethods: ['POST', 'PUT', 'PATCH', 'DELETE'],
    // Make injected faults use your API's error JSON.
    errorEnvelope: (status, code, message) => ({ error: { code, message } }),
    bootstrapStorage: {
      // Uncomment when the client reads its API origin from localStorage.
      // Keys are written only when missing. {{slot.origin}} is http://127.0.0.1:<slot port>.
      // 'app.apiBaseUrl': '{{slot.origin}}',
    },
  },
  slots: [
    { id: 'user-primary', port: 8101, role: 'user', faultInjected: false },
    { id: 'user-peer', port: 8102, role: 'user', faultInjected: false },
    { id: 'chaos-network', port: 8199, role: 'user', faultInjected: true },
  ],
  docs: {
    journeys: './.ptal/journeys.md',
    byDesign: './.ptal/by-design.md',
    brandRubric: './.ptal/brand-rubric.md',
  },
};
```

3. Bind Vite to the URL in `frontend.url`:

```js
// vite.config.js
import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
});
```

4. Call the API on the page's own origin. The browser opens a slot such as `http://127.0.0.1:8101`, and that origin's proxy forwards `/api/` to `http://127.0.0.1:8080`.

```js
export function api(path, options) {
  return fetch(path, { credentials: 'same-origin', ...options });
}

await api('/api/items');
```

If the client today uses `VITE_API_URL`, leave that variable empty during a PTAL run so `fetch(\`${import.meta.env.VITE_API_URL}/api/items\`)` stays on the slot origin. A client that calls `http://127.0.0.1:8080` talks to the API directly, so slot isolation and fault injection do not apply to those requests.

The proxy sets `Host` to the API host and forwards the browser's `Origin` (the slot). If the API checks `Origin`, allow the slot origins configured in `slots` (`http://127.0.0.1:8101`, `http://127.0.0.1:8102`, and `http://127.0.0.1:8199` in the scaffold). Store session cookies without a `Domain` attribute so they stick to the slot host. The proxy forwards the `Cookie` header.

5. Make the API listen on `127.0.0.1:8080` and return a 2xx from `/healthz` (or set `backend.health` to a path that does). `healthPaths` are extra paths the slot proxy sends to the API instead of Vite. Keep frontend routes out of that list.

```json
{
  "scripts": {
    "dev": "vite",
    "dev:api": "node server.js"
  }
}
```

6. `npx ptal init` wrote `.ptal/journeys.md`, `.ptal/by-design.md`, `.ptal/brand-rubric.md`, `.ptal/rejections.md`, and `.ptal/rounds.md`. Existing files are left untouched. The scaffold slots are `user-primary` (`8101`), `user-peer` (`8102`), and `chaos-network` (`8199`, `faultInjected: true`). Fault presets land on `chaos-network` only. Edit `journeys.md` with the flows you care about, `by-design.md` with intentional behavior the review should leave alone, and `brand-rubric.md` with voice, palette, and type.

7. Run `npx ptal start` to verify both servers boot and the proxy cluster comes up (then `npx ptal stop`), or go straight to `/ptal-e2e`.

`start` prints a run directory, `manifest.json`, the control URL `http://127.0.0.1:8100/_ptal/status`, and the isolated slot URLs (`http://127.0.0.1:8101`, `:8102`, `:8199`) that your agent drives directly with Playwright. The slot pages load Vite over HTTP through the proxy. The proxy does not upgrade WebSocket connections, so reload the slot page to see source edits.

To attach to servers you already started, delete both `cmd` lines and make sure `http://127.0.0.1:5173/` and `http://127.0.0.1:8080/healthz` are already running. A runnable local sample in this repo is [examples/basic-web/ptal.config.mjs](../examples/basic-web/ptal.config.mjs). [examples/catalog](../examples/catalog/) is a multi-page sample app.

<a id="review-rounds"></a>
