/**
 * `ptal discover` — understand phase.
 *
 * Reads the README, router definitions, and API schema, then breadth-first
 * crawls the app from `/`. Each document is inspected (controls, links, and
 * states). The crawl only sends GET. It does not click, fill, or submit, so a
 * write method on a form or a link is recorded and never requested.
 *
 * Writes `.ptal/app-model.md` (screens, entities, roles, permissions, key
 * states). With `--run-dir`, also writes `<runDir>/app-model.md` for the
 * workflow contract. Scaffolds `.ptal/brand-rubric.md` when it is missing.
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { DEFAULT_CONFIG_FILE, DEFAULT_PROXY_CONFIG, docsPath, loadConfig, resolveSlots } from './config.mjs';
import { writeProductMap } from './product-map.mjs';

export const DEFAULT_DISCOVER_DEPTH = 4;
export const DEFAULT_DISCOVER_MAX_PAGES = 50;
export const DEFAULT_WRITE_METHODS = DEFAULT_PROXY_CONFIG.writeMethods;

export const BRAND_RUBRIC_TEMPLATE = `# Brand rubric

Scaffold for the design-review pass. Replace the placeholders with this product's voice, palette, and type. \`ptal discover\` creates this file when it is missing and leaves an existing file untouched.

## Voice

- Describe the product voice. Example: calm, specific, and short.

## Palette

- Name the background, text, and accent colors.

## Typography

- Name the typefaces and the sizes for title, body, and labels.

## Do

- Write the rules the product should keep.

## Don't

- Write the patterns the product should avoid.
`;

export const DISCOVER_HELP = `ptal discover — read-only crawl that writes the app model

Usage:
  ptal discover [--config <path>] [--dir <path>] [--url <url>]
                  [--run-dir <path>] [--out <path>] [--depth N] [--max-pages N]

Reads the README, router definitions, and API schema, then crawls from /
breadth-first using inspect. Depth and page count are bounded. The crawl
sends GET only. It does not click, fill, or submit, so POST, PUT, PATCH,
DELETE, and any other write method are recorded and never sent.

Writes .ptal/app-model.md (screens, entities, roles, permissions, key states).
--run-dir also writes <runDir>/app-model.md for the understand phase.
--out replaces the .ptal/app-model.md path.
Scaffolds .ptal/brand-rubric.md when that file is missing.
Refreshes .ptal/product-map.json, product-map.md, product-map.html, and
product-summary.md from the app model.

  --config <path>     ptal.config.mjs. Default: <dir>/ptal.config.mjs.
  --dir <path>        Project root to read and where .ptal/ is written.
                      Default: the current directory. A loaded config's
                      directory wins, because that is the project root.
  --url <url>         Crawl this origin instead of the config target.
  --run-dir <path>    Also write <runDir>/app-model.md.
  --out <path>        Write the model here instead of .ptal/app-model.md.
  --depth <n>         Maximum link depth. The start page is depth 0. Default: ${DEFAULT_DISCOVER_DEPTH}.
  --max-pages <n>     Maximum documents to fetch. Default: ${DEFAULT_DISCOVER_MAX_PAGES}.
`;

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const INTERACTIVE_TAGS = new Set(['a', 'button', 'input', 'textarea', 'select']);

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'tab', 'menuitem', 'checkbox', 'radio', 'switch', 'option', 'textbox', 'combobox',
]);

const HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE']);

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', 'design-review-shots']);

const SOURCE_EXTENSIONS = new Set([
  '.md', '.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.html', '.yaml', '.yml', '.json',
]);

const ROUTER_FILES = ['src/router.mjs', 'src/routes.mjs', 'router.mjs', 'routes.mjs'];

function collapseSpace(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function unique(items) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const key = String(item ?? '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

export function normalizeMethod(value, fallback = 'GET') {
  const method = String(value ?? '').trim().toUpperCase();
  return method || fallback;
}

/** True for POST/PUT/PATCH/DELETE, anything else that is not GET or HEAD, and a GET that the config lists as a write. */
export function isWriteMethod(method, writeMethods = DEFAULT_WRITE_METHODS) {
  const name = normalizeMethod(method);
  if (name !== 'GET' && name !== 'HEAD') return true;
  return (writeMethods || []).some((item) => normalizeMethod(item, '') === name);
}

export function normalizeCrawlPath(input) {
  if (input == null || String(input).trim() === '') return null;
  let pathname;
  try {
    pathname = new URL(input, 'http://discover.local').pathname || '/';
  } catch {
    return null;
  }
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // Keep the encoded pathname when it is not valid UTF-8 percent-encoding.
  }
  if (!pathname.startsWith('/')) pathname = `/${pathname}`;
  pathname = pathname.replace(/\/{2,}/g, '/');
  if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  if (pathname.includes('\0') || pathname.split('/').includes('..')) return null;
  return pathname || null;
}

function parseAttributes(raw) {
  const attrs = {};
  const re = /([:@\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(raw))) {
    attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return attrs;
}

function readTag(source, start) {
  if (source[start] !== '<') return null;
  let i = start + 1;
  let closing = false;
  if (source[i] === '/') {
    closing = true;
    i += 1;
  }
  const nameMatch = /^[A-Za-z][\w:-]*/.exec(source.slice(i));
  if (!nameMatch) return null;
  const name = nameMatch[0].toLowerCase();
  i += name.length;
  let quote = null;
  const attrStart = i;
  while (i < source.length) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '>') break;
    i += 1;
  }
  if (source[i] !== '>') return null;
  let raw = source.slice(attrStart, i);
  const selfClosing = /\/\s*$/.test(raw);
  if (selfClosing) raw = raw.replace(/\/\s*$/, '');
  return {
    type: 'tag',
    name,
    closing,
    selfClosing,
    attrs: parseAttributes(raw),
    end: i + 1,
  };
}

function tokenize(html) {
  const source = String(html ?? '');
  const tokens = [];
  let i = 0;
  while (i < source.length) {
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      i = end === -1 ? source.length : end + 3;
      continue;
    }
    if (source[i] === '<') {
      const tag = readTag(source, i);
      if (tag) {
        if (!tag.closing && (tag.name === 'script' || tag.name === 'style')) {
          const lower = source.toLowerCase();
          const closeAt = lower.indexOf(`</${tag.name}`, tag.end);
          i = closeAt === -1 ? source.length : lower.indexOf('>', closeAt) + 1;
          continue;
        }
        tokens.push(tag);
        i = tag.end;
        continue;
      }
    }
    const next = source.indexOf('<', i + 1);
    const end = next === -1 ? source.length : next;
    const text = source.slice(i, end);
    if (text) tokens.push({ type: 'text', text });
    if (next === -1) break;
    i = next;
  }
  return tokens;
}

function isHiddenAttr(attrs) {
  if (Object.prototype.hasOwnProperty.call(attrs, 'hidden')) return true;
  if (String(attrs['aria-hidden'] || '').toLowerCase() === 'true') return true;
  if (String(attrs.type || '').toLowerCase() === 'hidden') return true;
  const style = String(attrs.style || '').toLowerCase().replace(/\s/g, '');
  return style.includes('display:none') || style.includes('visibility:hidden');
}

function isDisabled(attrs) {
  return Object.prototype.hasOwnProperty.call(attrs, 'disabled') || String(attrs['aria-disabled'] || '').toLowerCase() === 'true';
}

function isInteractive(name, attrs) {
  if (INTERACTIVE_TAGS.has(name)) return true;
  if (INTERACTIVE_ROLES.has(String(attrs.role || '').toLowerCase())) return true;
  if (Object.prototype.hasOwnProperty.call(attrs, 'tabindex') && attrs.tabindex !== '-1') return true;
  return false;
}

function makeControl(name, attrs, text) {
  const explicitRole = String(attrs.role || '').toLowerCase();
  let role = explicitRole || name;
  if (name === 'a') role = 'link';
  if (name === 'input') role = String(attrs.type || 'input').toLowerCase() || 'input';
  const href = attrs.href || attrs['data-href'] || '';
  const method = name === 'a' || explicitRole === 'link'
    ? normalizeMethod(attrs['data-method'] || attrs.method || 'GET')
    : '';
  return {
    role,
    text: collapseSpace(text).slice(0, 80),
    ariaLabel: collapseSpace(attrs['aria-label']).slice(0, 80),
    placeholder: collapseSpace(attrs.placeholder).slice(0, 80),
    value: name === 'input' || name === 'textarea' ? collapseSpace(attrs.value).slice(0, 80) : '',
    testid: collapseSpace(attrs['data-testid']),
    disabled: isDisabled(attrs),
    href,
    method,
  };
}

function shouldKeepControl(control) {
  return Boolean(control.href || control.text || control.ariaLabel || control.placeholder || control.testid);
}

function resolveHttpUrl(href, pageUrl) {
  if (!href || href.trim().startsWith('#')) return null;
  let url;
  try {
    url = new URL(href, pageUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return url;
}

function classifyAnchor(control, pageUrl, writeMethods) {
  if (control.role !== 'link' || !control.href) return null;
  const url = resolveHttpUrl(control.href, pageUrl);
  if (!url) return null;
  const page = new URL(pageUrl);
  const external = url.origin !== page.origin;
  const pathName = external ? null : normalizeCrawlPath(url.pathname);
  const method = normalizeMethod(control.method || 'GET');
  const follow = !external && !control.disabled && method === 'GET' && !isWriteMethod(method, writeMethods) && Boolean(pathName);
  return {
    path: pathName,
    href: external ? url.href : pathName,
    method,
    follow,
    external,
    text: control.text || control.ariaLabel || pathName || url.href,
  };
}

function classifyForm(action, method, pageUrl, writeMethods) {
  const normalized = normalizeMethod(method || 'GET');
  const url = action ? resolveHttpUrl(action, pageUrl) : null;
  const page = new URL(pageUrl);
  const external = url ? url.origin !== page.origin : false;
  const pathName = !url || external ? null : normalizeCrawlPath(url.pathname);
  return {
    method: normalized,
    path: pathName,
    href: url ? (external ? url.href : pathName) : normalizeCrawlPath(new URL(pageUrl).pathname),
    external,
    // Forms are not links. Submitting one can write. Never follow.
    follow: false,
    write: isWriteMethod(normalized, writeMethods),
  };
}

/**
 * Inspect one HTML document the way `drive inspect` lists a screen:
 * visible controls with roles, labels, and disabled state, plus links.
 * Hidden subtrees and non-HTTP URLs are omitted. Nothing is clicked.
 */
export function inspect(html, pageUrl = 'http://discover.local/', { writeMethods = DEFAULT_WRITE_METHODS } = {}) {
  const tokens = tokenize(html);
  const stack = [];
  const controls = [];
  const forms = [];
  const roles = [];
  const states = [];
  let title = '';

  function addRole(value) {
    for (const role of unique(String(value || '').split(','))) roles.push(role);
  }

  function addState(value) {
    const state = collapseSpace(value);
    if (state && !states.includes(state)) states.push(state);
  }

  function finish(frame) {
    if (frame.title) {
      const text = collapseSpace(frame.textParts.join(' '));
      if (text && !title) title = text;
      return;
    }
    if (frame.form) {
      forms.push(classifyForm(frame.form.action, frame.form.method, pageUrl, writeMethods));
    }
    if (!frame.captureText || frame.hidden) return;
    const control = makeControl(frame.name, frame.attrs, frame.textParts.join(' '));
    if (shouldKeepControl(control)) controls.push(control);
  }

  for (const token of tokens) {
    if (token.type === 'text') {
      for (let n = stack.length - 1; n >= 0; n -= 1) {
        if (stack[n].title) {
          stack[n].textParts.push(token.text);
          break;
        }
      }
      for (let n = stack.length - 1; n >= 0; n -= 1) {
        if (stack[n].captureText) {
          stack[n].textParts.push(token.text);
          break;
        }
      }
      continue;
    }

    if (token.closing) {
      let frame = null;
      while (stack.length) {
        frame = stack.pop();
        if (frame.name === token.name) break;
      }
      if (frame && frame.name === token.name) finish(frame);
      continue;
    }

    const parentHidden = stack.some((frame) => frame.hidden);
    const hidden = parentHidden || isHiddenAttr(token.attrs);
    if (!hidden && token.attrs['data-state']) addState(token.attrs['data-state']);
    if (!hidden && token.name === 'meta') {
      const metaName = collapseSpace(token.attrs.name).toLowerCase();
      // Accept legacy autoqa-roles meta from older example apps.
      if (metaName === 'ptal-roles' || metaName === 'autoqa-roles') {
        addRole(token.attrs.content);
      }
    }

    const immediate = token.selfClosing || VOID_TAGS.has(token.name);
    if (immediate) {
      if (!hidden && isInteractive(token.name, token.attrs)) {
        const control = makeControl(token.name, token.attrs, '');
        if (shouldKeepControl(control)) controls.push(control);
      }
      continue;
    }

    stack.push({
      name: token.name,
      attrs: token.attrs,
      hidden,
      title: token.name === 'title' && !hidden,
      captureText: !hidden && isInteractive(token.name, token.attrs),
      textParts: [],
      form: token.name === 'form'
        ? { method: token.attrs.method || 'GET', action: token.attrs.action || '' }
        : null,
    });
  }

  while (stack.length) finish(stack.pop());

  controls.forEach((control, index) => {
    control.ref = index + 1;
  });

  const links = controls
    .map((control) => classifyAnchor(control, pageUrl, writeMethods))
    .filter(Boolean);

  return {
    title,
    controls,
    links,
    forms,
    roles: unique(roles),
    states,
  };
}

function assertGet(writeMethods) {
  if (isWriteMethod('GET', writeMethods)) {
    throw new Error('discover cannot crawl because GET is listed as a write method');
  }
}

async function fetchDocument(startUrl, { fetchImpl, requests, writeMethods }) {
  assertGet(writeMethods);
  let current = new URL(startUrl);
  for (let hop = 0; hop < 5; hop += 1) {
    requests.push({ method: 'GET', url: current.href, path: normalizeCrawlPath(current.pathname) });
    let response;
    try {
      response = await fetchImpl(current.href, { method: 'GET', redirect: 'manual' });
    } catch (err) {
      throw new Error(`discover could not GET ${current.href} (${err.message})`);
    }
    const status = Number(response?.status ?? 0);
    if (status >= 300 && status < 400) {
      const location = response.headers?.get?.('location');
      if (!location) throw new Error(`discover redirect from ${current.href} has no Location`);
      const next = new URL(location, current);
      if (next.origin !== current.origin) {
        throw new Error(`discover refuses to follow a redirect off origin: ${next.href}`);
      }
      current = next;
      continue;
    }
    const raw = typeof response?.text === 'function' ? await response.text() : '';
    return {
      url: current.href,
      path: normalizeCrawlPath(current.pathname),
      status,
      text: String(raw).slice(0, 1_000_000),
    };
  }
  throw new Error(`discover stopped after too many redirects from ${startUrl}`);
}

function skippedWritesFrom(inspected) {
  const skipped = [];
  for (const link of inspected.links || []) {
    if (link.follow || link.external || !link.path) continue;
    if (isWriteMethod(link.method)) skipped.push({ method: link.method, path: link.path });
  }
  for (const form of inspected.forms || []) {
    if (!form.write || form.external || !form.path) continue;
    skipped.push({ method: form.method, path: form.path });
  }
  return skipped;
}

/**
 * Breadth-first crawl from `baseUrl`. Fetches a document, inspects it, then
 * enqueues same-origin GET links. Write links and forms are not requested.
 */
export async function crawl({
  baseUrl,
  depth = DEFAULT_DISCOVER_DEPTH,
  maxPages = DEFAULT_DISCOVER_MAX_PAGES,
  writeMethods = DEFAULT_WRITE_METHODS,
  fetchImpl = defaultFetch,
} = {}) {
  if (!baseUrl) throw new Error('discover needs a url to crawl');
  let start;
  try {
    start = new URL(baseUrl);
  } catch {
    throw new Error(`discover url is not absolute: ${baseUrl}`);
  }
  if (start.protocol !== 'http:' && start.protocol !== 'https:') {
    throw new Error(`discover url must use http or https (got ${start.protocol}//)`);
  }
  const maxDepth = Number(depth);
  const pageLimit = Number(maxPages);
  if (!Number.isInteger(maxDepth) || maxDepth < 0) throw new Error(`discover depth must be an integer >= 0 (got ${depth})`);
  if (!Number.isInteger(pageLimit) || pageLimit < 1) {
    throw new Error(`discover max pages must be an integer >= 1 (got ${maxPages})`);
  }

  const startPath = normalizeCrawlPath(start.pathname || '/');
  const queue = [{ path: startPath, depth: 0 }];
  const seen = new Set();
  const pages = [];
  const requests = [];
  const skipped = [];

  while (queue.length && pages.length < pageLimit) {
    const next = queue.shift();
    if (!next.path || seen.has(next.path)) continue;
    seen.add(next.path);
    const url = new URL(next.path, start.origin).href;
    const document = await fetchDocument(url, { fetchImpl, requests, writeMethods });
    if (pages.length === 0 && document.status >= 400) {
      throw new Error(`discover could not GET ${document.url} (${document.status})`);
    }
    const inspected = inspect(document.text, document.url, { writeMethods });
    const page = {
      path: document.path,
      url: document.url,
      depth: next.depth,
      status: document.status,
      title: inspected.title,
      controls: inspected.controls,
      links: inspected.links,
      forms: inspected.forms,
      roles: inspected.roles,
      states: inspected.states,
      visited: true,
    };
    pages.push(page);
    for (const item of skippedWritesFrom(inspected)) {
      const key = `${item.method} ${item.path}`;
      if (!skipped.some((entry) => `${entry.method} ${entry.path}` === key)) skipped.push(item);
    }
    if (next.depth >= maxDepth) continue;
    for (const link of inspected.links) {
      if (!link.follow || !link.path) continue;
      if (seen.has(link.path) || queue.some((item) => item.path === link.path)) continue;
      queue.push({ path: link.path, depth: next.depth + 1 });
    }
  }

  if (requests.some((request) => request.method !== 'GET')) {
    throw new Error('discover sent a write method');
  }

  skipped.sort((a, b) => a.method.localeCompare(b.method) || a.path.localeCompare(b.path));
  return { pages, requests, skippedWrites: skipped, baseUrl: start.origin + startPath, depth: maxDepth, maxPages: pageLimit };
}

async function defaultFetch(url, init) {
  const method = normalizeMethod(init?.method || 'GET');
  if (method !== 'GET') throw new Error(`discover refuses to send ${method} ${url}`);
  return fetch(url, {
    method,
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
}

function arrayOfStrings(value) {
  if (Array.isArray(value)) return value.map((item) => collapseSpace(item)).filter(Boolean);
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return [];
}

function markdownSections(text) {
  const sections = new Map();
  if (!text) return sections;
  let current = null;
  let body = [];
  for (const line of String(text).split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      if (current) sections.set(current, body.join('\n').trim());
      current = heading[1].trim().toLowerCase();
      body = [];
    } else if (current) {
      body.push(line);
    }
  }
  if (current) sections.set(current, body.join('\n').trim());
  return sections;
}

function firstParagraph(text) {
  const lines = String(text || '').split(/\r?\n/);
  const paragraph = [];
  let started = false;
  for (const line of lines) {
    if (/^#\s/.test(line)) continue;
    if (!line.trim()) {
      if (started) break;
      continue;
    }
    if (line.startsWith('#')) continue;
    started = true;
    paragraph.push(line.trim());
  }
  return paragraph.join(' ');
}

function bulletLines(section) {
  if (!section) return [];
  const items = [];
  for (const line of section.split(/\n/)) {
    const match = /^[-*]\s+(.+)/.exec(line.trim());
    if (match) items.push(match[1].trim());
  }
  return items;
}

function namedBullets(section) {
  return bulletLines(section).map((line) => {
    const [name, note] = line.split(/\s+[—–]\s+/, 2);
    return { name: name.trim(), note: (note || '').trim() };
  }).filter((item) => item.name);
}

function extractQuotedPaths(text) {
  const paths = [];
  const patterns = [
    /\bpath\s*:\s*['"](\/[^'"]*)['"]/g,
    /\broute\s*:\s*['"](\/[^'"]*)['"]/g,
    /\bpath\s*=\s*['"](\/[^'"]*)['"]/g,
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(text))) {
      const normalized = normalizeCrawlPath(match[1]);
      if (normalized) paths.push(normalized);
    }
  }
  return paths;
}

function extractRoleNames(text) {
  const roles = [];
  const list = /\broles\s*[:=]\s*\[([^\]]+)\]/g;
  let match;
  while ((match = list.exec(text))) {
    for (const quoted of match[1].matchAll(/['"]([A-Za-z][\w-]*)['"]/g)) roles.push(quoted[1]);
  }
  const single = /\brole\s*:\s*['"]([A-Za-z][\w-]*)['"]/g;
  while ((match = single.exec(text))) roles.push(match[1]);
  return roles;
}

export function parseOpenApi(text) {
  const source = String(text ?? '').trim();
  if (!source) return [];
  if (source.startsWith('{')) {
    try {
      const json = JSON.parse(source);
      const ops = [];
      for (const [apiPath, methods] of Object.entries(json.paths || {})) {
        if (!methods || typeof methods !== 'object') continue;
        for (const [method, operation] of Object.entries(methods)) {
          const name = method.toUpperCase();
          if (!HTTP_METHODS.has(name)) continue;
          ops.push({
            method: name,
            path: apiPath,
            summary: collapseSpace(operation?.summary || ''),
          });
        }
      }
      return ops;
    } catch {
      return [];
    }
  }

  const ops = [];
  const lines = source.split(/\r?\n/);
  let inPaths = false;
  let pathsIndent = 0;
  let currentPath = null;
  for (const line of lines) {
    if (!inPaths) {
      const start = /^(\s*)paths\s*:\s*(?:#.*)?$/.exec(line);
      if (start) {
        inPaths = true;
        pathsIndent = start[1].length;
      }
      continue;
    }
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = /^\s*/.exec(line)[0].length;
    if (indent <= pathsIndent) {
      inPaths = false;
      currentPath = null;
      continue;
    }
    const pathMatch = /^\s+(\/[^:\s]+)\s*:\s*(?:#.*)?$/.exec(line);
    if (pathMatch && indent <= pathsIndent + 2) {
      currentPath = pathMatch[1];
      continue;
    }
    const methodMatch = /^\s+(get|put|post|patch|delete|head|options|trace)\s*:\s*(?:#.*)?$/i.exec(line);
    if (methodMatch && currentPath) {
      ops.push({ method: methodMatch[1].toUpperCase(), path: currentPath, summary: '' });
      continue;
    }
    const summary = /^\s+summary\s*:\s*(.+?)\s*$/.exec(line);
    if (summary && ops.length) ops[ops.length - 1].summary = summary[1].replace(/^['"]|['"]$/g, '').trim();
  }
  return ops;
}

function looksLikeOpenApi(file, text) {
  const base = path.basename(file).toLowerCase();
  if (!['openapi.yaml', 'openapi.yml', 'openapi.json', 'swagger.yaml', 'swagger.yml', 'swagger.json'].includes(base)) {
    return false;
  }
  return /paths\s*:/.test(text) || text.trim().startsWith('{');
}

function walkFiles(rootDir) {
  const files = [];
  function visit(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.git')) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        visit(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
      files.push(abs);
    }
  }
  visit(rootDir);
  files.sort();
  return files;
}

function asRoutes(value) {
  if (!Array.isArray(value)) return [];
  const routes = [];
  for (const entry of value) {
    if (!entry || typeof entry.path !== 'string') continue;
    const routePath = normalizeCrawlPath(entry.path);
    if (!routePath) continue;
    routes.push({
      path: routePath,
      name: collapseSpace(entry.name || entry.screen || ''),
      roles: unique(arrayOfStrings(entry.roles || entry.role)),
      states: unique(arrayOfStrings(entry.states || entry.state)),
    });
  }
  return routes;
}

function asPermissions(value) {
  if (!Array.isArray(value)) return [];
  const permissions = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const role = collapseSpace(entry.role);
    if (!role) continue;
    permissions.push({
      role,
      allows: arrayOfStrings(entry.allows),
      denies: arrayOfStrings(entry.denies),
    });
  }
  return permissions;
}

async function importRouter(rootDir) {
  for (const rel of ROUTER_FILES) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs)) continue;
    try {
      const mod = await import(pathToFileURL(abs).href);
      return {
        file: rel,
        routes: asRoutes(mod.routes || mod.default?.routes),
        roles: arrayOfStrings(mod.roles || mod.default?.roles),
        entities: arrayOfStrings(mod.entities || mod.default?.entities),
        permissions: asPermissions(mod.permissions || mod.default?.permissions),
      };
    } catch (err) {
      return { file: rel, error: err.message, routes: [], roles: [], entities: [], permissions: [] };
    }
  }
  return null;
}

/** Read README, router definitions, and API schema from a project tree. */
export async function readProjectSources(rootDir) {
  const root = path.resolve(rootDir);
  const readmePath = path.join(root, 'README.md');
  const readme = fs.existsSync(readmePath) ? fs.readFileSync(readmePath, 'utf8') : '';
  const sections = markdownSections(readme);
  const router = await importRouter(root);
  const files = [];
  if (readme) files.push('README.md');
  if (router?.file) files.push(router.file);

  const routes = [...(router?.routes || [])];
  const known = new Set(routes.map((route) => route.path));
  const roles = unique([
    ...(router?.roles || []),
    ...routes.flatMap((route) => route.roles),
    ...(router?.permissions || []).map((item) => item.role),
  ]);
  const api = [];
  const apiPaths = new Set();

  for (const file of walkFiles(root)) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    const base = path.basename(file);
    if (
      base === 'app-model.md'
      || base === 'brand-rubric.md'
      || base === 'decisions.jsonl'
      || base === 'product-map.json'
      || base === 'product-map.md'
      || base === 'product-map.html'
      || base === 'product-summary.md'
      || base === 'product-questions.json'
    ) continue;
    let text = '';
    try {
      const stat = fs.statSync(file);
      if (stat.size > 512_000) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (text.includes('\0')) continue;
    if (looksLikeOpenApi(file, text)) {
      files.push(rel);
      for (const op of parseOpenApi(text)) {
        api.push({ ...op, file: rel });
        apiPaths.add(op.path);
      }
      continue;
    }
    if (base === 'personas.mjs') files.push(rel);
    for (const role of extractRoleNames(text)) {
      if (!roles.includes(role)) roles.push(role);
    }
    if (router?.file && rel === router.file) continue;
    for (const routePath of extractQuotedPaths(text)) {
      if (known.has(routePath) || apiPaths.has(routePath) || routePath.startsWith('/api/')) continue;
      known.add(routePath);
      routes.push({ path: routePath, name: '', roles: [], states: [] });
    }
  }

  for (const item of namedBullets(sections.get('roles'))) {
    const role = item.name.split(/\s+/)[0];
    if (/^[A-Za-z][\w-]*$/.test(role) && !roles.includes(role)) roles.push(role);
  }

  const entityNotes = new Map(namedBullets(sections.get('entities')).map((item) => [item.name, item.note]));
  const entities = [];
  const entityNames = unique([...(router?.entities || []), ...entityNotes.keys()]);
  for (const name of entityNames) entities.push({ name, note: entityNotes.get(name) || '' });

  return {
    product: firstParagraph(readme),
    files: unique(files),
    routes,
    roles,
    entities,
    permissions: router?.permissions || [],
    readmePermissions: bulletLines(sections.get('permissions')),
    readmeStates: bulletLines(sections.get('key states')),
    api,
    routerError: router?.error || '',
  };
}

function mergeScreens(pages, declared) {
  const byPath = new Map(declared.map((route) => [route.path, route]));
  const screens = [];
  const seen = new Set();
  for (const page of pages) {
    seen.add(page.path);
    const route = byPath.get(page.path);
    screens.push({
      path: page.path,
      title: page.title || route?.name || page.path,
      visited: true,
      depth: page.depth,
      status: page.status,
      roles: unique([...(route?.roles || []), ...(page.roles || [])]),
      states: unique([...(route?.states || []), ...(page.states || [])]),
      controls: page.controls,
      links: page.links,
      forms: page.forms,
    });
  }
  for (const route of declared) {
    if (seen.has(route.path)) continue;
    screens.push({
      path: route.path,
      title: route.name || route.path,
      visited: false,
      depth: null,
      status: null,
      roles: route.roles,
      states: route.states,
      controls: [],
      links: [],
      forms: [],
    });
  }
  return screens;
}

function formatControl(control) {
  const bits = [`@${control.ref}`, control.role];
  if (control.text) bits.push(JSON.stringify(control.text));
  if (control.ariaLabel && control.ariaLabel !== control.text) bits.push(`label=${JSON.stringify(control.ariaLabel)}`);
  if (control.placeholder) bits.push(`ph=${JSON.stringify(control.placeholder)}`);
  if (control.href) {
    const method = control.method && control.method !== 'GET' ? `${control.method} ` : '';
    bits.push(`→ ${method}${control.href}`);
  }
  if (control.disabled) bits.push('[disabled]');
  return `- ${bits.join(' ')}`;
}

export function renderAppModel(model) {
  const lines = ['# App model', ''];
  lines.push('Generated by `ptal discover`. The crawl uses inspect and sends GET only.');
  lines.push('');
  lines.push('## Product');
  lines.push('');
  lines.push(model.product || '(No README paragraph found.)');
  lines.push('');
  lines.push('## Sources');
  lines.push('');
  if (model.files.length === 0) lines.push('- (none)');
  for (const file of model.files) lines.push(`- ${file}`);
  lines.push('');
  lines.push('## Screens');
  lines.push('');
  if (model.screens.length === 0) lines.push('(no screens)');
  for (const screen of model.screens) {
    lines.push(`### \`${screen.path}\` — ${screen.title || screen.path}`);
    lines.push('');
    lines.push(`- Visited: ${screen.visited ? 'yes' : 'no'}`);
    if (screen.depth != null) lines.push(`- Depth: ${screen.depth}`);
    if (screen.status != null) lines.push(`- Status: ${screen.status}`);
    lines.push(`- Roles: ${screen.roles.length ? screen.roles.join(', ') : '(none recorded)'}`);
    lines.push(`- Key states: ${screen.states.length ? screen.states.join(', ') : '(none recorded)'}`);
    lines.push('- Controls:');
    if (screen.controls.length === 0) lines.push('  - (none)');
    for (const control of screen.controls) lines.push(`  ${formatControl(control)}`);
    lines.push('- Links:');
    const navigations = (screen.links || []).filter((link) => link.path || link.external);
    if (navigations.length === 0) lines.push('  - (none)');
    for (const link of navigations) {
      const target = link.external ? link.href : link.path;
      const sent = link.follow ? 'GET' : `not sent (${link.method})`;
      lines.push(`  - ${sent} ${target}${link.text ? ` — ${link.text}` : ''}`);
    }
    const writes = (screen.forms || []).filter((form) => form.write && form.path);
    if (writes.length) {
      lines.push('- Forms not sent:');
      for (const form of writes) lines.push(`  - ${form.method} ${form.path}`);
    }
    lines.push('');
  }

  lines.push('## Entities');
  lines.push('');
  if (model.entities.length === 0) lines.push('- (none recorded)');
  for (const entity of model.entities) {
    lines.push(entity.note ? `- **${entity.name}** — ${entity.note}` : `- **${entity.name}**`);
  }
  lines.push('');
  lines.push('## Roles');
  lines.push('');
  if (model.roles.length === 0) lines.push('- (none recorded)');
  for (const role of model.roles) lines.push(`- ${role}`);
  lines.push('');
  lines.push('## Permissions');
  lines.push('');
  if (model.permissions.length === 0 && model.readmePermissions.length === 0) lines.push('- (none recorded)');
  for (const permission of model.permissions) {
    const allows = permission.allows.length ? permission.allows.join(', ') : '(none)';
    const denies = permission.denies.length ? ` denies: ${permission.denies.join(', ')}.` : '';
    lines.push(`- **${permission.role}** — allows: ${allows}.${denies}`);
  }
  for (const line of model.readmePermissions) lines.push(`- ${line}`);
  lines.push('');
  lines.push('## Key states');
  lines.push('');
  const stateful = model.screens.filter((screen) => screen.states.length > 0);
  if (stateful.length === 0 && model.readmeStates.length === 0) lines.push('- (none recorded)');
  for (const screen of stateful) lines.push(`- \`${screen.path}\` — ${screen.states.join(', ')}`);
  for (const state of model.readmeStates) lines.push(`- ${state}`);
  lines.push('');
  lines.push('## API');
  lines.push('');
  lines.push('Declared by the schema. Write operations are not called.');
  lines.push('');
  if (model.api.length === 0) lines.push('- (none recorded)');
  for (const op of model.api) {
    lines.push(op.summary ? `- ${op.method} ${op.path} — ${op.summary}` : `- ${op.method} ${op.path}`);
  }
  lines.push('');
  lines.push('## Crawl');
  lines.push('');
  lines.push(`- Base: ${model.crawl.baseUrl}`);
  lines.push(`- Depth: ${model.crawl.depth}`);
  lines.push(`- Max pages: ${model.crawl.maxPages}`);
  lines.push(`- Pages visited: ${model.crawl.pagesVisited}`);
  lines.push(`- Requests: ${model.crawl.requestCount} GET`);
  lines.push(`- Write methods sent: ${model.crawl.writeCount}`);
  lines.push('- Skipped writes:');
  if (model.crawl.skippedWrites.length === 0) lines.push('  - (none)');
  for (const item of model.crawl.skippedWrites) lines.push(`  - ${item.method} ${item.path}`);
  lines.push('');
  return lines.join('\n');
}

function buildModel({ sources, pages, requests, skippedWrites, crawlMeta, slotRoles }) {
  const roles = unique([...sources.roles, ...slotRoles, ...pages.flatMap((page) => page.roles)]);
  return {
    product: sources.product,
    files: sources.files,
    screens: mergeScreens(pages, sources.routes),
    entities: sources.entities,
    roles,
    permissions: sources.permissions,
    readmePermissions: sources.readmePermissions,
    readmeStates: sources.readmeStates,
    api: sources.api,
    crawl: {
      baseUrl: crawlMeta.baseUrl,
      depth: crawlMeta.depth,
      maxPages: crawlMeta.maxPages,
      pagesVisited: pages.length,
      requestCount: requests.length,
      writeCount: requests.filter((request) => request.method !== 'GET').length,
      skippedWrites,
    },
  };
}

export function appModelOutputPaths({ baseDir, runDir, out } = {}) {
  const paths = [];
  const repoPath = out
    ? path.resolve(out)
    : docsPath(baseDir, 'app-model.md');
  paths.push(repoPath);
  if (runDir) {
    const runPath = path.join(path.resolve(runDir), 'app-model.md');
    if (path.resolve(runPath) !== path.resolve(repoPath)) paths.push(runPath);
  }
  return paths;
}

export function brandRubricPath(baseDir) {
  return docsPath(baseDir, 'brand-rubric.md');
}

/** Create `.ptal/brand-rubric.md` when it is missing. Existing files stay as written. */
export function scaffoldBrandRubric(baseDir, { force = false } = {}) {
  const dest = brandRubricPath(baseDir);
  if (fs.existsSync(dest) && !force) return { path: dest, created: false };
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, BRAND_RUBRIC_TEMPLATE, 'utf8');
  return { path: dest, created: true };
}

function isInside(root, file) {
  const rel = path.relative(root, file);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function startReadOnlyStaticServer(rootDir) {
  const root = path.resolve(rootDir);
  const requests = [];
  const server = http.createServer((req, res) => {
    const method = normalizeMethod(req.method || 'GET');
    const raw = String(req.url || '/').split('?')[0];
    let pathname = raw;
    try {
      pathname = decodeURIComponent(raw);
    } catch {
      // Keep the raw path when decoding fails.
    }
    const requestPath = normalizeCrawlPath(pathname) || pathname;
    requests.push({ method, path: requestPath, url: req.url || '/' });
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('write methods are not served');
      return;
    }
    const rel = requestPath === '/' ? '' : requestPath.replace(/^\/+/, '');
    const candidates = requestPath === '/'
      ? ['index.html']
      : [rel, `${rel}.html`, path.join(rel, 'index.html')];
    let file = null;
    for (const candidate of candidates) {
      const abs = path.resolve(root, candidate);
      if (!isInside(root, abs)) continue;
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        file = abs;
        break;
      }
    }
    if (!file) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    const body = fs.readFileSync(file);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    });
    if (method === 'HEAD') res.end();
    else res.end(body);
  });

  return {
    requests,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const { port } = server.address();
          resolve(`http://127.0.0.1:${port}/`);
        });
      });
    },
    close() {
      server.closeAllConnections?.();
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

function resolveProject(options) {
  const hintedDir = path.resolve(options.dir || process.cwd());
  const configPath = options.configPath
    ? path.resolve(process.cwd(), options.configPath)
    : path.join(hintedDir, DEFAULT_CONFIG_FILE);
  return { hintedDir, configPath: fs.existsSync(configPath) ? configPath : null };
}

function targetUrl(config, urlOverride) {
  if (urlOverride) return urlOverride;
  if (!config) return null;
  if (config.target?.mode === 'direct') return config.target.url;
  if (config.target?.frontend?.mode === 'proxy') return config.target.frontend.url;
  return null;
}

/**
 * Read the project, crawl it, and write the app model.
 * `fetchImpl` is for tests. The static server is started only when the
 * config serves a static frontend and no `--url` was given.
 */
export async function discover(options = {}) {
  const { hintedDir, configPath } = resolveProject(options);
  const config = configPath ? await loadConfig(configPath) : null;
  const baseDir = config?.baseDir || hintedDir;
  const writeMethods = config?.proxy?.writeMethods || DEFAULT_WRITE_METHODS;
  const depth = options.depth ?? DEFAULT_DISCOVER_DEPTH;
  const maxPages = options.maxPages ?? DEFAULT_DISCOVER_MAX_PAGES;
  const sources = await readProjectSources(baseDir);
  let slotRoles = [];
  if (config) {
    const slots = await resolveSlots(config);
    slotRoles = slots.map((slot) => slot.role).filter(Boolean);
  }

  let server = null;
  let baseUrl = targetUrl(config, options.url);
  try {
    if (!baseUrl && config?.target?.frontend?.mode === 'static') {
      const dir = config.target.frontend.dir;
      if (!dir || !fs.existsSync(dir)) throw new Error(`static frontend dir not found: ${dir}`);
      server = startReadOnlyStaticServer(dir);
      baseUrl = await server.listen();
    }
    if (!baseUrl) {
      throw new Error('discover needs --url, a direct target.url, a frontend url, or a static frontend dir');
    }
    const crawled = await crawl({
      baseUrl,
      depth,
      maxPages,
      writeMethods,
      fetchImpl: options.fetchImpl,
    });
    const model = buildModel({
      sources,
      pages: crawled.pages,
      requests: crawled.requests,
      skippedWrites: crawled.skippedWrites,
      crawlMeta: crawled,
      slotRoles,
    });
    const markdown = renderAppModel(model);
    const outputs = appModelOutputPaths({ baseDir, runDir: options.runDir, out: options.out });
    for (const file of outputs) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, markdown, 'utf8');
    }
    const rubric = scaffoldBrandRubric(baseDir);
    const productMap = writeProductMap(baseDir, {
      runDir: options.runDir || '',
      appModel: outputs[0],
    });
    return {
      markdown,
      outputs,
      baseDir,
      pages: crawled.pages,
      requests: crawled.requests,
      skippedWrites: crawled.skippedWrites,
      serverRequests: server ? server.requests.slice() : null,
      depth: crawled.depth,
      maxPages: crawled.maxPages,
      baseUrl: crawled.baseUrl,
      brandRubricPath: rubric.path,
      brandRubricCreated: rubric.created,
      productMap,
      model,
    };
  } finally {
    if (server) await server.close();
  }
}

function takeValue(args, index, flag) {
  const value = args[index];
  if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
  return value;
}

function integerArg(value, flag, min) {
  if (!/^\d+$/.test(String(value))) throw new Error(`${flag} expects an integer (got ${value})`);
  const number = Number(value);
  if (number < min) throw new Error(`${flag} must be >= ${min}`);
  return number;
}

export function parseDiscoverArgs(args = []) {
  const options = {
    help: false,
    dir: process.cwd(),
    configPath: '',
    url: '',
    runDir: '',
    out: '',
    depth: undefined,
    maxPages: undefined,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--dir') options.dir = takeValue(args, ++i, '--dir');
    else if (arg === '--config') options.configPath = takeValue(args, ++i, '--config');
    else if (arg === '--url') options.url = takeValue(args, ++i, '--url');
    else if (arg === '--run-dir') options.runDir = takeValue(args, ++i, '--run-dir');
    else if (arg === '--out') options.out = takeValue(args, ++i, '--out');
    else if (arg === '--depth') options.depth = integerArg(takeValue(args, ++i, '--depth'), '--depth', 0);
    else if (arg === '--max-pages') options.maxPages = integerArg(takeValue(args, ++i, '--max-pages'), '--max-pages', 1);
    else throw new Error(`unknown discover argument "${arg}"`);
  }
  return options;
}

export async function cmdDiscover(args = []) {
  const options = parseDiscoverArgs(args);
  if (options.help) {
    console.log(DISCOVER_HELP);
    return null;
  }
  const result = await discover(options);
  console.log(`[ptal] discover wrote ${result.outputs.join(', ')}`);
  console.log(
    `[ptal] crawl ${result.pages.length} pages, ${result.requests.length} GET, ${result.requests.filter((request) => request.method !== 'GET').length} writes, depth ${result.depth}`,
  );
  if (result.brandRubricCreated) console.log(`[ptal] scaffolded ${result.brandRubricPath}`);
  else console.log(`[ptal] brand rubric left in place at ${result.brandRubricPath}`);
  if (result.productMap?.jsonPath) console.log(`[ptal] product map ${result.productMap.jsonPath}`);
  return result;
}
