/**
 * Read-only GET-only BFS HTML crawler used internally by src/capture.mjs.
 * Never sends POST, PUT, PATCH, DELETE, or any other write method.
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { DEFAULT_PROXY_CONFIG } from "./config.mjs";

export const DEFAULT_DISCOVER_DEPTH = 4;
export const DEFAULT_DISCOVER_MAX_PAGES = 50;
export const DEFAULT_WRITE_METHODS = DEFAULT_PROXY_CONFIG.writeMethods;

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const INTERACTIVE_TAGS = new Set(['a', 'button', 'input', 'textarea', 'select']);

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'tab', 'menuitem', 'checkbox', 'radio', 'switch', 'option', 'textbox', 'combobox',
]);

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
      // Read ptal-roles meta when present.
      if (metaName === 'ptal-roles') {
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

