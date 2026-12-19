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
  EDITORIAL_DARK_TOKENS_CSS,
  EDITORIAL_LIGHT_TOKENS_CSS,
  IMAGE_MIME,
  REPORT_ASSET_MIME,
  buildThemeToggleJs,
  parseReportMetaTags,
} from './ui-shared.mjs';
import { escapeHtml, getArg, hasFlag, isAllowedLocalOrigin, readBody, resolveContainedFile, safeJson } from './utils.mjs';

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
      commit,
      kind,
      slots: slots.split(',').map((s) => s.trim()).filter((s) => s && s !== '-'),
      personas,
      novelty,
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

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function stopUiServers(reportsDir = REPORTS_TMP_DIR) {
  if (!fs.existsSync(reportsDir)) return { stopped: 0, pruned: 0 };
  let stopped = 0;
  let pruned = 0;
  for (const name of fs.readdirSync(reportsDir)) {
    if (!/^ui-server-\d+-\d+\.json$/.test(name)) continue;
    const file = path.join(reportsDir, name);
    let info = null;
    try {
      info = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      fs.rmSync(file, { force: true });
      pruned += 1;
      continue;
    }
    const pid = Number(info?.pid);
    if (pid === process.pid) continue;
    if (!isPidAlive(pid)) {
      fs.rmSync(file, { force: true });
      pruned += 1;
      continue;
    }
    try {
      process.kill(pid, 'SIGTERM');
      stopped += 1;
      fs.rmSync(file, { force: true });
    } catch (err) {
      if (err?.code === 'ESRCH') {
        fs.rmSync(file, { force: true });
        pruned += 1;
      }
    }
  }
  return { stopped, pruned };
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
  if (metaKind === 'design' || metaKind === 'qa') return metaKind;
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

  return {
    projectDir: dir,
    projectName,
    projectSlug,
    targetKind: config?.target?.kind || 'web',
    latestRunDir,
    reportsDir,
    hasProductMap: fs.existsSync(productMapHtml),
    hasProductBook: fs.existsSync(productBookJson),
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
    ${EDITORIAL_DARK_TOKENS_CSS}
  }
  :root[data-theme="light"] {
    ${EDITORIAL_LIGHT_TOKENS_CSS}
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--ink); font: 14px/1.5 var(--body); }
  body { display: grid; grid-template-rows: auto 1fr; overflow: hidden; }
  header.nav {
    display: flex; align-items: center; gap: 14px; flex-wrap: wrap;
    padding: 10px 18px; background: var(--surface); border-bottom: 1px solid var(--border);
  }
  .brand { display: flex; align-items: baseline; gap: 8px; margin-right: 8px; }
  .brand b { font: 500 1.05rem var(--display); letter-spacing: 0.06em; color: var(--gold); }
  .brand span { font-size: 13px; color: var(--muted); font-family: var(--mono); }
  .tabs { display: flex; gap: 6px; flex-wrap: wrap; }
  .tab-btn {
    border: 1px solid var(--border); background: var(--surface2); color: var(--muted);
    padding: 6px 12px; border-radius: 999px; font-size: 12.5px; font-weight: 600; cursor: pointer;
  }
  .tab-btn:hover { color: var(--ink); border-color: var(--gold); }
  .tab-btn.active { background: var(--gold-soft); color: var(--gold); border-color: var(--gold); }
  .nav-right { margin-left: auto; display: flex; gap: 8px; align-items: center; }
  .ghost-btn {
    border: 1px solid var(--border); background: var(--surface2); color: var(--ink);
    padding: 5px 10px; border-radius: 8px; font-size: 12px; cursor: pointer; text-decoration: none;
  }
  .ghost-btn:hover { border-color: var(--gold); }
  .workspace { display: grid; grid-template-columns: 310px minmax(0, 1fr); min-height: 0; height: 100%; }
  .workspace.full { grid-template-columns: minmax(0, 1fr); }
  aside.sidebar {
    background: var(--surface); border-right: 1px solid var(--border);
    display: flex; flex-direction: column; min-height: 0; overflow: hidden;
  }
  .side-head { padding: 12px 14px; border-bottom: 1px solid var(--border); display: grid; gap: 8px; }
  .side-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .side-head h2 { margin: 0; font: 400 1rem var(--display); }
  .side-search {
    width: 100%; padding: 6px 9px; border-radius: 8px; border: 1px solid var(--border);
    background: var(--surface2); color: var(--ink); font-size: 12.5px;
  }
  .side-toggle { font-size: 11.5px; color: var(--muted); display: flex; align-items: center; gap: 6px; cursor: pointer; }
  .report-list { overflow: auto; padding: 8px; display: grid; gap: 6px; align-content: start; }
  .report-item {
    text-align: left; width: 100%; border: 1px solid var(--border); background: var(--surface2);
    color: var(--ink); border-radius: 10px; padding: 9px 10px; cursor: pointer; display: grid; gap: 4px;
  }
  .report-item:hover { border-color: var(--gold); }
  .report-item.active { border-color: var(--gold); background: var(--gold-soft); }
  .report-item .r-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .report-item .r-title { font-weight: 600; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .report-item .r-meta { font-size: 11px; color: var(--muted); font-family: var(--mono); }
  .pill {
    font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em;
    padding: 2px 7px; border-radius: 999px; border: 1px solid var(--border); flex: none;
  }
  .pill.qa { color: var(--green); background: var(--green-soft); border-color: transparent; }
  .pill.design { color: var(--blue); background: var(--blue-soft); border-color: transparent; }
  .pill.book { color: var(--gold); background: var(--gold-soft); border-color: transparent; }
  main.pane { position: relative; min-height: 0; overflow: auto; display: flex; flex-direction: column; }
  .pane-bar {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 8px 14px; background: var(--surface); border-bottom: 1px solid var(--border); font-size: 12.5px;
  }
  .pane-bar code { font-family: var(--mono); font-size: 11.5px; color: var(--muted); }
  iframe.viewer { border: 0; width: 100%; flex: 1; background: var(--bg); }
  .empty-state {
    margin: auto; max-width: 520px; text-align: center; padding: 36px 24px;
    background: var(--surface); border: 1px solid var(--border); border-radius: 16px; display: grid; gap: 12px;
  }
  .empty-state h2 { margin: 0; font: 400 1.5rem var(--display); }
  .empty-state p { margin: 0; color: var(--muted); }
  .primary-btn {
    justify-self: center; border: 1px solid var(--gold); background: var(--gold-soft); color: var(--gold);
    padding: 8px 16px; border-radius: 999px; font-weight: 600; cursor: pointer; font-size: 13px;
  }
  .primary-btn:hover { opacity: 0.9; }
  .kb-wrap { max-width: 1060px; width: 100%; margin: 0 auto; padding: 22px 20px 64px; display: grid; gap: 18px; }
  .kb-card { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 16px 18px; }
  .kb-card h3 { margin: 0 0 10px; font: 400 1.2rem var(--display); }
  .kb-pre {
    margin: 0; padding: 12px; background: var(--surface2); border: 1px solid var(--border);
    border-radius: 10px; font: 12px/1.55 var(--mono); white-space: pre-wrap; word-break: break-word; max-height: 320px; overflow: auto;
  }
  table.kb-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  table.kb-table th, table.kb-table td { padding: 8px 10px; border-top: 1px solid var(--border); text-align: left; vertical-align: top; }
  table.kb-table thead th { border-top: 0; font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); }
  .hidden { display: none !important; }
  @media (max-width: 820px) {
    .workspace { grid-template-columns: 1fr; grid-template-rows: 220px 1fr; }
    aside.sidebar { border-right: 0; border-bottom: 1px solid var(--border); }
  }
</style>
</head>
<body>
  <header class="nav">
    <div class="brand">
      <b>PTAL</b>
      <span id="project-label">${escapeHtml(index.projectName)} (${escapeHtml(index.targetKind)})</span>
    </div>
    <nav class="tabs" aria-label="PTAL views">
      <button type="button" class="tab-btn active" data-view="reports">Reports (<span id="report-count">${index.reports.length}</span>)</button>
      <button type="button" class="tab-btn" data-view="book">Product Book</button>
      <button type="button" class="tab-btn" data-view="mindmap">Mind Map</button>
      <button type="button" class="tab-btn" data-view="knowledge">Knowledge Base</button>
    </nav>
    <div class="nav-right">
      <button type="button" class="ghost-btn" id="refresh-btn">Refresh</button>
      <button type="button" class="ghost-btn" id="theme-btn">Light mode</button>
    </div>
  </header>

  <div class="workspace" id="workspace">
    <aside class="sidebar" id="sidebar">
      <div class="side-head">
        <div class="side-row">
          <h2>Reports browser</h2>
          <span class="pill book" id="match-pill"></span>
        </div>
        <input type="search" class="side-search" id="report-search" placeholder="Filter reports…" aria-label="Filter reports" />
        <label class="side-toggle">
          <input type="checkbox" id="show-all-projects" />
          <span>Show reports from all projects</span>
        </label>
      </div>
      <div class="report-list" id="report-list"></div>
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

  const workspace = document.getElementById('workspace');
  const sidebar = document.getElementById('sidebar');
  const reportList = document.getElementById('report-list');
  const reportSearch = document.getElementById('report-search');
  const showAllBox = document.getElementById('show-all-projects');
  const matchPill = document.getElementById('match-pill');
  const pane = document.getElementById('pane');
  ${buildThemeToggleJs({ storageKey: 'ptal.hub.theme', buttonId: 'theme-btn', defaultTheme: 'dark' })}
  ${CLIENT_ESC_JS}
  const esc = ptalEsc;

  function filteredReports() {
    const q = (reportSearch.value || '').trim().toLowerCase();
    const projectOnly = state.reports.filter((r) => r.matchesProject);
    const base = (showAllProjects || projectOnly.length === 0) ? state.reports : projectOnly;
    return base.filter((r) => !q || (r.title + ' ' + r.file + ' ' + r.kind).toLowerCase().includes(q));
  }

  function renderSidebar() {
    const projectOnly = state.reports.filter((r) => r.matchesProject);
    matchPill.textContent = showAllProjects || projectOnly.length === 0
      ? state.reports.length + ' total'
      : projectOnly.length + ' for repo';
    document.getElementById('report-count').textContent = String(state.reports.length);
    const list = filteredReports();
    if (!list.length) {
      reportList.innerHTML = '<div style="padding:14px;color:var(--muted);font-size:12.5px">No HTML reports yet. Run <code>/ptal</code> or <code>/ptal-design</code> in your agent.</div>';
      return;
    }
    if (!activeReport || !list.some((r) => r.file === activeReport)) {
      activeReport = list[0].file;
    }
    reportList.innerHTML = list.map((r) => {
      const when = r.updatedAt.slice(0, 16).replace('T', ' ');
      const active = r.file === activeReport ? ' active' : '';
      return '<button type="button" class="report-item' + active + '" data-file="' + esc(r.file) + '">' +
        '<div class="r-top"><span class="r-title">' + esc(r.title) + '</span><span class="pill ' + esc(r.kind) + '">' + esc(r.kind) + '</span></div>' +
        '<div class="r-meta">' + esc(when) + ' · ' + Math.max(1, Math.round(r.size / 1024)) + ' KB</div>' +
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

  function renderIframeView(title, url, badge) {
    pane.innerHTML =
      '<div class="pane-bar">' +
        '<div><strong>' + esc(title) + '</strong> ' + (badge ? '<span class="pill book">' + esc(badge) + '</span>' : '') + '</div>' +
        '<a class="ghost-btn" href="' + esc(url) + '" target="_blank" rel="noopener">Open full tab ↗</a>' +
      '</div>' +
      '<iframe class="viewer" src="' + esc(url) + '" title="' + esc(title) + '"></iframe>';
  }

  function renderMissingBook() {
    pane.innerHTML =
      '<div class="empty-state">' +
        '<h2>No Product Book built yet</h2>' +
        '<p>Run <code>/ptal-mind-map</code> in your coding agent to author a rich <code>.ptal/product-book.json</code> and compile <code>.ptal/product-map.html</code>, or generate a baseline map now from existing repo files.</p>' +
        '<button type="button" class="primary-btn" id="build-book-btn">Build baseline map now</button>' +
      '</div>';
    document.getElementById('build-book-btn').addEventListener('click', async (e) => {
      e.target.disabled = true;
      e.target.textContent = 'Building…';
      try {
        const res = await fetch('/api/mind-map/build', { method: 'POST' });
        if (res.ok) await refreshIndex();
      } finally {
        renderPane();
      }
    });
  }

  function renderKnowledge() {
    const k = state.knowledge || {};
    const roundsRows = (state.rounds || []).slice().reverse().map((r) =>
      '<tr><td>' + esc(r.date) + '</td><td><code>' + esc(r.commit) + '</code></td><td>' + esc(r.kind) + '</td><td>' + esc((r.slots || []).join(', ')) + '</td><td>' + esc(r.personas) + '</td><td>' + esc(r.novelty) + '</td><td>' + esc(r.findings) + '</td></tr>'
    ).join('');
    const decRows = (k.decisions || []).map((d) =>
      '<tr><td><code>' + esc(d.id || '') + '</code></td><td>' + esc(d.verdict || '') + '</td><td>' + esc(d.fingerprint?.claim || d.rationale || '') + '</td><td>' + esc(d.decided_by || '') + '</td></tr>'
    ).join('');
    pane.innerHTML =
      '<div class="kb-wrap">' +
        '<div class="kb-card"><h3>Rounds history (.ptal/rounds.md)</h3>' +
          (roundsRows
            ? '<table class="kb-table"><thead><tr><th>Date</th><th>Commit</th><th>Kind</th><th>Slots</th><th>Personas</th><th>Novelty &amp; Seeds</th><th>Findings</th></tr></thead><tbody>' + roundsRows + '</tbody></table>'
            : '<p style="color:var(--muted)">No rounds recorded yet.</p>') +
        '</div>' +
        '<div class="kb-card"><h3>Decisions ledger (.ptal/decisions.jsonl)</h3>' +
          (decRows
            ? '<table class="kb-table"><thead><tr><th>ID</th><th>Verdict</th><th>Claim</th><th>By</th></tr></thead><tbody>' + decRows + '</tbody></table>'
            : '<p style="color:var(--muted)">No decisions recorded yet.</p>') +
        '</div>' +
        '<div class="kb-card"><h3>Rejections baseline (.ptal/rejections.md)</h3><pre class="kb-pre">' + esc(k.rejections || '(none yet)') + '</pre></div>' +
        '<div class="kb-card"><h3>By-design exclusions (.ptal/by-design.md)</h3><pre class="kb-pre">' + esc(k.byDesign || '(none yet)') + '</pre></div>' +
        '<div class="kb-card"><h3>Journeys (.ptal/journeys.md)</h3><pre class="kb-pre">' + esc(k.journeys || '(none yet)') + '</pre></div>' +
        (k.summary ? '<div class="kb-card"><h3>Product summary (.ptal/product-summary.md)</h3><pre class="kb-pre">' + esc(k.summary) + '</pre></div>' : '') +
      '</div>';
  }

  function renderPane() {
    const showSidebar = activeView === 'reports';
    sidebar.classList.toggle('hidden', !showSidebar);
    workspace.classList.toggle('full', !showSidebar);

    for (const btn of document.querySelectorAll('.tab-btn')) {
      btn.classList.toggle('active', btn.dataset.view === activeView);
    }

    if (activeView === 'reports') {
      const list = filteredReports();
      const found = list.find((r) => r.file === activeReport) || list[0];
      if (!found) {
        pane.innerHTML =
          '<div class="empty-state">' +
            '<h2>No reports in this browser yet</h2>' +
            '<p>Run <code>/ptal</code>, <code>/ptal-design</code>, or <code>/ptal-redesign</code> to generate interactive HTML reports. They appear here automatically.</p>' +
          '</div>';
        return;
      }
      renderIframeView(found.title, found.href, found.kind.toUpperCase());
      return;
    }

    if (activeView === 'book') {
      if (!state.hasProductMap) return renderMissingBook();
      renderIframeView(state.projectName + ' — Product Book', '/product-book', state.hasProductBook ? 'Product Book' : 'Auto Map');
      return;
    }

    if (activeView === 'mindmap') {
      if (!state.hasProductMap) return renderMissingBook();
      renderIframeView(state.projectName + ' — Interactive Mind Map', '/product-book#concept', 'Mind Map');
      return;
    }

    renderKnowledge();
  }

  async function refreshIndex() {
    const res = await fetch('/api/index');
    if (res.ok) {
      state = await res.json();
      renderSidebar();
      renderPane();
    }
  }

  for (const btn of document.querySelectorAll('.tab-btn')) {
    btn.addEventListener('click', () => {
      activeView = btn.dataset.view;
      renderPane();
    });
  }
  reportSearch.addEventListener('input', () => { renderSidebar(); renderPane(); });
  showAllBox.addEventListener('change', () => { showAllProjects = showAllBox.checked; renderSidebar(); renderPane(); });
  document.getElementById('refresh-btn').addEventListener('click', refreshIndex);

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
        const raw = (await readBody(req, 1_048_576)).toString('utf8');
        const payload = JSON.parse(raw || '{}');
        const result = recordHumanRejection(absRejections, payload);
        const body = JSON.stringify({ ok: true, ...result });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(body);
        return;
      }

      if (method === 'POST' && url.pathname === '/api/mind-map/build') {
        if (!isAllowedLocalOrigin(req, server.address()?.port)) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'forbidden origin' }));
          return;
        }
        const written = writeProductMap(absDir);
        const body = JSON.stringify({ ok: true, htmlPath: written.htmlPath, changed: written.changed });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(body);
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
