#!/usr/bin/env node
/**
 * Unified local PTAL UI Hub (`ptal ui`).
 *
 * Run inside any project directory to browse all PTAL artifacts on one
 * localhost URL:
 *   - Reports Browser (QA reports & Design/Redesign reviews from <tmpdir>/ptal-reports)
 *   - Product Book & Mind Map (.ptal/product-map.html, with live on-demand build)
 *   - Knowledge Base (.ptal/rounds.md, rejections.md, by-design.md, journeys.md, decisions.jsonl)
 *   - Live POST /api/reject wiring so rejecting findings in any opened report updates .ptal/rejections.md
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { docsPath, loadConfig, resolveOptionalConfigPath } from './config.mjs';
import { currentDecisions, decisionsFile, readDecisions } from './decisions.mjs';
import { REPORTS_TMP_DIR } from './findings-report.mjs';
import { PRODUCT_MAP_FILES, writeProductMap } from './product-map.mjs';
import { readRejections, recordHumanRejection, rejectionsFile } from './rejections.mjs';
import {
  CLIENT_ESC_JS,
  STUDIO_DARK_TOKENS_CSS,
  STUDIO_LIGHT_TOKENS_CSS,
  IMAGE_MIME,
  REPORT_ASSET_MIME,
  buildThemeToggleJs,
  parseReportMetaTags,
} from './ui-shared.mjs';
import { escapeHtml, getArg, hasFlag, isAllowedLocalOrigin, readBody, resolveContainedFile, safeJson, stopTrackedServers } from './utils.mjs';

function stripCodeTicks(value) {
  return String(value || '').replace(/^`+|`+$/g, '').trim();
}

function parseRoundsTable(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const rows = [];
  for (const raw of fs.readFileSync(filePath, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('|') || !line.endsWith('|')) continue;
    const cells = line.slice(1, -1).split('|').map((c) => c.trim());
    if (cells.length < 7 || /^date$/i.test(cells[0]) || /^:?---/.test(cells[0])) continue;
    const [date = '', commit = '', kind = 'web', slots = '', personas = '', novelty = '', findings = '', rechecks = '', notes = ''] = cells;
    rows.push({
      date,
      commit: stripCodeTicks(commit),
      kind,
      slots: slots.split(',').map((s) => s.trim()).filter((s) => s && s !== '-'),
      personas,
      novelty: novelty.replace(/`([^`]+)`/g, '$1'),
      findings,
      rechecks,
      notes,
    });
  }
  return rows;
}

export const DEFAULT_UI_PORT = 4820;

export const UI_HELP = `ptal ui — single local hub for reports browser, Product Book, mind map, and knowledge base

Usage:
  ptal ui [--dir <path>] [--port <n>] [--open] [--stop]

Options:
  --dir <path>    Project directory (default: current directory)
  --port <n>      Port to bind (default: tries ${DEFAULT_UI_PORT}, falls back to a free port)
  --open          Open the hub URL in the system browser
  --stop          Stop tracked background PTAL UI hub servers
`;

function sanitizeSlug(value) {
  return (
    String(value || 'project')
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'project'
  );
}

export function stopUiServers(reportsDir = REPORTS_TMP_DIR) {
  return stopTrackedServers(reportsDir, /^ui-server-\d+-\d+\.json$/);
}

function readHeadSnippet(file, maxBytes = 8192) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function classifyReport(name, snippet, metaKind = '') {
  if (metaKind === 'design' || metaKind === 'qa' || metaKind === 'review') return metaKind;
  if (/design-review|Design Review|Redesign|data-compare="slider"/i.test(snippet) || /design|redesign/i.test(name)) {
    return 'design';
  }
  return 'qa';
}

function extractHtmlTitle(snippet, fallback) {
  const m = snippet.match(/<title>([^<]+)<\/title>/i);
  return m ? m[1].trim() : fallback;
}

/**
 * Scan `<reportsDir>` for generated PTAL HTML reports, newest first.
 * Prefers embedded `<meta name="ptal-project">` for reliable project matching,
 * falling back to filename/title matching for older reports without metadata.
 */
export function scanReports({ reportsDir = REPORTS_TMP_DIR, projectSlug = '', projectName = '', projectDirName = '' } = {}) {
  if (!reportsDir || !fs.existsSync(reportsDir)) return [];
  const slugNorm = sanitizeSlug(projectSlug || projectName || projectDirName);
  const nameLower = String(projectName || '').toLowerCase();
  const dirLower = String(projectDirName || '').toLowerCase();
  const entries = [];
  for (const name of fs.readdirSync(reportsDir)) {
    if (!name.endsWith('.html')) continue;
    const abs = path.join(reportsDir, name);
    let stat;
    try {
      stat = fs.statSync(abs);
      if (!stat.isFile()) continue;
    } catch {
      continue;
    }
    const snippet = readHeadSnippet(abs);
    const meta = parseReportMetaTags(snippet);
    const title = extractHtmlTitle(snippet, name.replace(/\.html$/i, ''));
    const kind = classifyReport(name, snippet, meta.kind);
    let matchesProject = false;
    if (meta.project) {
      const metaLower = meta.project.toLowerCase();
      matchesProject =
        sanitizeSlug(meta.project) === slugNorm ||
        (nameLower && metaLower === nameLower) ||
        (dirLower && metaLower === dirLower);
    } else {
      const hay = `${name} ${title}`.toLowerCase();
      matchesProject = Boolean(
        (projectSlug && hay.includes(String(projectSlug).toLowerCase())) ||
        (nameLower && hay.includes(nameLower)),
      );
    }
    entries.push({
      file: name,
      title,
      kind,
      project: meta.project || '',
      runDir: meta.runDir || '',
      matchesProject,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      updatedAt: new Date(stat.mtimeMs).toISOString(),
      href: `/reports/${encodeURIComponent(name)}`,
    });
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries;
}

function readOptionalText(file, limit = 60_000) {
  if (!file || !fs.existsSync(file)) return '';
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return raw.length > limit ? `${raw.slice(0, limit)}\n\n...[truncated]` : raw;
  } catch {
    return '';
  }
}

export async function collectHubIndex({ projectDir = process.cwd(), reportsDir = REPORTS_TMP_DIR } = {}) {
  const dir = path.resolve(projectDir);
  let config = null;
  const cfgPath = resolveOptionalConfigPath(undefined, dir);
  if (cfgPath) {
    try {
      config = await loadConfig(cfgPath, dir);
    } catch {
      config = null;
    }
  }
  const projectName = config?.name || path.basename(dir) || 'project';
  const projectSlug = config?.slug || sanitizeSlug(projectName);

  const productMapHtml = docsPath(dir, PRODUCT_MAP_FILES.html);
  const productBookJson = docsPath(dir, PRODUCT_MAP_FILES.book);
  const productSummaryMd = docsPath(dir, PRODUCT_MAP_FILES.summary);
  const roundsFile = config?.rounds?.file || docsPath(dir, 'rounds.md');
  const rejFile = rejectionsFile(dir);
  const byDesignFile = config?.docs?.byDesign || docsPath(dir, 'by-design.md');
  const journeysFile = config?.docs?.journeys || docsPath(dir, 'journeys.md');
  const ledgerFile = decisionsFile(dir);

  let latestRunDir = '';
  if (config?.workDir) {
    const current = path.join(config.workDir, 'current');
    if (fs.existsSync(current)) {
      try {
        latestRunDir = fs.realpathSync(current);
      } catch {
        latestRunDir = '';
      }
    }
  }

  const reports = scanReports({ reportsDir, projectSlug, projectName, projectDirName: path.basename(dir) });
  const rounds = parseRoundsTable(roundsFile);
  const decisions = currentDecisions(readDecisions(ledgerFile));
  let productBookError = '';
  if (fs.existsSync(productBookJson)) {
    try {
      const parsedBook = JSON.parse(fs.readFileSync(productBookJson, 'utf8'));
      if (parsedBook !== null && (typeof parsedBook !== 'object' || Array.isArray(parsedBook))) {
        productBookError = 'product-book.json must be a JSON object';
      }
    } catch (err) {
      productBookError = `product-book.json is not valid JSON (${err.message})`;
    }
  }

  return {
    projectDir: dir,
    projectName,
    projectSlug,
    targetKind: config?.target?.kind || 'web',
    latestRunDir,
    reportsDir,
    hasProductMap: fs.existsSync(productMapHtml),
    hasProductBook: fs.existsSync(productBookJson),
    productBookError,
    productMapUpdatedAt: fs.existsSync(productMapHtml)
      ? fs.statSync(productMapHtml).mtime.toISOString()
      : null,
    reports,
    rounds,
    decisionsCount: decisions.length,
    knowledge: {
      summary: readOptionalText(productSummaryMd),
      rejections: readRejections(rejFile),
      byDesign: readOptionalText(byDesignFile),
      journeys: readOptionalText(journeysFile),
      decisions: decisions.slice(-40),
    },
  };
}

export function renderHubShellHtml(index) {
  const payload = safeJson(index);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>PTAL Hub — ${escapeHtml(index.projectName)}</title>
<style>
  :root {
    ${STUDIO_LIGHT_TOKENS_CSS}
  }
  :root[data-theme="dark"] {
    ${STUDIO_DARK_TOKENS_CSS}
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      ${STUDIO_DARK_TOKENS_CSS}
    }
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--ink); font: 13.5px/1.55 var(--body); -webkit-font-smoothing: antialiased; }
  body { overflow: hidden; }
  .workspace {
    display: grid; grid-template-columns: 244px minmax(0, 1fr);
    height: 100vh; min-height: 0;
  }
  aside.rail {
    background: var(--bg); border-right: 1px solid var(--border);
    display: flex; flex-direction: column; min-height: 0; overflow: hidden;
    padding: 24px 20px 18px;
  }
  .brand { margin-bottom: 24px; flex: none; }
  .brand b { display: block; font: 700 14px/1 var(--display); letter-spacing: -0.02em; color: var(--ink); }
  .brand span { display: block; margin-top: 4px; font: 400 11px/1.2 var(--mono); color: var(--faint); }
  nav.tabs { display: flex; flex-direction: column; gap: 2px; flex: none; padding-bottom: 18px; border-bottom: 1px solid var(--border); }
  :is(button, a, input, summary):focus-visible { outline: 1.5px solid var(--rule-strong); outline-offset: 2px; }
  .tab-btn {
    display: flex; align-items: baseline; justify-content: space-between; width: calc(100% + 10px);
    margin-left: -10px; padding: 7px 0 7px 10px;
    border: 0; border-left: 2px solid transparent; background: transparent; color: var(--muted);
    font: 500 13.5px/1.2 var(--body); cursor: pointer; text-align: left;
  }
  .tab-btn:hover { color: var(--ink); }
  .tab-btn.active { color: var(--ink); font-weight: 600; border-left-color: var(--rule-strong); }
  .tab-count { font: 500 11px/1 var(--mono); color: var(--faint); font-variant-numeric: tabular-nums; }
  .tab-btn.active .tab-count { color: var(--signal); font-weight: 600; }

  .reports-block {
    flex: 1; min-height: 0; display: flex; flex-direction: column;
    padding-top: 18px; overflow: hidden;
  }
  .side-head { display: grid; gap: 8px; padding-bottom: 10px; flex: none; }
  .side-head h2 { margin: 0; font: 500 10px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.1em; color: var(--faint); }
  .side-search {
    width: 100%; padding: 5px 0; border: 0; border-bottom: 1px solid var(--border);
    background: transparent; color: var(--ink); font: inherit; font-size: 12.5px; border-radius: 0;
  }
  .side-search::placeholder { color: var(--faint); }
  .side-search:focus { outline: none; border-bottom-color: var(--rule-strong); }
  .side-toggle { font-size: 11.5px; color: var(--muted); display: flex; align-items: center; gap: 6px; cursor: pointer; }
  .side-toggle input { accent-color: var(--ink); }
  .report-list { overflow: auto; flex: 1; display: grid; gap: 0; align-content: start; margin-left: -10px; padding-left: 10px; margin-right: -4px; padding-right: 4px; }
  .report-item {
    text-align: left; width: calc(100% + 10px); margin-left: -10px; padding: 10px 0 10px 10px;
    border: 0; border-bottom: 1px solid var(--border); border-left: 2px solid transparent;
    background: transparent; color: var(--muted); cursor: pointer;
    display: grid; grid-template-columns: minmax(0, 1fr); gap: 3px; position: relative; min-width: 0;
  }
  .report-item:hover { color: var(--ink); }
  .report-item.active { color: var(--ink); border-left-color: var(--rule-strong); }
  .report-item.active .r-title { font-weight: 600; color: var(--ink); }
  .report-item .r-top { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; min-width: 0; }
  .report-item .r-title { font-weight: 500; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .report-item .r-meta { font: 400 10.5px/1.2 var(--mono); color: var(--faint); }
  .r-kind {
    font: 600 9.5px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.08em;
    color: var(--faint); flex: none;
  }
  .report-item.active .r-kind.qa { color: var(--signal); }
  .report-item.active .r-kind.review { color: var(--info); }
  .report-item.active .r-kind.design { color: var(--ink); }

  .rail-foot {
    flex: none; padding-top: 14px; margin-top: auto; border-top: 1px solid var(--border);
    display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  }
  .rail-actions { display: flex; align-items: center; gap: 12px; }
  .text-act {
    border: 0; background: transparent; color: var(--muted); padding: 2px 0;
    font: 500 11px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.06em;
    cursor: pointer; text-decoration: none; border-bottom: 1px solid transparent;
  }
  .text-act:hover { color: var(--ink); border-bottom-color: var(--rule-strong); }

  .v-tag {
    font: 600 10px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.08em;
    color: var(--muted); white-space: nowrap;
  }
  .v-tag.v-accept { color: var(--ok); }
  .v-tag.v-defer { color: var(--signal); }
  .v-tag.v-reject { color: var(--faint); }

  main.pane { position: relative; min-height: 0; overflow: auto; display: flex; flex-direction: column; background: var(--bg); }
  iframe.viewer { border: 0; width: 100%; flex: 1; background: var(--bg); }
  .empty-state {
    margin: auto; max-width: 440px; padding: 36px 24px;
    border-top: 1px solid var(--rule-strong); display: grid; gap: 12px;
  }
  .empty-state h2 { margin: 0; font: 600 22px/1.15 var(--display); letter-spacing: -0.025em; }
  .empty-state p { margin: 0; color: var(--muted); font-size: 13.5px; line-height: 1.6; }
  .empty-state code { font: 500 12px/1 var(--mono); color: var(--ink); }
  .primary-btn {
    justify-self: start; border: 0; background: var(--accent); color: var(--accent-ink);
    padding: 9px 16px; border-radius: 0; font: 600 12px/1 var(--body); letter-spacing: 0.02em; cursor: pointer;
  }
  .primary-btn:hover { opacity: 0.86; }

  .cross-project-banner {
    flex: none; padding: 8px 18px; border-bottom: 1px solid var(--signal-bd);
    background: var(--signal-soft); color: var(--signal);
    font: 500 11.5px/1.4 var(--mono);
  }
  .book-error-banner {
    padding: 10px 12px; border: 1px solid var(--signal-bd); background: var(--signal-soft);
    color: var(--signal); font: 500 12px/1.45 var(--mono); overflow-wrap: anywhere;
  }

  .kb-wrap { max-width: 880px; width: 100%; min-width: 0; padding: 36px 48px 80px; display: grid; gap: 40px; }
  .kb-hero { padding-bottom: 20px; border-bottom: 1px solid var(--rule-strong); min-width: 0; }
  .kb-hero .eyebrow { font: 500 10.5px/1 var(--mono); letter-spacing: 0.1em; text-transform: uppercase; color: var(--faint); margin-bottom: 8px; }
  .kb-hero h1 { margin: 0; font: 600 30px/1.08 var(--display); letter-spacing: -0.035em; }
  .kb-nav { display: flex; flex-wrap: wrap; gap: 16px; margin-top: 14px; }
  .kb-nav a { font: 500 11px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.06em; color: var(--faint); text-decoration: none; padding-bottom: 2px; border-bottom: 1px solid transparent; }
  .kb-nav a:hover { color: var(--ink); border-bottom-color: var(--rule-strong); }
  .kb-sec { scroll-margin-top: 24px; min-width: 0; }
  .kb-table-wrap { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
  .kb-sec-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding-bottom: 10px; border-bottom: 1px solid var(--rule-strong); margin-bottom: 14px; }
  .kb-sec-head h3 { margin: 0; font: 600 15px/1.2 var(--display); letter-spacing: -0.015em; }
  .kb-sec-head code { font: 400 11px/1 var(--mono); color: var(--faint); }
  .kb-fold { scroll-margin-top: 24px; border-top: 1px solid var(--rule-strong); padding-top: 14px; }
  .kb-fold > summary {
    list-style: none; cursor: pointer; display: flex; align-items: baseline; justify-content: space-between; gap: 12px;
    padding-bottom: 8px;
  }
  .kb-fold > summary::-webkit-details-marker { display: none; }
  .kb-fold-title { font: 600 15px/1.2 var(--display); letter-spacing: -0.015em; color: var(--ink); }
  .kb-fold-title::before { content: "▸ "; font: 500 11px/1 var(--mono); color: var(--faint); margin-right: 4px; }
  .kb-fold[open] > summary .kb-fold-title::before { content: "▾ "; }
  .kb-fold-meta { font: 400 11px/1 var(--mono); color: var(--faint); display: inline-flex; gap: 10px; }
  .kb-fold[open] > .kb-md { margin-top: 10px; padding-left: 16px; border-left: 2px solid var(--border-strong); }
  .kb-md { display: grid; gap: 8px; font-size: 13.5px; line-height: 1.62; color: var(--muted); }
  .kb-md h4 { margin: 10px 0 0; font: 600 10.5px/1.2 var(--mono); text-transform: uppercase; letter-spacing: 0.09em; color: var(--ink); }
  .kb-md p { margin: 0; }
  .kb-md ul { margin: 0; padding-left: 16px; display: grid; gap: 6px; }
  .kb-md li { color: var(--muted); }
  .kb-md strong { color: var(--ink); font-weight: 600; }
  .kb-md code { font: 400 0.92em/1 var(--mono); letter-spacing: -0.01em; color: inherit; background: transparent; padding: 0; }
  table.kb-table { width: 100%; border-collapse: collapse; font-size: 13px; }
  table.kb-table th, table.kb-table td { padding: 10px 14px 10px 0; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
  table.kb-table th + th, table.kb-table td + td { border-left: 1px solid var(--border); padding-left: 14px; }
  table.kb-table td:first-child { white-space: nowrap; }
  table.kb-table thead th { font: 500 10px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.09em; color: var(--faint); padding-top: 0; border-bottom: 1px solid var(--border-strong); white-space: nowrap; }
  table.kb-table code { font: 500 12px/1.2 var(--mono); color: var(--ink); white-space: nowrap; }
  .hidden { display: none !important; }
  @media (max-width: 820px) {
    body { overflow: auto; }
    .workspace { grid-template-columns: 1fr; height: auto; min-height: 100vh; }
    aside.rail { border-right: 0; border-bottom: 1px solid var(--border); padding: 18px 18px 14px; }
    .reports-block { max-height: 200px; }
    main.pane { min-height: 75vh; }
    .kb-wrap { padding: 24px 18px 56px; }
  }
</style>
</head>
<body>
  <div class="workspace" id="workspace">
    <aside class="rail" id="rail">
      <div class="brand">
        <b>PTAL</b>
        <span id="project-label">${escapeHtml(index.projectName)}</span>
      </div>
      <nav class="tabs" aria-label="PTAL views">
        <button type="button" class="tab-btn active" data-view="reports">
          <span>Reports</span>
          <span class="tab-count" id="report-count">${String(index.reports.filter((r) => r.matchesProject).length).padStart(2, '0')}</span>
        </button>
        <button type="button" class="tab-btn" data-view="book">
          <span>Product Book</span>
          <span class="tab-count" id="book-badge">${index.hasProductMap || index.hasProductBook ? '●' : '—'}</span>
        </button>
        <button type="button" class="tab-btn" data-view="knowledge">
          <span>Knowledge</span>
          <span class="tab-count" id="knowledge-badge">${String(index.rounds?.length || 0).padStart(2, '0')}</span>
        </button>
      </nav>

      <div class="reports-block" id="sidebar">
        <div class="side-head">
          <h2>Reports</h2>
          <input type="search" class="side-search" id="report-search" placeholder="Filter…" aria-label="Filter reports" />
          <label class="side-toggle" id="show-all-wrap">
            <input type="checkbox" id="show-all-projects" />
            <span>All projects</span>
          </label>
        </div>
        <div class="report-list" id="report-list"></div>
      </div>

      <div class="rail-foot">
        <div class="rail-actions">
          <a class="text-act hidden" id="open-tab-btn" href="#" target="_blank" rel="noopener">Open ↗</a>
          <button type="button" class="text-act" id="refresh-btn">Refresh</button>
        </div>
        <button type="button" class="text-act" id="theme-btn">Dark</button>
      </div>
    </aside>

    <main class="pane" id="pane"></main>
  </div>

<script id="ptal-hub-data" type="application/json">${payload}</script>
<script>
(() => {
  let state = JSON.parse(document.getElementById('ptal-hub-data').textContent);
  let activeView = 'reports';
  let activeReport = '';
  let showAllProjects = false;

  const sidebar = document.getElementById('sidebar');
  const reportList = document.getElementById('report-list');
  const reportSearch = document.getElementById('report-search');
  const showAllBox = document.getElementById('show-all-projects');
  const showAllWrap = document.getElementById('show-all-wrap');
  const openTabBtn = document.getElementById('open-tab-btn');
  const pane = document.getElementById('pane');
  ${buildThemeToggleJs({ storageKey: 'ptal.theme', buttonId: 'theme-btn', preferSystem: true, broadcastToIframes: true })}
  ${CLIENT_ESC_JS}
  const esc = ptalEsc;

  function renderKbInline(text) {
    const tokens = [];
    const masked = String(text || '').replace(/\`([^\`]+)\`/g, (_, inner) => {
      tokens.push('<code>' + esc(inner) + '</code>');
      return '\\u0000C' + (tokens.length - 1) + '\\u0000';
    });
    return esc(masked)
      .replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>')
      .replace(/(^|[\\s(\\[])_([^_\\n]+?)_(?=[\\s.,;:!?)\\]]|$)/g, '$1<em>$2</em>')
      .replace(/\\u0000C(\\d+)\\u0000/g, (_, idx) => tokens[Number(idx)] || '');
  }

  function renderKbMd(md) {
    const raw = String(md || '').trim();
    if (!raw) return '<p style="color:var(--faint)">None recorded yet.</p>';
    const lines = raw.replace(/\\r\\n/g, '\\n').split('\\n');
    const out = [];
    let list = [];
    const flush = () => {
      if (!list.length) return;
      out.push('<ul>' + list.map((it) => '<li>' + renderKbInline(it) + '</li>').join('') + '</ul>');
      list = [];
    };
    for (const line of lines) {
      const t = line.trim();
      if (!t) { flush(); continue; }
      const h = /^#{1,3}\\s+(.+)$/.exec(t);
      if (h) { flush(); out.push('<h4>' + renderKbInline(h[1]) + '</h4>'); continue; }
      if (/^[-*]\\s+/.test(t)) { list.push(t.replace(/^[-*]\\s+/, '')); continue; }
      flush();
      out.push('<p>' + renderKbInline(t) + '</p>');
    }
    flush();
    return '<div class="kb-md">' + out.join('') + '</div>';
  }

  function filteredReports() {
    const q = (reportSearch.value || '').trim().toLowerCase();
    const projectOnly = state.reports.filter((r) => r.matchesProject);
    const base = showAllProjects ? state.reports : projectOnly;
    return base.filter((r) => !q || (r.title + ' ' + r.file + ' ' + r.kind).toLowerCase().includes(q));
  }

  function updateTabBadges() {
    const projectOnly = state.reports.filter((r) => r.matchesProject);
    const scopedCount = showAllProjects ? state.reports.length : projectOnly.length;
    const reportBadge = document.getElementById('report-count');
    if (reportBadge) reportBadge.textContent = String(scopedCount).padStart(2, '0');
    const bookBadge = document.getElementById('book-badge');
    if (bookBadge) bookBadge.textContent = (state.hasProductMap || state.hasProductBook) ? '●' : '—';
    const kbBadge = document.getElementById('knowledge-badge');
    if (kbBadge) kbBadge.textContent = String((state.rounds || []).length).padStart(2, '0');
  }

  function renderSidebar() {
    const hasOtherProjects = state.reports.some((r) => !r.matchesProject);
    if (showAllWrap) showAllWrap.classList.toggle('hidden', !hasOtherProjects);
    updateTabBadges();
    const list = filteredReports();
    if (!list.length) {
      activeReport = '';
      if (!showAllProjects && hasOtherProjects) {
        reportList.innerHTML = '<div style="padding:10px 0;color:var(--faint);font-size:12px">No reports for <code>' + esc(state.projectName) + '</code> yet. Toggle <b>All projects</b> above to view reports from other projects.</div>';
      } else {
        reportList.innerHTML = '<div style="padding:10px 0;color:var(--faint);font-size:12px">No HTML reports yet. Run <code>/ptal</code>, <code>/ptal-e2e</code>, or <code>/ptal-design</code>.</div>';
      }
      return;
    }
    if (!activeReport || !list.some((r) => r.file === activeReport)) {
      activeReport = list[0].file;
    }
    reportList.innerHTML = list.map((r) => {
      const when = r.updatedAt.slice(0, 16).replace('T', ' ');
      const active = r.file === activeReport ? ' active' : '';
      return '<button type="button" class="report-item' + active + '" data-file="' + esc(r.file) + '">' +
        '<div class="r-top"><span class="r-title">' + esc(r.title) + '</span><span class="r-kind ' + esc(r.kind) + '">' + esc(r.kind) + '</span></div>' +
        '<div class="r-meta">' + esc(when) + '</div>' +
      '</button>';
    }).join('');
    for (const btn of reportList.querySelectorAll('.report-item')) {
      btn.addEventListener('click', () => {
        activeReport = btn.dataset.file;
        renderSidebar();
        renderPane();
      });
    }
  }

  function setOpenTabUrl(url) {
    if (!openTabBtn) return;
    if (url) {
      openTabBtn.href = url;
      openTabBtn.classList.remove('hidden');
    } else {
      openTabBtn.removeAttribute('href');
      openTabBtn.classList.add('hidden');
    }
  }

  let mountedFrameKey = '';
  let lastBookError = '';
  function renderIframeView(title, url, versionKey, bannerHtml = '') {
    setOpenTabUrl(url);
    const nextKey = url + '|' + (versionKey || '') + '|' + bannerHtml;
    const existing = pane.querySelector('iframe.viewer');
    if (existing && mountedFrameKey === nextKey) return;
    mountedFrameKey = nextKey;
    pane.innerHTML = bannerHtml + '<iframe class="viewer" src="' + esc(url) + '" title="' + esc(title) + '"></iframe>';
    const frame = pane.querySelector('iframe.viewer');
    if (frame) {
      frame.addEventListener('load', () => {
        const theme = document.documentElement.getAttribute('data-theme') || 'light';
        try { frame.contentWindow.postMessage({ type: 'ptal:theme', theme }, '*'); } catch {}
      });
    }
  }

  function renderMissingBook() {
    setOpenTabUrl('');
    const errText = lastBookError || state.productBookError || '';
    pane.innerHTML =
      '<div class="empty-state">' +
        '<h2>No Product Book yet</h2>' +
        '<p>Run <code>/ptal-mind-map</code> in your coding agent to author <code>.ptal/product-book.json</code> and compile <code>.ptal/product-map.html</code>.</p>' +
        (errText ? '<div class="book-error-banner" role="alert">' + esc(errText) + '</div>' : '') +
        '<button type="button" class="primary-btn" id="build-book-btn">Compile now</button>' +
      '</div>';
    document.getElementById('build-book-btn').addEventListener('click', async (e) => {
      e.target.disabled = true;
      e.target.textContent = 'Building…';
      lastBookError = '';
      try {
        const res = await fetch('/api/mind-map/build', { method: 'POST' });
        if (res.ok) {
          await refreshIndex({ silent: true });
        } else {
          try {
            const body = await res.json();
            lastBookError = body?.error || ('Build failed (HTTP ' + res.status + ')');
          } catch {
            lastBookError = 'Build failed (HTTP ' + res.status + ')';
          }
        }
      } catch (err) {
        lastBookError = err?.message || 'Build request failed';
      } finally {
        renderPane();
      }
    });
  }

  function verdictTagClass(v) {
    const s = String(v || '').toLowerCase();
    if (s.startsWith('accept')) return 'v-accept';
    if (s === 'reject') return 'v-reject';
    return 'v-defer';
  }

  function countBullets(md) {
    return String(md || '').split('\\n').filter((l) => /^\\s*[-*]\\s+/.test(l)).length;
  }

  function renderKbFold(id, label, filePath, md, { open = false, emptyNote = 'None recorded yet.', stripEmptyBoilerplate = false } = {}) {
    const bullets = countBullets(md);
    const hasBody = Boolean(String(md || '').trim());
    const bodyHtml = (!hasBody || (stripEmptyBoilerplate && bullets === 0))
      ? '<div class="kb-md"><p style="color:var(--faint)">' + esc(emptyNote) + '</p></div>'
      : renderKbMd(md);
    const countMeta = bullets > 0 ? (bullets + (bullets === 1 ? ' item' : ' items')) : (stripEmptyBoilerplate ? '0 items' : (hasBody ? 'notes' : 'empty'));
    return '<details class="kb-fold" id="' + esc(id) + '"' + (open ? ' open' : '') + '>' +
      '<summary><span class="kb-fold-title">' + esc(label) + '</span><span class="kb-fold-meta"><span>' + esc(countMeta) + '</span><code>' + esc(filePath) + '</code></span></summary>' +
      bodyHtml +
    '</details>';
  }

  function renderKnowledge() {
    mountedFrameKey = '';
    setOpenTabUrl('');
    const k = state.knowledge || {};
    const roundsRows = (state.rounds || []).slice().reverse().map((r) =>
      '<tr><td>' + esc(r.date) + '</td><td><code>' + esc(r.commit) + '</code></td><td>' + esc(r.kind) + '</td><td>' + esc((r.slots || []).join(', ')) + '</td><td>' + esc(r.personas) + '</td><td>' + esc(r.novelty) + '</td><td>' + esc(r.findings) + '</td></tr>'
    ).join('');
    const decRows = (k.decisions || []).map((d) =>
      '<tr><td><code>' + esc(d.id || '') + '</code></td><td><span class="v-tag ' + verdictTagClass(d.verdict) + '">' + esc(d.verdict || '') + '</span></td><td>' + esc(d.fingerprint?.claim || d.rationale || '') + '</td><td style="color:var(--muted)">' + esc(d.decided_by || '') + '</td></tr>'
    ).join('');
    pane.innerHTML =
      '<div class="kb-wrap">' +
        '<div class="kb-hero">' +
          '<div class="eyebrow">Knowledge Base · ' + esc(state.projectName) + '</div>' +
          '<h1>Project Memory</h1>' +
          '<nav class="kb-nav"><a href="#kb-rounds">Rounds</a><a href="#kb-decisions">Decisions</a><a href="#kb-rejections">Rejections</a><a href="#kb-by-design">By-design</a><a href="#kb-journeys">Journeys</a>' + (k.summary ? '<a href="#kb-summary">Summary</a>' : '') + '</nav>' +
        '</div>' +
        '<section class="kb-sec" id="kb-rounds"><div class="kb-sec-head"><h3>01 / Rounds</h3><code>.ptal/rounds.md</code></div>' +
          (roundsRows
            ? '<div class="kb-table-wrap"><table class="kb-table"><thead><tr><th>Date</th><th>Commit</th><th>Kind</th><th>Slots</th><th>Personas</th><th>Novelty &amp; Seeds</th><th>Findings</th></tr></thead><tbody>' + roundsRows + '</tbody></table></div>'
            : '<p style="color:var(--faint)">No rounds recorded yet.</p>') +
        '</section>' +
        '<section class="kb-sec" id="kb-decisions"><div class="kb-sec-head"><h3>02 / Decisions</h3><code>.ptal/decisions.jsonl</code></div>' +
          (decRows
            ? '<div class="kb-table-wrap"><table class="kb-table"><thead><tr><th>ID</th><th>Verdict</th><th>Claim</th><th>By</th></tr></thead><tbody>' + decRows + '</tbody></table></div>'
            : '<p style="color:var(--faint)">No decisions recorded yet.</p>') +
        '</section>' +
        renderKbFold('kb-rejections', '03 / Rejections', '.ptal/rejections.md', k.rejections, { open: countBullets(k.rejections) > 0, emptyNote: 'No rejections recorded yet.', stripEmptyBoilerplate: true }) +
        renderKbFold('kb-by-design', '04 / By-design rules', '.ptal/by-design.md', k.byDesign, { open: false }) +
        renderKbFold('kb-journeys', '05 / Journeys', '.ptal/journeys.md', k.journeys, { open: false }) +
        (k.summary ? renderKbFold('kb-summary', '06 / Product summary', '.ptal/product-summary.md', k.summary, { open: false }) : '') +
      '</div>';
    for (const link of pane.querySelectorAll('.kb-nav a')) {
      link.addEventListener('click', () => {
        const target = document.getElementById((link.getAttribute('href') || '').slice(1));
        if (target && target.tagName === 'DETAILS') target.open = true;
      });
    }
  }

  function renderPane() {
    const showSidebar = activeView === 'reports';
    sidebar.classList.toggle('hidden', !showSidebar);

    for (const btn of document.querySelectorAll('.tab-btn')) {
      btn.classList.toggle('active', btn.dataset.view === activeView);
    }

    if (activeView === 'reports') {
      const list = filteredReports();
      const found = list.find((r) => r.file === activeReport) || list[0];
      if (!found) {
        mountedFrameKey = '';
        setOpenTabUrl('');
        const hasOtherProjects = state.reports.some((r) => !r.matchesProject);
        if (!showAllProjects && hasOtherProjects) {
          pane.innerHTML =
            '<div class="empty-state">' +
              '<h2>No reports for ' + esc(state.projectName) + '</h2>' +
              '<p>Run <code>/ptal</code>, <code>/ptal-e2e</code>, <code>/ptal-design</code>, or <code>/ptal-redesign</code> in this project, or toggle <b>All projects</b> to inspect ' + state.reports.length + ' report(s) from other projects.</p>' +
              '<button type="button" class="primary-btn" id="toggle-all-projects-btn">Show all projects (' + state.reports.length + ')</button>' +
            '</div>';
          const btn = document.getElementById('toggle-all-projects-btn');
          if (btn) {
            btn.addEventListener('click', () => {
              showAllProjects = true;
              if (showAllBox) showAllBox.checked = true;
              renderSidebar();
              renderPane();
            });
          }
          return;
        }
        pane.innerHTML =
          '<div class="empty-state">' +
            '<h2>No reports yet</h2>' +
            '<p>Run <code>/ptal</code>, <code>/ptal-e2e</code>, <code>/ptal-design</code>, or <code>/ptal-redesign</code> to generate interactive HTML reports. They appear here automatically.</p>' +
          '</div>';
        return;
      }
      const crossBanner = !found.matchesProject
        ? '<div class="cross-project-banner" role="status">Cross-project report (' + esc(found.project || 'other project') + '). Rejections from this report will not be written to ' + esc(state.projectName) + '.</div>'
        : '';
      renderIframeView(found.title, found.href, found.mtimeMs, crossBanner);
      return;
    }

    if (activeView === 'book') {
      if (!state.hasProductMap) { mountedFrameKey = ''; return renderMissingBook(); }
      const errBanner = state.productBookError
        ? '<div class="cross-project-banner" role="alert">' + esc(state.productBookError) + '</div>'
        : '';
      renderIframeView(state.projectName + ' — Product Book', '/product-book', state.productMapUpdatedAt, errBanner);
      return;
    }

    renderKnowledge();
  }

  async function refreshIndex({ silent = false } = {}) {
    const btn = document.getElementById('refresh-btn');
    const res = await fetch('/api/index');
    if (res.ok) {
      state = await res.json();
      renderSidebar();
      renderPane();
      if (btn && !silent) {
        btn.textContent = 'Refreshed';
        setTimeout(() => { btn.textContent = 'Refresh'; }, 1400);
      }
    }
  }

  for (const btn of document.querySelectorAll('.tab-btn')) {
    btn.addEventListener('click', () => {
      activeView = btn.dataset.view;
      renderPane();
      if (activeView === 'knowledge') {
        refreshIndex({ silent: true }).catch(() => {});
      }
    });
  }
  window.addEventListener('message', (event) => {
    if (event.origin === window.location.origin && event.data && event.data.type === 'ptal:rejection-saved') {
      refreshIndex({ silent: true }).catch(() => {});
    }
  });
  reportSearch.addEventListener('input', () => { renderSidebar(); renderPane(); });
  showAllBox.addEventListener('change', () => { showAllProjects = showAllBox.checked; renderSidebar(); renderPane(); });
  document.getElementById('refresh-btn').addEventListener('click', () => refreshIndex());

  renderSidebar();
  renderPane();
})();
</script>
</body>
</html>
`;
}

function listenWithFallback(server, preferredPort) {
  return new Promise((resolve, reject) => {
    const tryListen = (port, allowFallback) => {
      const onErr = (err) => {
        if (allowFallback && (err?.code === 'EADDRINUSE' || err?.code === 'EACCES')) {
          tryListen(0, false);
          return;
        }
        reject(err);
      };
      server.once('error', onErr);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', onErr);
        resolve(server.address().port);
      });
    };
    tryListen(preferredPort, preferredPort !== 0);
  });
}

export async function startUiHub({
  projectDir = process.cwd(),
  reportsDir = REPORTS_TMP_DIR,
  port = DEFAULT_UI_PORT,
} = {}) {
  const absDir = path.resolve(projectDir);
  const absReportsDir = path.resolve(reportsDir);
  const absRejections = path.resolve(rejectionsFile(absDir));

  // Lightweight caches so /files/ asset requests never re-scan all reports or re-import config.
  const reportRunDirCache = new Map();
  let cachedWorkDir = null;
  let lastServedReportRunDir = '';

  async function resolveWorkDir() {
    if (cachedWorkDir !== null) return cachedWorkDir;
    const cfgPath = resolveOptionalConfigPath(undefined, absDir);
    if (cfgPath) {
      try {
        const cfg = await loadConfig(cfgPath, absDir);
        cachedWorkDir = cfg?.workDir || '';
        return cachedWorkDir;
      } catch {
        cachedWorkDir = '';
        return '';
      }
    }
    cachedWorkDir = '';
    return '';
  }

  async function resolveLatestRunDirFast() {
    const workDir = await resolveWorkDir();
    if (!workDir) return '';
    const current = path.join(workDir, 'current');
    if (!fs.existsSync(current)) return '';
    try {
      return fs.realpathSync(current);
    } catch {
      return '';
    }
  }

  function readReportRunDir(reportFile) {
    if (!reportFile) return '';
    const candidate = resolveContainedFile(absReportsDir, reportFile);
    if (!candidate) return '';
    try {
      const mtimeMs = fs.statSync(candidate).mtimeMs;
      const hit = reportRunDirCache.get(candidate);
      if (hit && hit.mtimeMs === mtimeMs) return hit.runDir;
      const meta = parseReportMetaTags(readHeadSnippet(candidate));
      const runDir = meta.runDir && fs.existsSync(meta.runDir) ? path.resolve(meta.runDir) : '';
      reportRunDirCache.set(candidate, { mtimeMs, runDir });
      return runDir;
    } catch {
      return '';
    }
  }

  async function resolveRunDirForRequest(req) {
    const referer = String(req.headers.referer || '');
    if (referer) {
      try {
        const refUrl = new URL(referer);
        if (refUrl.pathname.startsWith('/reports/')) {
          const rel = decodeURIComponent(refUrl.pathname.slice('/reports/'.length)).replace(/^\/+/, '');
          const fromReport = readReportRunDir(rel);
          if (fromReport) return fromReport;
        }
      } catch {
        // fall through
      }
    }
    if (lastServedReportRunDir && fs.existsSync(lastServedReportRunDir)) {
      return lastServedReportRunDir;
    }
    return await resolveLatestRunDirFast();
  }

  const server = http.createServer(async (req, res) => {
    try {
      let url;
      try {
        url = new URL(req.url || '/', 'http://127.0.0.1');
      } catch {
        res.writeHead(400);
        res.end('bad request url');
        return;
      }
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const index = await collectHubIndex({ projectDir: absDir, reportsDir: absReportsDir });
        const body = Buffer.from(renderHubShellHtml(index), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }

      if (method === 'GET' && url.pathname === '/api/index') {
        const index = await collectHubIndex({ projectDir: absDir, reportsDir: absReportsDir });
        const body = Buffer.from(JSON.stringify(index, null, 2), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }

      if (method === 'GET' && (url.pathname === '/product-book' || url.pathname === '/mind-map')) {
        const htmlFile = docsPath(absDir, PRODUCT_MAP_FILES.html);
        if (!fs.existsSync(htmlFile)) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Product Book not built yet. Run /ptal-mind-map or npx ptal mind-map.');
          return;
        }
        const body = fs.readFileSync(htmlFile);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }

      if (method === 'GET' && url.pathname.startsWith('/reports/')) {
        let rel = '';
        try {
          rel = decodeURIComponent(url.pathname.slice('/reports/'.length)).replace(/^\/+/, '');
        } catch {
          res.writeHead(400);
          res.end('bad path');
          return;
        }
        const candidate = resolveContainedFile(absReportsDir, rel);
        if (candidate && candidate.endsWith('.html')) {
          const runDirForReport = readReportRunDir(rel);
          if (runDirForReport) lastServedReportRunDir = runDirForReport;
          const body = fs.readFileSync(candidate);
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': body.length,
            'Cache-Control': 'no-store',
          });
          res.end(body);
          return;
        }
        res.writeHead(404);
        res.end('report not found');
        return;
      }

      if (method === 'GET' && url.pathname.startsWith('/files/')) {
        const activeRunDir = await resolveRunDirForRequest(req);
        if (!activeRunDir) {
          res.writeHead(404);
          res.end('no run dir');
          return;
        }
        let rel = '';
        try {
          rel = decodeURIComponent(url.pathname.slice('/files/'.length)).replace(/^\/+/, '');
        } catch {
          res.writeHead(400);
          res.end('bad path');
          return;
        }
        const candidate = resolveContainedFile(activeRunDir, rel);
        if (candidate) {
          const ext = path.extname(candidate).toLowerCase();
          const body = fs.readFileSync(candidate);
          res.writeHead(200, {
            'Content-Type': REPORT_ASSET_MIME[ext] || 'application/octet-stream',
            'Content-Length': body.length,
          });
          res.end(body);
          return;
        }
        res.writeHead(404);
        res.end('not found');
        return;
      }

      if (method === 'POST' && url.pathname === '/api/reject') {
        if (!isAllowedLocalOrigin(req, server.address()?.port)) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'forbidden origin' }));
          return;
        }
        const referer = String(req.headers.referer || '');
        if (referer) {
          try {
            const refUrl = new URL(referer);
            if (refUrl.pathname.startsWith('/reports/')) {
              const rel = decodeURIComponent(refUrl.pathname.slice('/reports/'.length)).replace(/^\/+/, '');
              const idx = await collectHubIndex({ projectDir: absDir, reportsDir: absReportsDir });
              const matched = idx.reports.find((r) => r.file === rel);
              if (matched && !matched.matchesProject) {
                const body = JSON.stringify({
                  ok: false,
                  error: `Refusing to record rejection from cross-project report "${matched.file}" into "${idx.projectName}".`,
                });
                res.writeHead(409, {
                  'Content-Type': 'application/json; charset=utf-8',
                  'Content-Length': Buffer.byteLength(body),
                });
                res.end(body);
                return;
              }
            }
          } catch {
            // ignore malformed referer
          }
        }
        try {
          const raw = (await readBody(req, 1_048_576)).toString('utf8');
          const payload = JSON.parse(raw || '{}');
          const result = recordHumanRejection(absRejections, payload);
          const body = JSON.stringify({ ok: true, ...result });
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(body),
          });
          res.end(body);
        } catch (err) {
          const status = err?.statusCode === 413 ? 413 : 400;
          const body = JSON.stringify({ ok: false, error: err?.message || 'invalid request' });
          res.writeHead(status, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(body),
            ...(status === 413 ? { Connection: 'close' } : {}),
          });
          res.end(body);
        }
        return;
      }

      if (method === 'POST' && url.pathname === '/api/mind-map/build') {
        if (!isAllowedLocalOrigin(req, server.address()?.port)) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'forbidden origin' }));
          return;
        }
        try {
          const written = writeProductMap(absDir);
          const body = JSON.stringify({ ok: true, htmlPath: written.htmlPath, changed: written.changed });
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(body),
          });
          res.end(body);
        } catch (err) {
          const body = JSON.stringify({ ok: false, error: err?.message || 'mind-map build failed' });
          res.writeHead(400, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(body),
          });
          res.end(body);
        }
        return;
      }

      // Serve repo-relative image assets referenced from /product-book (e.g. shots/foo.png)
      if (method === 'GET' && url.pathname.length > 1) {
        let rel = '';
        try {
          rel = decodeURIComponent(url.pathname.slice(1));
        } catch {
          rel = '';
        }
        const candidate = rel ? resolveContainedFile(absDir, rel) : null;
        if (candidate) {
          const ext = path.extname(candidate).toLowerCase();
          if (IMAGE_MIME[ext]) {
            const body = fs.readFileSync(candidate);
            res.writeHead(200, {
              'Content-Type': IMAGE_MIME[ext],
              'Content-Length': body.length,
            });
            res.end(body);
            return;
          }
        }
      }

      res.writeHead(404);
      res.end('not found');
    } catch (err) {
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`internal error: ${err?.message || 'unknown'}`);
      }
    }
  });

  const boundPort = await listenWithFallback(server, port);
  const url = `http://127.0.0.1:${boundPort}/`;
  let pidFile = '';
  try {
    fs.mkdirSync(absReportsDir, { recursive: true });
    pidFile = path.join(absReportsDir, `ui-server-${process.pid}-${boundPort}.json`);
    fs.writeFileSync(
      pidFile,
      JSON.stringify({ pid: process.pid, port: boundPort, url, projectDir: absDir, startedAt: new Date().toISOString() }) + '\n',
      'utf8',
    );
  } catch {
    pidFile = '';
  }

  const cleanup = () => {
    if (pidFile) {
      try {
        fs.rmSync(pidFile, { force: true });
      } catch {
        // ignore
      }
      pidFile = '';
    }
  };
  server.once('close', cleanup);
  const onSignal = () => {
    cleanup();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 250).unref();
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  server.once('close', () => {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
  });

  return { server, port: boundPort, url, pidFile };
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.unref();
  } catch {
    // best effort
  }
}

export async function cmdUi(args = []) {
  if (hasFlag(args, '--help') || hasFlag(args, '-h') || args[0] === 'help') {
    console.log(UI_HELP);
    return { ok: true };
  }
  if (hasFlag(args, '--stop')) {
    const res = stopUiServers();
    console.log(`[ptal] stopped ${res.stopped} ui hub server(s) (pruned ${res.pruned} stale)`);
    return { ok: true, ...res };
  }
  const projectDir = path.resolve(getArg(args, '--dir', process.cwd()));
  const portArg = getArg(args, '--port', '');
  const port = portArg !== '' ? Number(portArg) : DEFAULT_UI_PORT;
  const hub = await startUiHub({ projectDir, port: Number.isFinite(port) ? port : DEFAULT_UI_PORT });
  console.log(`[ptal] ui hub ready: ${hub.url}`);
  console.log(`  Project:   ${projectDir}`);
  console.log(`  Reports:   ${REPORTS_TMP_DIR}`);
  console.log(`  Stop with: npx ptal ui --stop`);
  if (hasFlag(args, '--open')) openBrowser(hub.url);
  return hub;
}
