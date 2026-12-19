/**
 * Shared UI primitives, CSS design tokens, report metadata tags, static MIME
 * maps, and browser-side JS helpers used across PTAL's HTML renderers:
 *   - `src/findings-report.mjs` (QA report)
 *   - `src/design-review-html.mjs` (Design / Redesign preview)
 *   - `src/product-map.mjs` (Product Book & Mind Map)
 *   - `src/ui-hub.mjs` (`ptal ui` project hub)
 */

import { escapeHtml } from './utils.mjs';

export const IMAGE_MIME = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
});

export const REPORT_ASSET_MIME = Object.freeze({
  ...IMAGE_MIME,
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
});

function decodeBasicEntities(value) {
  return String(value || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * Render `<meta name="ptal-...">` tags embedded in generated HTML reports so
 * `ptal ui` can reliably identify report kind, owning project, and runDir.
 */
export function renderReportMetaTags({ kind = '', project = '', runDir = '' } = {}) {
  const tags = [];
  if (kind) tags.push(`<meta name="ptal-kind" content="${escapeHtml(kind)}" />`);
  if (project) tags.push(`<meta name="ptal-project" content="${escapeHtml(project)}" />`);
  if (runDir) tags.push(`<meta name="ptal-run-dir" content="${escapeHtml(runDir)}" />`);
  return tags.join('\n');
}

/**
 * Parse `<meta name="ptal-...">` tags from the head snippet of an HTML report.
 */
export function parseReportMetaTags(snippet) {
  const text = String(snippet || '');
  const read = (name) => {
    const re = new RegExp(`<meta\\s+name="${name}"\\s+content="([^"]*)"`, 'i');
    const m = text.match(re);
    return m ? decodeBasicEntities(m[1]).trim() : '';
  };
  return {
    kind: read('ptal-kind'),
    project: read('ptal-project'),
    runDir: read('ptal-run-dir'),
  };
}

/** Shared font stack CSS custom properties. */
export const FONT_STACKS_CSS = `
  --ptal-display: Georgia, "Iowan Old Style", "Palatino Linotype", "Times New Roman", serif;
  --ptal-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --ptal-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
`;

/** Warm editorial dark palette shared by the PTAL Hub and Product Book. */
export const EDITORIAL_DARK_TOKENS_CSS = `
  color-scheme: dark;
  --bg: #0b0b0a;
  --surface: #141412;
  --surface2: #1b1b18;
  --raised: #141412;
  --raised2: #1b1b18;
  --border: #2a2924;
  --line: #2a2924;
  --ink: #f3f1ea;
  --muted: #9c998f;
  --faint: #66645d;
  --gold: #d9c49b;
  --gold-soft: rgba(217, 196, 155, 0.14);
  --green: #8fb8a3;
  --green-soft: rgba(143, 184, 163, 0.14);
  --free: #8fb8a3;
  --free-soft: rgba(143, 184, 163, 0.12);
  --blue: #93b4d4;
  --blue-soft: rgba(147, 180, 212, 0.14);
  --purple: #b8a4d9;
  --gap: #e59a7a;
  --gap-soft: rgba(229, 154, 122, 0.12);
  ${FONT_STACKS_CSS}
  --display: var(--ptal-display);
  --body: var(--ptal-sans);
  --mono: var(--ptal-mono);
`;

/** Editorial light palette shared by the PTAL Hub and Product Book light mode. */
export const EDITORIAL_LIGHT_TOKENS_CSS = `
  color-scheme: light;
  --bg: #f6f6f3;
  --surface: #ffffff;
  --surface2: #f0efe9;
  --raised: #ffffff;
  --raised2: #f0efe9;
  --border: #e2e0d8;
  --line: #e2e0d8;
  --ink: #16181d;
  --muted: #5c6270;
  --faint: #787d88;
  --gold: #8a5a18;
  --gold-soft: rgba(138, 90, 24, 0.1);
  --green: #0f766e;
  --green-soft: rgba(15, 118, 110, 0.1);
  --free: #0f766e;
  --free-soft: rgba(15, 118, 110, 0.1);
  --blue: #1d4ed8;
  --blue-soft: rgba(29, 78, 216, 0.1);
  --purple: #6d28d9;
  --gap: #b45309;
  --gap-soft: rgba(180, 83, 9, 0.1);
`;

/** Neutral light palette shared by QA findings reports and Design Review pages. */
export const REPORT_LIGHT_TOKENS_CSS = `
  color-scheme: light;
  --bg: #f4f5f7;
  --surface: #ffffff;
  --surface-alt: #f0efe9;
  --surface-2: #f8f9fb;
  --surface-3: #eef0f4;
  --border: #e2e6ee;
  --border-strong: #cbd2df;
  --ink: #111827;
  --muted: #4b5563;
  --stone: #6b7280;
  --accent: #0f766e;
  --accent-ink: #ffffff;
  --accent-bg: rgba(15, 118, 110, 0.08);
  --accent-border: rgba(15, 118, 110, 0.34);
  ${FONT_STACKS_CSS}
  --sans: var(--ptal-sans);
  --mono: var(--ptal-mono);
`;

/** Neutral dark palette shared by QA findings reports and Design Review pages. */
export const REPORT_DARK_TOKENS_CSS = `
  color-scheme: dark;
  --bg: #0b0e14;
  --surface: #121721;
  --surface-alt: #181f2c;
  --surface-2: #171d29;
  --surface-3: #1e2636;
  --border: #252e40;
  --border-strong: #37435a;
  --ink: #f1f5f9;
  --muted: #9aa5b8;
  --stone: #7b869a;
  --accent: #2dd4bf;
  --accent-ink: #07201e;
  --accent-bg: rgba(45, 212, 191, 0.12);
  --accent-border: rgba(45, 212, 191, 0.38);
`;

/** Client-side HTML escaping function shared across inline report scripts. */
export const CLIENT_ESC_JS = `function ptalEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}`;

/**
 * Build a small client-side light/dark theme toggle snippet bound to `buttonId`.
 */
export function buildThemeToggleJs({
  storageKey = 'ptal.theme',
  buttonId = 'theme-toggle',
  defaultTheme = 'light',
  preferSystem = false,
  labelForLight = 'Dark mode',
  labelForDark = 'Light mode',
  useAriaPressed = false,
} = {}) {
  const fallbackExpr = preferSystem
    ? "(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')"
    : JSON.stringify(defaultTheme);
  return `
  (function () {
    var root = document.documentElement;
    var btn = document.getElementById(${JSON.stringify(buttonId)});
    function applyTheme(t, persist) {
      var mode = t === 'dark' ? 'dark' : 'light';
      root.setAttribute('data-theme', mode);
      if (btn) {
        btn.textContent = mode === 'dark' ? ${JSON.stringify(labelForDark)} : ${JSON.stringify(labelForLight)};
        ${useAriaPressed ? "btn.setAttribute('aria-pressed', String(mode === 'dark'));" : ''}
      }
      if (persist) {
        try { localStorage.setItem(${JSON.stringify(storageKey)}, mode); } catch (e) {}
      }
    }
    var initial = ${fallbackExpr};
    try {
      var saved = localStorage.getItem(${JSON.stringify(storageKey)});
      if (saved === 'light' || saved === 'dark') initial = saved;
    } catch (e) {}
    applyTheme(initial, false);
    if (btn) {
      btn.addEventListener('click', function () {
        applyTheme(root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark', true);
      });
    }
  })();`;
}

/**
 * Build a client-side toast helper snippet defining `showToast(msg)`.
 */
export function buildToastJs({
  toastId = 'toast',
  mode = 'class',
  durationMs = 2400,
} = {}) {
  const showLine = mode === 'attr' ? 'el.hidden = false;' : "el.classList.remove('hidden');";
  const hideLine = mode === 'attr' ? 'el.hidden = true;' : "el.classList.add('hidden');";
  return `
  var _ptalToastTimer = null;
  function showToast(msg) {
    var el = document.getElementById(${JSON.stringify(toastId)});
    if (!el) return;
    el.textContent = msg;
    ${showLine}
    clearTimeout(_ptalToastTimer);
    _ptalToastTimer = setTimeout(function () { ${hideLine} }, ${Number(durationMs) || 2400});
  }`;
}
