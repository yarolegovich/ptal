/**
 * Shared UI primitives, unified "Studio Monograph" CSS design tokens, report
 * metadata tags, static MIME maps, and browser-side JS helpers used across all
 * PTAL HTML renderers:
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

/** Shared offline font stack CSS custom properties (Vignelli Neo-Grotesk + Mono). */
export const FONT_STACKS_CSS = `
  --ptal-display: -apple-system, BlinkMacSystemFont, "Helvetica Neue", Helvetica, Arial, sans-serif;
  --ptal-sans: -apple-system, BlinkMacSystemFont, "Helvetica Neue", Helvetica, Arial, sans-serif;
  --ptal-mono: "SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
`;

/**
 * Unified "Vignelli Monograph" Light palette (Pure Gallery White + Ink + Surgical Vermilion).
 * Shared across Hub, QA Report, Design Review, and Product Book.
 */
export const STUDIO_LIGHT_TOKENS_CSS = `
  color-scheme: light;
  --bg: #ffffff;
  --surface: #ffffff;
  --surface-alt: #fafafa;
  --surface2: #fafafa;
  --surface-2: #fafafa;
  --surface-3: #f4f4f5;
  --raised: #ffffff;
  --raised2: #fafafa;
  --border: #e4e4e7;
  --border-strong: #c4c4c9;
  --rule-strong: #0b0b0b;
  --line: #e4e4e7;
  --ink: #0b0b0b;
  --muted: #4a4a4a;
  --stone: #6e6e73;
  --faint: #6e6e73;
  --accent: #0b0b0b;
  --accent-ink: #ffffff;
  --accent-bg: #fafafa;
  --accent-border: #d4d4d8;
  --brand: #0b0b0b;
  --brand-soft: #fafafa;
  --brand-bd: #d4d4d8;
  --signal: #dc2626;
  --signal-soft: #fef2f2;
  --signal-bd: #fecaca;
  --gold: #0b0b0b;
  --gold-soft: #fafafa;
  --green: #15803d;
  --green-soft: #f0fdf4;
  --free: #15803d;
  --free-soft: #f0fdf4;
  --ok: #15803d;
  --ok-bg: #f0fdf4;
  --ok-bd: #bbf7d0;
  --blue: #1d4ed8;
  --blue-soft: #eff6ff;
  --info: #1d4ed8;
  --info-bg: #eff6ff;
  --info-bd: #bfdbfe;
  --purple: #525252;
  --gap: #dc2626;
  --gap-soft: #fef2f2;
  --p0: #dc2626;
  --p0-bg: #fef2f2;
  --p0-ink: #dc2626;
  --p0-bd: #fecaca;
  --p1: #c2410c;
  --p1-bg: #fff7ed;
  --p1-ink: #c2410c;
  --p1-bd: #fed7aa;
  --p2: #1d4ed8;
  --p2-bg: #eff6ff;
  --p2-ink: #1d4ed8;
  --p2-bd: #bfdbfe;
  --low: #737373;
  --low-bg: #fafafa;
  --low-ink: #737373;
  --low-bd: #e5e5e5;
  --fix-bg: transparent;
  --fix-ink: #0b0b0b;
  --fix-bd: #0b0b0b;
  --issue-bg: transparent;
  --issue-ink: #1d4ed8;
  --issue-bd: #1d4ed8;
  --rej: #949494;
  --rej-bg: transparent;
  --rej-ink: #737373;
  --rej-bd: #d4d4d8;
  --note-bg: #fafafa;
  --note-ink: #525252;
  --note-bd: #ebebeb;
  ${FONT_STACKS_CSS}
  --display: var(--ptal-display);
  --body: var(--ptal-sans);
  --sans: var(--ptal-sans);
  --mono: var(--ptal-mono);
`;

/**
 * Unified "Vignelli Monograph" Dark palette (Gallery Obsidian + Crisp Ink + Soft Vermilion).
 * Shared across Hub, QA Report, Design Review, and Product Book.
 */
export const STUDIO_DARK_TOKENS_CSS = `
  color-scheme: dark;
  --bg: #0b0b0c;
  --surface: #0b0b0c;
  --surface-alt: #121214;
  --surface2: #121214;
  --surface-2: #121214;
  --surface-3: #1a1a1e;
  --raised: #121214;
  --raised2: #1a1a1e;
  --border: #27272c;
  --border-strong: #3f3f46;
  --rule-strong: #f4f4f5;
  --line: #27272c;
  --ink: #f4f4f5;
  --muted: #b4b4bc;
  --stone: #84848f;
  --faint: #84848f;
  --accent: #f4f4f5;
  --accent-ink: #0b0b0c;
  --accent-bg: #121214;
  --accent-border: #323238;
  --brand: #f4f4f5;
  --brand-soft: #121214;
  --brand-bd: #323238;
  --signal: #f87171;
  --signal-soft: rgba(248, 113, 113, 0.09);
  --signal-bd: rgba(248, 113, 113, 0.34);
  --gold: #f4f4f5;
  --gold-soft: #121214;
  --green: #4ade80;
  --green-soft: rgba(74, 222, 128, 0.09);
  --free: #4ade80;
  --free-soft: rgba(74, 222, 128, 0.09);
  --ok: #4ade80;
  --ok-bg: rgba(74, 222, 128, 0.09);
  --ok-bd: rgba(74, 222, 128, 0.30);
  --blue: #60a5fa;
  --blue-soft: rgba(96, 165, 250, 0.10);
  --info: #60a5fa;
  --info-bg: rgba(96, 165, 250, 0.10);
  --info-bd: rgba(96, 165, 250, 0.32);
  --purple: #a1a1aa;
  --gap: #f87171;
  --gap-soft: rgba(248, 113, 113, 0.09);
  --p0: #f87171;
  --p0-bg: rgba(248, 113, 113, 0.12);
  --p0-ink: #f87171;
  --p0-bd: rgba(248, 113, 113, 0.36);
  --p1: #fb923c;
  --p1-bg: rgba(251, 146, 60, 0.12);
  --p1-ink: #fb923c;
  --p1-bd: rgba(251, 146, 60, 0.36);
  --p2: #60a5fa;
  --p2-bg: rgba(96, 165, 250, 0.12);
  --p2-ink: #60a5fa;
  --p2-bd: rgba(96, 165, 250, 0.34);
  --low: #71717a;
  --low-bg: #121214;
  --low-ink: #a1a1aa;
  --low-bd: #27272a;
  --fix-bg: transparent;
  --fix-ink: #f4f4f5;
  --fix-bd: #f4f4f5;
  --issue-bg: transparent;
  --issue-ink: #60a5fa;
  --issue-bd: #60a5fa;
  --rej: #63636a;
  --rej-bg: transparent;
  --rej-ink: #71717a;
  --rej-bd: #323238;
  --note-bg: #121214;
  --note-ink: #a1a1aa;
  --note-bd: #202024;
  ${FONT_STACKS_CSS}
  --display: var(--ptal-display);
  --body: var(--ptal-sans);
  --sans: var(--ptal-sans);
  --mono: var(--ptal-mono);
`;

// Backward-compatible aliases pointing to the unified Studio Monograph tokens
export const EDITORIAL_DARK_TOKENS_CSS = STUDIO_DARK_TOKENS_CSS;
export const EDITORIAL_LIGHT_TOKENS_CSS = STUDIO_LIGHT_TOKENS_CSS;
export const REPORT_LIGHT_TOKENS_CSS = STUDIO_LIGHT_TOKENS_CSS;
export const REPORT_DARK_TOKENS_CSS = STUDIO_DARK_TOKENS_CSS;

/** Client-side HTML escaping function shared across inline report scripts. */
export const CLIENT_ESC_JS = `function ptalEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}`;

/**
 * Render simple inline Markdown (`code`, **bold**) safely to HTML without
 * leaking literal `**` when bold wraps inline code spans.
 */
export function renderInlineMarkdown(text) {
  const codeTokens = [];
  const masked = String(text ?? '').replace(/`([^`]+)`/g, (_m, inner) => {
    const idx = codeTokens.length;
    codeTokens.push(`<code>${escapeHtml(inner)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });
  const formatted = escapeHtml(masked).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  return formatted.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeTokens[Number(idx)] || '');
}

/**
 * Build a synchronized light/dark theme controller bound to `buttonId`.
 * Uses one shared `ptal.theme` key and synchronizes live across Hub ↔ iframes
 * via `postMessage` and `storage` events.
 */
export function buildThemeToggleJs({
  storageKey = 'ptal.theme',
  buttonId = 'theme-toggle',
  defaultTheme = 'light',
  preferSystem = false,
  labelForLight = 'Dark',
  labelForDark = 'Light',
  useAriaPressed = false,
  broadcastToIframes = false,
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
      ${broadcastToIframes ? `
      var frames = document.querySelectorAll('iframe.viewer');
      for (var i = 0; i < frames.length; i += 1) {
        try { frames[i].contentWindow.postMessage({ type: 'ptal:theme', theme: mode }, '*'); } catch (e) {}
      }` : ''}
    }
    window.__ptalApplyTheme = applyTheme;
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
    window.addEventListener('storage', function (ev) {
      if (ev.key === ${JSON.stringify(storageKey)} && (ev.newValue === 'light' || ev.newValue === 'dark')) {
        applyTheme(ev.newValue, false);
      }
    });
    window.addEventListener('message', function (ev) {
      if (ev && ev.data && ev.data.type === 'ptal:theme' && (ev.data.theme === 'light' || ev.data.theme === 'dark')) {
        applyTheme(ev.data.theme, false);
      }
    });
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
