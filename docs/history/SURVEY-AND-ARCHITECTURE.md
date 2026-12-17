# Auto-QA & Principal Design Reviewer — Tool Usability Survey & Generalization Blueprint

> **Historical.** This is the 2026-12-17 usability survey and generalization blueprint. Current usage is the [README](../../README.md). The command reference is [cli.md](../cli.md).

- **Date**: 2026-12-17
- **Origin**: Generalized from an internal multi-user CUJ testing harness (`driver.mjs`, `proxy.mjs`, `harness.mjs`, persona seeding, and agent skills)
- **Surveyed Agents**: All **8** agents who operated or consumed outputs from a full multi-user CUJ & visual QA run (**6** CUJ tester agents: `fresh-basic`, `fresh-guardrail`, `premium-active`, `premium-power`, `basic-limits`, `chaos-network`; **2** Visual Screenshot QA reviewers inspecting 147 PNGs)

---

## 1. Executive Summary

The core architecture — **one real backend + isolated per-slot localhost origins + token-scoped stateful browser CLI scripts + live-tab fault-injection proxy + parallel tester & visual-reviewer agents** — outperformed traditional brittle E2E suites and caught 11 net-new P1 bugs in a single run.

A code audit showed that **~85% of the browser driver and fault proxy was already app-agnostic**. However, all 8 surveyed agents independently hit the **exact same 6 usability walls** that forced raw `eval` hacks, slowed multi-step flows, and blinded visual reviewers. Fixing those 6 gaps and cleanly extracting app-specific adapters turns this pattern into a general, high-signal standalone **Auto-QA & Principal Design Reviewer** toolkit (`autoqa`).

---

## 2. Survey Findings: What Worked vs. What Hurt (8/8 Agents)

### What Worked Exceptionally Well (Kept in `autoqa`)
- **Isolated per-slot CLI wrapper (`<run>/slots/<slot>/drive` with per-slot auth token)**: Zero cross-agent state collisions; safe to run destructive account deletion, guest dropouts, and chaos faults concurrently against one real backend.
- **Composable, stateful shell primitives**: Chaining `open` → `fill` → `click` → `wait` → `shot` → `errors` in one turn kept agent turn counts low and execution deterministic.
- **Live-tab fault switching without browser restart (`flaky` → `write-500` → `offline` → `off` → `slow`)**: Preserving in-memory React/SPA state across fault phases caught the highest-signal resilience bugs (in-place offline recovery, stale error banners persisting across tab switches, duplicate offline banners, and mid-flight back-navigation double-pops).
- **Chronological, action-named PNGs + explicit `by-design.md` exclusion rubric**: Paired with a true mobile viewport (`390×844`), visual reviewers caught real layout/design bugs that DOM text completely hid (mid-word badge wraps, bottom-tab-bar form clipping, broken date wraps) while keeping false positives near zero.

### Ranked Usability Friction Points (Unanimous Across Surveyed Agents)

| Rank | Friction Point | Agents Affected | Concrete Failure Examples from the Surveyed Run |
|---|---|---:|---|
| **1** | **Mounted hidden SPA tabs/screens pollute `text` and break `click`** | **6 / 6 testers** | React Navigation / Expo Router keeps visited tabs mounted in the DOM. `text` dumped multiple tabs concatenated together. `click "Evening"`, `click "Today"`, `click "Products"`, and `click "DONE"` matched hidden inactive tab nodes and hung for 10s (`Timeout 10000ms`). |
| **2** | **No interactive element `snapshot` / `inspect` command** | **6 / 6 testers** | `text` omits placeholders, `aria-label`s, input values, `disabled`/`selected` states, and `data-testid`s. Every tester fell back to verbose `eval "Array.from(document.querySelectorAll(...))"` 3–8 times per session just to locate buttons and inputs. |
| **3** | **`click <text>` matches non-interactive text & partial prefixes; disabled buttons hang 10s** | **6 / 6 testers** | `click "FINISH"` clicked `"FINISH LATER"` (`fresh-basic`, `fresh-guardrail`); `click "Developer"` clicked a static section header (`basic-limits`); `click "REMOVE"` clicked `"Remove this product from your wishlist?"` (`premium-active`); `click "DELETE LOG"` clicked a row toggle instead of the confirm button (`premium-power`); clicking a disabled button hung 10s instead of failing fast. |
| **4** | **`shot` claims "full-page" but crops to viewport on nested `ScrollView`s + zero sidecar metadata** | **8 / 8 agents** | React Native Web and modern SPAs scroll inside nested `overflow: auto` containers, not `document.body`. Below-the-fold bugs (`ADD TO MORNING SHELF`, mid-word badge wraps, bottom-of-Settings Delete) were missed without blind `scroll 1200` guesswork. Visual reviewers couldn't tell from a static PNG whether an element was clipped vs scrollable, what route/fault preset was active, or whether a truncated card was clickable. |
| **5** | **No `netlog` / response bodies, destructive `errors` draining, and no `downloads` command** | **7 / 8 agents** | `errors` drained on every read and printed only `400 POST /v1/me/product-fit-check` with no JSON body/code. Testers couldn't prove only 1 `POST` fired on double-tap, couldn't verify `AbortController` on mid-flight Back, couldn't inspect downloaded `Export my data` JSON, and reviewers couldn't tell if `"You're offline"` fired on `503` vs TCP drop. |
| **6** | **CLI per-command latency & missing timing/wait/batch primitives** | **6 / 6 testers** | 1–2s overhead per CLI invocation made `<100ms` double-taps and `150ms` mid-flight Back clicks impossible without async JS IIFEs in `eval`. Transitions required blind `wait 1500`–`6000` guesses. Plus repeated sandbox-bypass friction for localhost sockets. |

---

## 3. High-Leverage Upgrades for the Driver, Proxy & Capture Engine

### A. Browser Driver (`src/driver.mjs`)
1. **Topmost Active-Layer Scoping (Default for `text`, `click`, `inspect`, `shot`)**:
   - Filter out hidden, `inert`, `aria-hidden="true"`, zero-rect, or occluded background tab/stack DOM trees (first-class support for React Navigation, Expo Router, Ionic, Next.js modals, Radix portals).
2. **`inspect` / `snapshot` Command (Numbered Interactive Accessibility Tree)**:
   - Prints only visible active-layer interactive elements with deterministic ref handles (`@1`, `@2`, …):
     ```text
     @1 button   "FINISH LATER"                     [enabled]  (280,14 96x32)
     @2 button   "BACK"                             [enabled]  (16,780 80x44)
     @3 button   "FINISH"                           [disabled] (108,780 266x44)
     @4 textarea label="Morning" ph="e.g. cleanser" value="CeraVe..."
     ```
   - `click @3` / `fill @4 "..."` eliminates ~90% of `eval` fallbacks and immediately exposes disabled/selected states.
3. **Smarter `click` & Action Diagnostics**:
   - Prioritize interactive roles (`button`, `a`, `input`, `[role=button]`) over static text/headings; add `--exact` and `--role <role>`; document 0-based `--nth` explicitly.
   - **Fail fast on disabled controls**: Return `disabled` in <50ms instead of hanging 10s.
   - **Return action telemetry**: Surface matched elements, multi-match ambiguity, URL transitions, and network activity.
4. **Batch & Timing Primitives (`batch`, `double-click`, `click-then`)**:
   - Single-round-trip `batch` over stdin/JSON cuts 5-step chains from ~15s to ~1s and makes transient toast/spinner verification reliable.
   - Built-in race primitives: `double-click @3 --gap-ms 50` and `click-then @3 --after-ms 150 @2` (no raw `eval` IIFEs needed for chaos races).
5. **Smart Waits**:
   - `wait --idle` (network + DOM settle), `wait --url <glob>`, `wait --gone <text>`, `wait --field <label>` (and auto-wait on `fill` after navigation).
6. **Observability Commands (`netlog`, `errors --all`, `downloads`, `storage`)**:
   - Ring buffer of all HTTP requests (`method`, `url`, `status`, `durationMs`, `injected`, `faultReason`, capped response JSON/error preview).
   - Non-destructive `errors --all` alongside `errors --since-last`.
   - `downloads` (captured file downloads + path/size/JSON preview) and `storage` (`localStorage` / `sessionStorage` / cookies diff).
7. **Built-In Passive Layout & Chaos Linter (`audit`, auto-run on every `shot`)**:
   - Automatically flags in DOM geometry with zero LLM tokens:
     - **Mid-word badge/pill wrapping**: single-word badge/button with `getClientRects().length > 1` (e.g. `PREMI / UM`).
     - **Horizontal overflow & clipped text/placeholders**: `scrollWidth > clientWidth` on text nodes & inputs.
     - **Fixed-bar occlusion**: interactive elements intersecting fixed headers/tab bars (`rect.bottom > tabBar.top`).
     - **Touch target & crowding checks**: interactive targets `< 44×44px` on mobile viewports or tight spacing.
     - **Offscreen newly-mounted alerts/toasts**: `[role="alert"|"status"]` mounting with `rect.bottom < 0` or `rect.top > viewportHeight`.
     - **Chaos invariants**: blank/white screen, React error boundary text, raw JSON/`500`/`TypeError`/`NaN`/`undefined` in visible text, stuck spinner `> 10s`, broken `<img>`.

### B. Capture Engine for Design Review & Visual QA (`src/dedup.mjs`, `src/graph.mjs`, `src/design-review.mjs` & `src/driver.mjs`)
1. **Dual Capture (`viewport` + ScrollView-Aware `full-scroll` stitch)**:
   - Detect the active inner scrollable container (`overflow-y: auto|scroll` where `scrollHeight > clientHeight`) and record scroll container geometry (and support full-scroll capture when requested).
2. **Per-Shot Sidecar Metadata (`<name>.meta.json`)**:
   - Saves `url`, `route`, `viewport`, `locale`, `colorScheme`, `slot`, `activeFaultPreset` (`null` on normal slots; the live preset on fault-injected slots), `pendingFailNextRules` (`null` on normal slots; queued `fail-next` rules on chaos slots), `lastAction`, `prevShot`, `transition` (the action that opened this screen), `scroll: { scrollTop, scrollHeight, clientHeight, atBottom, scrollable }`, `recentNetwork`, `errorCount`, and `layoutAudit`.
3. **Automatic Perceptual Deduplication & Design-Review Manifest**:
   - Compute a fast byte + perceptual image fingerprint on every shot; collapse >98%-similar frames while keeping the action log intact, and auto-emit a curated, route-grouped `design-review-shots/` bundle + `INDEX.md`.
4. **Navigation Graph (`autoqa graph` → `nav-graph.json`)**:
   - Nodes are unique screens after dedup. Edges are labelled with the transition action and how often it was captured. Entry points and dead ends are flagged, and `connected` is true when the unique screens form one component.
5. **Graph design review (`autoqa design-review` → `design-findings.json` + `design-assessment.md`)**:
   - Reviews each node and each edge. Lenses are surprise, consistency, and ergonomics.
   - `tier` is `tactical` (a local change) or `radical` (a flow or information-architecture change, with rationale and risk). Every finding has `direction`.
   - Radical items go through the solution advocate. A taste-only dispute defaults to `defer-human`. The assessment is one page.
6. **Mid-Flight & Responsive Design Stress Matrix**:
   - Optional mid-flight capture during writes to inspect loading spinners/skeletons.
   - Multi-viewport/a11y matrix: `iphone-se` (`375×667`), `iphone-15` (`390×844`), `pixel-8` (`412×915`), `desktop-1440` (`1440×900`), dark/light `colorScheme`, custom `locale`, and soft-keyboard inset simulation.

### C. Fault-Injection Proxy (`src/proxy.mjs`)
1. **Support Live Dev Servers, Not Just Static Bundles**:
   - Proxy `frontend: { mode: 'proxy', url }` (Vite, Next.js, Expo Web, CRA) as well as `frontend: { mode: 'static', dir }`, so any app works without an export build step.
2. **Deterministic One-Shot Rules**:
   - `autoqa faults fail-next POST /api/orders 503` or `fail-next PUT /api/profile drop` — removes dice-rolling with random `flaky`.
3. **Expanded Real-World Failure Presets**:
   - `hang`: socket blackhole that never responds — tests client timeouts & stuck spinners.
   - `html-502`: returns an HTML CDN/gateway error page — catches `res.json()` crashes.
   - `auth-401`: simulates expired token refresh / re-auth without wiping unsaved form input.
   - `custom`: fine-grained method, pathPrefix, rate, status, delayMs, drop, hang, or html rules.
4. **Fault Attribution Header**:
   - Always emit `X-AutoQA-Fault: <reason>` so the driver's `netlog` tags every error with `injected: true | false`, eliminating confusion between real backend 500s and simulated faults.

---

## 4. Generalization Architecture

### What Lives in `autoqa` vs. Each Target Repo

| Component | In Standalone `autoqa` Package | In Target App Repo (`.autoqa/`) |
|---|---|---|
| **Browser Driver + Layout Auditor** | `src/driver.mjs` — 100% app-agnostic | Viewport / locale / theme matrix in `autoqa.config.mjs` |
| **Multi-Origin Proxy + Fault Engine** | `src/proxy.mjs` — route prefixes, auth paths, write methods, error envelope, bootstrapStorage all configurable | `apiPrefixes`, `authPaths`, `writeMethods`, `bootstrapStorage` |
| **Orchestrator, Lifecycle & Manifest** | `src/harness.mjs` + `src/doctor.mjs` + `bin/autoqa.mjs` (`init`, `doctor`, `start`, `status`, `faults`, `logs`, `dedup`, `graph`, `stop`) | `target` build/start adapter (command, URL, healthcheck, log path), or a deployed `target.url` (direct mode) |
| **Screenshot Dedup & Report Pipeline** | `src/dedup.mjs` + `src/graph.mjs` + `src/design-review.mjs` — perceptual dedup, `INDEX.md`, `nav-graph.json`, `design-findings.json`, sidecar telemetry | `by-design.md` (intentional behaviors & exclusions), brand rubric |
| **Personas, Seeding & AI Mocking** | Pluggable interfaces (`slots`, optional `seed(ctx)` hook) | `personas.mjs`, `seed.mjs`, `journeys.md`, optional recorded fixtures |
| **Agent Skills (QA + Design Review)** | Ships **two** portable skills: `skills/autoqa-cuj` & `skills/autoqa-design-review` | Project-specific brand voice, safety rules & journey charters |

### Architecture Diagram

```mermaid
flowchart LR
    subgraph Repo["Target Repo (.autoqa/)"]
        Cfg["autoqa.config.mjs\n(target, apiPrefixes, viewports)"]
        Seed["personas.mjs + seed.mjs"]
        Docs["journeys.md + by-design.md\n+ brand-rubric.md"]
    end

    subgraph Core["Standalone autoqa CLI"]
        Orch["Harness Orchestrator\n(lifecycle, slots, manifest)"]
        Proxy["Multi-Origin + Fault Proxy\n(isolated slots, fail-next, hang, html-502)"]
        Driver["Playwright Driver + DOM Auditor\n(inspect @refs, netlog, errors --all, shot+meta)"]
        Dedup["Capture Curator\n(pHash dedup, sidecar JSON, design bundle)"]
        Graph["Navigation Graph\n(nav-graph.json)"]
    end

    subgraph Agents["Multi-Agent Pipeline (Portable Skills)"]
        Testers["N Parallel CUJ Testers\n(variability + chaos phases)"]
        QA["Visual QA + Log/Code Verifier\n(correlate faults.jsonl & server.log)"]
        Designer["Principal Design Reviewer\n(deduped screens + DOM lint + brand rubric)"]
    end

    Cfg --> Orch
    Seed --> Orch
    Orch --> Proxy --> Driver
    Driver --> Dedup --> Graph
    Docs --> Testers
    Driver <--> Testers
    Dedup --> QA
    Graph --> Designer
    Dedup --> Designer
    Docs --> Designer
```

### Target Config Schema (`autoqa.config.mjs`)

Any repo (Next.js, Vite, Expo Web, Rails, Go+React, etc.) adopts `autoqa` with one config file:

```js
export default {
  name: 'my-app',
  target: {
    // Either point at an already-running dev/staging URL, or let autoqa spawn it:
    backend: {
      cmd: 'go run ./cmd/server',
      url: 'http://127.0.0.1:18080',
      health: '/healthz',
      logFile: 'server.log',
    },
    frontend: {
      mode: 'proxy', // or 'static' with dir: './dist'
      url: 'http://127.0.0.1:3000',
    },
  },
  proxy: {
    apiPrefixes: ['/api/', '/v1/'],
    healthPaths: ['/healthz', '/health'],
    authPaths: ['/api/auth', '/v1/auth'],
    writeMethods: ['POST', 'PUT', 'PATCH', 'DELETE'],
    errorEnvelope: (status, code, message) => ({ error: { code, message } }),
    bootstrapStorage: {
      // Optional per-slot localStorage keys seeded before the app boots.
      // Supports {{slot.origin}}, {{slot.id}}, {{slot.email}}, {{runId}}.
    },
  },
  driver: {
    viewport: 'iphone-15', // 'iphone-se' | 'iphone-15' | 'pixel-8' | 'desktop-1440' | 'WxH'
    locale: 'en-US',
    colorScheme: 'light',  // 'light' | 'dark' | 'no-preference'
    autoAuditOnShot: true,
    dedupThreshold: 0.98,
  },
  slots: './.autoqa/personas.mjs',
  seed: './.autoqa/seed.mjs',
  docs: {
    journeys: './.autoqa/journeys.md',
    byDesign: './.autoqa/by-design.md',
    brandRubric: './.autoqa/brand-rubric.md',
  },
};
```

### Direct mode (deployed target)

To drive a site that is already deployed, set `target.url` and leave out
`backend` / `frontend`. AutoQA does not start a proxy. Each slot gets its own
Playwright browser context, and sign-in comes from that slot's `storageState`:

```js
export default {
  name: 'my-app',
  target: { url: 'https://staging.example.com' },
  slots: [
    { id: 'user-a', storageState: './.autoqa/auth/user-a.json' },
    { id: 'user-b', storageState: './.autoqa/auth/user-b.json' },
  ],
};
```

Fault-injected slots apply the same presets and `fail-next` rules in the
browser through Playwright `page.route`, so cross-origin APIs (for example
`https://api.example/...`) and the deployed origin's own API paths are covered.
The local proxy stays in place for local setups. Both paths share `faults.jsonl`
and the `X-AutoQA-Fault` header. The direct-mode default preset is `off`.

**Do not run writes against production.** Direct mode has no fault-injection
proxy. Requests that are not faulted, including form submits, deletes, and seed
hooks, change data on `target.url`. Prefer a staging URL and read-only journeys.

### Optional Future Enhancement: Thin MCP Server (`autoqa-mcp`)
Wrapping the same driver HTTP API (or a workspace-readable Unix domain socket) in an optional MCP server allows agents to call `autoqa_inspect`, `autoqa_click`, `autoqa_batch`, `autoqa_shot`, and `autoqa_faults` natively without shell quoting or sandbox-bypass prompts.

---

## 5. 4-Phase Roadmap

1. **Phase 1 — Extract & Harden Core (Delivered in v0.1)**
   - Standalone `autoqa` package with zero app-specific hardcoding.
   - Configurable proxy (`apiPrefixes`, `authPaths`, `writeMethods`, `errorEnvelope`, `bootstrapStorage`, `X-AutoQA-Fault`), supporting both static bundles and live dev server proxying, plus `fail-next`, `hang`, `html-502`, and `auth-401` fault modes.
   - Driver upgrades: active-layer `inspect` (`@1`, `@2`, … refs), `click @N` / `fill @N`, interactive-first `click` with fail-fast `disabled`, non-draining `errors --all`, `netlog` ring buffer with `X-AutoQA-Fault` attribution, and `shot` paired `<name>.meta.json` sidecar with passive DOM layout auditing.
2. **Phase 2 — Full-Scroll Stitching, Batching & Race Primitives**
   - Nested `ScrollView` stitched full-height capture (`<name>.full.png`), single-round-trip `batch` command, `double-click` / `click-then` race helpers, `wait --idle` / `--gone` / `--url`, and `downloads` / `storage` inspection.
3. **Phase 3 — Multi-Viewport Stress Matrix & Optional MCP Wrapper**
   - Automated responsive/a11y capture sweeps (`iphone-se`, `iphone-15`, `pixel-8`, `desktop-1440`, dark/light, `1.25×` font scale, simulated mobile keyboard inset) plus optional `autoqa-mcp` server.
4. **Phase 4 — Native Mobile Driver Adapter (Optional)**
   - Keep the driver command contract identical (`inspect`, `click`, `fill`, `shot`, `audit`) so an iOS Simulator / Appium / Maestro backend can drop in for native-only surfaces (Apple Pay, Share Extensions, safe areas, native keyboards) without changing the QA or Design Reviewer skills.
