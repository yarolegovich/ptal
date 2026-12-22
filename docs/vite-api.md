# Integrate a Vite + API app

Point PTAL at a local Vite frontend and separate backend API with multi-origin slot isolation and fault injection.

## 1. Scaffold baseline files

```bash
npx ptal init
```

Creates `ptal.config.mjs` and `.ptal/` (`journeys.md`, `by-design.md`, `brand-rubric.md`, `rejections.md`, `rounds.md`) without overwriting existing files.

## 2. Configure `ptal.config.mjs`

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
    apiPrefixes: ['/api/'],
    healthPaths: ['/healthz'],
    authPaths: ['/api/auth'],
    writeMethods: ['POST', 'PUT', 'PATCH', 'DELETE'],
    errorEnvelope: (status, code, message) => ({ error: { code, message } }),
    bootstrapStorage: {
      // Optional: written when missing. {{slot.origin}} resolves to http://127.0.0.1:<port>.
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

> Delete both `cmd` lines to attach to servers you already started manually.

## 3. Pin Vite to `127.0.0.1:5173`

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

## 4. Call the API on the slot origin

Use relative paths so browser traffic flows through the slot proxy (preserving cookie isolation and `faultInjected` rules):

```js
export function api(path, options) {
  return fetch(path, { credentials: 'same-origin', ...options });
}

await api('/api/items');
```

| Requirement | Detail |
| :--- | :--- |
| `VITE_API_URL` | Leave unset during PTAL runs so requests stay on the slot origin instead of bypassing the proxy to `:8080`. |
| CORS / `Origin` | Allow configured slot origins (`http://127.0.0.1:8101`, `:8102`, `:8199`). |
| Cookies | Omit `Domain` on session cookies so each slot host stays isolated. |
| Health check | Backend returns 2xx from `/healthz` (keep frontend routes out of `healthPaths`). |
| HMR | The proxy serves Vite over HTTP without WebSocket upgrades; reload the slot page after edits. |

## 5. Verify and run

```bash
npx ptal start   # verifies backend, frontend, control (:8100), and slot origins
npx ptal stop
```

Then run `/ptal` or `/ptal-e2e` in your coding agent. Runnable samples: [examples/basic-web/ptal.config.mjs](../examples/basic-web/ptal.config.mjs) and [examples/catalog](../examples/catalog/).

<a id="review-rounds"></a>
