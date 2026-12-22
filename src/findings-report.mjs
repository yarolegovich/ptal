/**
 * Compact, self-contained HTML issue/bug report generator + random-port server.
 *
 * - Accepts flexible JSON/JSONL inputs (no strict ID or schema enforcement).
 * - Compact columns: Severity | Title | What & Why (2 paragraphs) | Fix & Risks | Decision.
 * - Decisions are user-changeable right in the HTML: fix, file issue, reject (or undecided).
 * - Sticky top bar with live counts, filters, search, and "Copy decisions" (LLM-ready Markdown).
 * - Selecting "reject" appends to `.ptal/rejections.md` when served locally (and is also
 *   included in "Copy decisions").
 * - Never overwrites previous reports; defaults to a unique file under `/tmp/ptal-reports/`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { parseFindingsText } from './findings.mjs';
import { recordHumanRejection } from './rejections.mjs';
import {
  IMAGE_MIME,
  REPORT_ASSET_MIME,
  STUDIO_DARK_TOKENS_CSS,
  STUDIO_LIGHT_TOKENS_CSS,
  buildThemeToggleJs,
  buildToastJs,
  renderReportMetaTags,
} from './ui-shared.mjs';
import { escapeHtml, isAllowedLocalOrigin, readBody, resolveContainedFile, safeJson, stopTrackedServers } from './utils.mjs';

const FILE_MIME = REPORT_ASSET_MIME;

function inlineCode(value) {
  return String(value ?? '').split(/(`[^`]+`)/g).map((part) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
    }
    return escapeHtml(part);
  }).join('');
}

function normalizeTraces(raw) {
  const source = raw.traces ?? raw.steps ?? null;
  if (Array.isArray(source) && source.length) {
    if (typeof source[0] === 'string') {
      const steps = source.map((s) => String(s ?? '').trim()).filter(Boolean);
      return steps.length ? [{ label: '', steps }] : [];
    }
    const groups = [];
    for (const entry of source) {
      if (!entry || typeof entry !== 'object') continue;
      const steps = Array.isArray(entry.steps)
        ? entry.steps.map((s) => String(s ?? '').trim()).filter(Boolean)
        : [];
      if (steps.length) groups.push({ label: firstText(entry.label, entry.scenario, entry.title), steps });
    }
    if (groups.length) return groups;
  }
  const repro = Array.isArray(raw.repro)
    ? raw.repro.map((s) => String(s ?? '').trim()).filter(Boolean)
    : typeof raw.repro === 'string' && raw.repro.trim()
      ? [raw.repro.trim()]
      : [];
  return repro.length ? [{ label: '', steps: repro }] : [];
}

function slugify(value) {
  return String(value || 'report')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'report';
}

function firstText(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function mapInitialDecision(raw) {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'fix' || v === 'accept' || v === 'accept-modified' || v === 'accepted') return 'fix';
  if (v === 'file issue' || v === 'file-issue' || v === 'issue' || v === 'deferred') return 'file issue';
  if (v === 'defer-human') return '';
  if (v === 'reject' || v === 'rejected' || v === 'suppressed') return 'reject';
  return '';
}

function collectEvidence(raw) {
  const out = [];
  const push = (val) => {
    if (typeof val === 'string' && val.trim() && !out.includes(val.trim())) out.push(val.trim());
  };
  if (Array.isArray(raw)) {
    for (const item of raw) push(item);
  } else if (raw && typeof raw === 'object') {
    for (const key of ['screenshots', 'transcripts', 'traces', 'netlog_ids', 'log_refs', 'code_refs', 'files', 'links']) {
      if (Array.isArray(raw[key])) raw[key].forEach(push);
    }
  }
  return out;
}

function formatRoleNote(value, kind) {
  if (!value) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object') {
    if (kind === 'advocate') {
      const pos = value.position ? `[${value.position}] ` : '';
      return `${pos}${firstText(value.argument, value.note, value.summary)}`.trim();
    }
    const verdict = value.verdict ? `[${value.verdict}] ` : '';
    return `${verdict}${firstText(value.rationale, value.note, value.summary)}`.trim();
  }
  return '';
}

function normalizeItem(raw, index, runDir) {
  const id = firstText(raw.id) || String(index + 1);
  const severity = firstText(raw.severity, raw.priority, 'P2').toUpperCase();
  const title = firstText(
    raw.title,
    raw.fingerprint?.claim,
    raw.summary,
    raw.note,
    raw.what,
    raw.observed,
    `Finding ${index + 1}`,
  );
  const what = firstText(raw.what, raw.observed, raw.description, raw.note);
  const why = firstText(raw.why, raw.why_it_matters, raw.impact);
  const rawFix = raw.fix ?? raw.suggested_fix ?? raw.proposal ?? raw.recommendation;
  const fixBullets = Array.isArray(rawFix)
    ? rawFix.map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
  const fix = fixBullets.length ? fixBullets.join('; ') : firstText(rawFix);
  const risks = firstText(raw.risks, raw.risk, raw.tradeoffs);
  const decision = mapInitialDecision(firstText(raw.decision, raw.verdict, raw.status));
  const traces = normalizeTraces(raw);
  const caveat = firstText(raw.caveat, raw.note_after_steps);

  const evidenceRefs = collectEvidence(raw.evidence);
  for (const extra of [raw.before, raw.after, raw.mockup]) {
    if (typeof extra === 'string' && extra.trim() && !evidenceRefs.includes(extra.trim())) {
      evidenceRefs.push(extra.trim());
    }
  }
  if (Array.isArray(raw.regressions)) {
    for (const r of raw.regressions) {
      if (typeof r === 'string' && r.trim() && !evidenceRefs.includes(r.trim())) evidenceRefs.push(r.trim());
    }
  }

  const screenshots = [];
  const artifacts = [];
  const refs = [];
  for (const ref of evidenceRefs) {
    const cleanRef = ref.split('?')[0].split('#')[0];
    const ext = path.extname(cleanRef).toLowerCase();
    if (IMAGE_MIME[ext]) {
      let src = '';
      if (runDir) {
        const rel = path.isAbsolute(ref) ? path.relative(path.resolve(runDir), ref) : ref;
        const candidate = resolveContainedFile(runDir, rel);
        if (candidate) {
          const stat = fs.statSync(candidate);
          if (stat.size <= 5 * 1024 * 1024) {
            src = `data:${IMAGE_MIME[ext]};base64,${fs.readFileSync(candidate).toString('base64')}`;
          }
        }
      }
      if (src) screenshots.push({ label: ref, src });
      else refs.push(ref);
    } else if ((cleanRef.endsWith('.transcript.json') || cleanRef.endsWith('.trace.json')) && runDir) {
      const rel = path.isAbsolute(ref) ? path.relative(path.resolve(runDir), ref) : ref;
      const candidate = resolveContainedFile(runDir, rel);
      let loaded = null;
      if (candidate) {
        try {
          if (fs.statSync(candidate).size <= 512 * 1024) {
            loaded = JSON.parse(fs.readFileSync(candidate, 'utf8'));
          }
        } catch {
          loaded = null;
        }
      }
      if (loaded) {
        artifacts.push({
          kind: cleanRef.endsWith('.transcript.json') ? 'transcript' : 'trace',
          label: ref,
          data: loaded,
        });
      } else {
        refs.push(ref);
      }
    } else {
      refs.push(ref);
    }
  }

  const advocate = formatRoleNote(raw.advocate, 'advocate');
  const judge = formatRoleNote(raw.judge, 'judge');
  const screen = firstText(raw.screen, raw.route, raw.fingerprint?.screen);
  const category = firstText(raw.category, raw.tier, raw.kind);

  return {
    index,
    id,
    severity,
    title,
    what,
    why,
    fix,
    fixBullets,
    risks,
    decision,
    comment: firstText(raw.comment, raw.rejection_reason, raw.reason && decision === 'reject' ? raw.reason : ''),
    reason: firstText(raw.rejection_reason, raw.reason && decision === 'reject' ? raw.reason : ''),
    traces,
    caveat,
    repro: traces.length === 1 && !traces[0].label ? traces[0].steps : [],
    screenshots,
    artifacts,
    refs,
    advocate,
    judge,
    screen,
    category,
  };
}

/**
 * Compute a unique output HTML path that never overwrites an existing report.
 * Defaults to `/tmp/ptal-reports/<slug>-<YYYYMMDD-HHMMSS>-<rand4>.html`.
 */
export function uniqueReportPath({ title = 'ptal-report', out = '' } = {}) {
  if (out) {
    let resolved = path.resolve(out);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      resolved = path.join(resolved, 'report.html');
    }
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    if (!fs.existsSync(resolved)) return resolved;
    const rawExt = path.extname(resolved);
    const ext = rawExt || '.html';
    const stem = rawExt ? resolved.slice(0, -rawExt.length) : resolved;
    for (let i = 0; i < 20; i += 1) {
      const rand = crypto.randomBytes(2).toString('hex');
      const candidate = `${stem}-${rand}${ext}`;
      if (!fs.existsSync(candidate)) return candidate;
    }
    return `${stem}-${Date.now()}-${process.pid}${ext}`;
  }
  const baseDir = path.join(os.tmpdir(), 'ptal-reports');
  fs.mkdirSync(baseDir, { recursive: true });
  const slug = slugify(title);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  for (let i = 0; i < 20; i += 1) {
    const rand = crypto.randomBytes(2).toString('hex');
    const candidate = path.join(baseDir, `${slug}-${stamp}-${rand}.html`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(baseDir, `${slug}-${Date.now()}-${process.pid}.html`);
}

export function loadReportInput({ inputFile = '', runDir = '' } = {}) {
  let file = inputFile ? path.resolve(inputFile) : '';
  if (!file && runDir) {
    for (const name of ['report-input.json', 'findings.jsonl', 'findings.json']) {
      const candidate = path.join(path.resolve(runDir), name);
      if (fs.existsSync(candidate)) {
        file = candidate;
        break;
      }
    }
  }
  if (!file || !fs.existsSync(file)) {
    throw new Error(`report input not found${file ? `: ${file}` : ' (pass --input <file> or --run-dir <dir>)'}`);
  }
  const text = fs.readFileSync(file, 'utf8');
  let metaTitle = '';
  let metaNote = '';
  let rawCujs = [];
  let coverageKind = '';
  let rawRechecks = [];
  let rawRoundMeta = null;
  if (text.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed.title === 'string') metaTitle = parsed.title.trim();
      if (typeof parsed.note === 'string') metaNote = parsed.note.trim();
      const cujList = parsed.cujs ?? parsed.journeys ?? parsed.scenarios;
      const areaList = parsed.lenses ?? parsed.areas;
      if (Array.isArray(cujList)) {
        rawCujs = cujList;
        coverageKind = 'cujs';
      } else if (Array.isArray(areaList)) {
        rawCujs = areaList;
        coverageKind = 'areas';
      }
      if (Array.isArray(parsed.rechecks)) rawRechecks = parsed.rechecks;
      if (parsed.roundMeta && typeof parsed.roundMeta === 'object') {
        rawRoundMeta = parsed.roundMeta;
      } else if (typeof parsed.kind === 'string' && parsed.kind.trim()) {
        rawRoundMeta = { kind: parsed.kind.trim() };
      }
    } catch {
      // JSONL
    }
  }
  const rawItems = parseFindingsText(text);
  return { file, rawItems, metaTitle, metaNote, rawCujs, coverageKind, rawRechecks, rawRoundMeta };
}

function normalizeCujs(rawCujs = [], runDir = '') {
  if (!Array.isArray(rawCujs)) return [];
  return rawCujs.map((entry, index) => {
    if (typeof entry === 'string') {
      return { index, id: `cuj-${index + 1}`, title: entry.trim(), slot: '', status: 'tested', checked: true, notes: '', steps: [], shots: [] };
    }
    if (!entry || typeof entry !== 'object') return null;
    const title = firstText(entry.title, entry.name, entry.journey, entry.scenario, entry.id, `CUJ ${index + 1}`);
    const status = firstText(entry.status, entry.result, entry.checked === false ? 'untested' : 'tested').toLowerCase();
    const defaultChecked = entry.checked !== undefined
      ? Boolean(entry.checked)
      : !['untested', 'skipped', 'pending', 'not-run', 'todo'].includes(status);
    const steps = Array.isArray(entry.steps) ? entry.steps.map((s) => String(s ?? '').trim()).filter(Boolean) : [];
    const shotRefs = [
      ...(Array.isArray(entry.shots) ? entry.shots : []),
      ...(Array.isArray(entry.screenshots) ? entry.screenshots : []),
    ];
    const shots = [];
    for (const ref of shotRefs) {
      if (typeof ref !== 'string' || !ref.trim()) continue;
      const ext = path.extname(ref.split('?')[0].split('#')[0]).toLowerCase();
      if (!IMAGE_MIME[ext] || !runDir) continue;
      const rel = path.isAbsolute(ref) ? path.relative(path.resolve(runDir), ref) : ref;
      const candidate = resolveContainedFile(runDir, rel);
      if (candidate && fs.statSync(candidate).size <= 5 * 1024 * 1024) {
        shots.push({ label: ref, src: `data:${IMAGE_MIME[ext]};base64,${fs.readFileSync(candidate).toString('base64')}` });
      }
    }
    return {
      index,
      id: firstText(entry.id) || `cuj-${index + 1}`,
      title,
      slot: firstText(entry.slot, entry.persona),
      status,
      checked: defaultChecked,
      notes: firstText(entry.notes, entry.summary, entry.description),
      steps,
      shots,
    };
  }).filter(Boolean);
}

function severityClass(sev) {
  const s = String(sev || '').toUpperCase();
  if (s === 'P0' || s === 'CRITICAL' || s === 'BLOCKER') return 'sev-p0';
  if (s === 'P1' || s === 'HIGH') return 'sev-p1';
  if (s === 'P2' || s === 'MEDIUM' || s === 'MED') return 'sev-p2';
  return 'sev-low';
}

function renderRefLink(ref, hasRunDir) {
  const safe = escapeHtml(ref);
  if (/^https?:\/\//i.test(ref)) {
    return `<a class="ref-pill" href="${safe}" target="_blank" rel="noopener">${safe} ↗</a>`;
  }
  if (hasRunDir && /\.html(?:$|[?#])/i.test(ref) && !path.isAbsolute(ref) && !ref.includes('..')) {
    return `<a class="ref-pill" href="/files/${encodeURI(ref)}" target="_blank" rel="noopener">${safe} ↗</a>`;
  }
  return `<code class="ref-pill">${safe}</code>`;
}

function renderArtifactCard(art) {
  const d = art.data || {};
  if (art.kind === 'transcript') {
    const cmdStr = Array.isArray(d.command) ? d.command.join(' ') : String(d.command || art.label);
    const exitCode = d.exitCode ?? (Array.isArray(d.results) ? `race(${d.results.length})` : '?');
    const exitCls = exitCode === 0 ? 'ok' : 'bad';
    const parts = [];
    if (d.stdout) parts.push(`<div class="art-sub">stdout</div><pre class="art-pre">${escapeHtml(String(d.stdout).slice(0, 4000))}</pre>`);
    if (d.stderr) parts.push(`<div class="art-sub">stderr</div><pre class="art-pre">${escapeHtml(String(d.stderr).slice(0, 4000))}</pre>`);
    if (Array.isArray(d.results)) {
      parts.push(`<pre class="art-pre">${escapeHtml(JSON.stringify(d.results.map((r) => ({ exitCode: r.exitCode, durationMs: r.durationMs, stderr: r.stderr?.slice(0, 200) })), null, 2))}</pre>`);
    }
    return `<details class="art-card"><summary><span class="art-badge ${exitCls}">exit ${escapeHtml(String(exitCode))}</span> <code>${escapeHtml(cmdStr)}</code> <span class="art-meta">${escapeHtml(art.label)}${d.durationMs != null ? ` · ${d.durationMs}ms` : ''}</span></summary><div class="art-body">${parts.join('') || '<p class="muted">(no output)</p>'}</div></details>`;
  }
  const reqMethod = d.request?.method || d.method || 'HTTP';
  const reqUrl = d.request?.url || d.url || d.path || art.label;
  const status = d.status ?? d.response?.status ?? (d.networkError ? 'ERR' : (Array.isArray(d.results) ? `race(${d.results.length})` : '?'));
  const statusCls = typeof status === 'number' && status >= 200 && status < 400 ? 'ok' : 'bad';
  const faultTag = d.injected ? ` <span class="art-badge warn">fault:${escapeHtml(d.faultReason || 'injected')}</span>` : '';
  const body = d.response?.body || (d.networkError ? d.networkError : '') || (Array.isArray(d.events) ? d.events.join('\n') : '') || (Array.isArray(d.results) ? JSON.stringify(d.results.map((r) => ({ status: r.status, durationMs: r.durationMs, error: r.networkError })), null, 2) : '');
  return `<details class="art-card"><summary><span class="art-badge ${statusCls}">${escapeHtml(String(status))}</span>${faultTag} <code>${escapeHtml(`${reqMethod} ${reqUrl}`)}</code> <span class="art-meta">${escapeHtml(art.label)}${d.durationMs != null ? ` · ${d.durationMs}ms` : ''}</span></summary><div class="art-body">${body ? `<pre class="art-pre">${escapeHtml(String(body).slice(0, 4000))}</pre>` : '<p class="muted">(empty body)</p>'}</div></details>`;
}

export function renderReportHtml({
  title = 'PTAL Report',
  note = '',
  items = [],
  cujs = [],
  coverageKind = '',
  rechecks = [],
  roundMeta = null,
  project = '',
  runDir = '',
  reportId = crypto.randomBytes(6).toString('hex'),
  generatedAt = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
  rejectionsPath = '.ptal/rejections.md',
  hasRunDir = false,
  served = false,
} = {}) {
  const severities = [...new Set(items.map((i) => i.severity))].sort();
  const rowsHtml = items.length === 0
    ? `<tr><td colspan="5" class="empty">No findings in this report.</td></tr>`
    : items.map((item) => {
        const itemTraces = Array.isArray(item.traces) && item.traces.length
          ? item.traces
          : (Array.isArray(item.repro) && item.repro.length ? [{ label: '', steps: item.repro }] : []);
        const itemArtifacts = Array.isArray(item.artifacts) ? item.artifacts : [];
        const hasDetails = Boolean(
          itemTraces.length || item.caveat || item.screenshots.length || itemArtifacts.length || item.refs.length || item.advocate || item.judge,
        );
        const detailBlocks = [];
        for (const trace of itemTraces) {
          const heading = trace.label ? `Steps (${trace.label})` : 'Steps';
          detailBlocks.push(
            `<div class="detail-group"><div class="detail-label">${escapeHtml(heading)}</div><ol class="repro">${trace.steps.map((step) => `<li>${inlineCode(step)}</li>`).join('')}</ol></div>`,
          );
        }
        if (item.caveat) {
          detailBlocks.push(`<p class="trace-caveat">(${inlineCode(item.caveat)})</p>`);
        }
        if (item.screenshots.length) {
          detailBlocks.push(
            `<div class="detail-group"><div class="detail-label">Screenshots</div><div class="shots">${item.screenshots
              .map((s) => `<button type="button" class="shot-btn" data-shot-src="${escapeHtml(s.src)}" data-shot-label="${escapeHtml(s.label)}"><img src="${escapeHtml(s.src)}" alt="${escapeHtml(s.label)}" /><span>${escapeHtml(s.label)}</span></button>`)
              .join('')}</div></div>`,
          );
        }
        if (itemArtifacts.length) {
          detailBlocks.push(
            `<div class="detail-group"><div class="detail-label">Transcripts &amp; Traces</div><div class="art-list">${itemArtifacts.map(renderArtifactCard).join('')}</div></div>`,
          );
        }
        if (item.refs.length) {
          detailBlocks.push(
            `<div class="detail-group"><div class="detail-label">Evidence</div><div class="refs">${item.refs.map((r) => renderRefLink(r, hasRunDir)).join('')}</div></div>`,
          );
        }
        const roleBlocks = [];
        if (item.advocate) {
          roleBlocks.push(
            `<div class="detail-group"><div class="detail-label">Advocate</div><p class="role-note">${inlineCode(item.advocate)}</p></div>`,
          );
        }
        if (item.judge) {
          roleBlocks.push(
            `<div class="detail-group"><div class="detail-label">Judge</div><p class="role-note">${inlineCode(item.judge)}</p></div>`,
          );
        }
        if (roleBlocks.length) {
          const roleNames = [item.advocate ? 'Advocate' : '', item.judge ? 'Judge' : ''].filter(Boolean).join(' · ');
          detailBlocks.push(
            `<details class="role-debate"><summary>Adversarial review (${escapeHtml(roleNames)})</summary><div class="role-debate-body">${roleBlocks.join('')}</div></details>`,
          );
        }

        const totalSteps = itemTraces.reduce((sum, t) => sum + (t.steps?.length || 0), 0);
        const detailHints = [];
        if (totalSteps) detailHints.push(`${totalSteps} step${totalSteps === 1 ? '' : 's'}`);
        if (item.screenshots.length) detailHints.push(`${item.screenshots.length} shot${item.screenshots.length === 1 ? '' : 's'}`);
        if (itemArtifacts.length) detailHints.push(`${itemArtifacts.length} trace${itemArtifacts.length === 1 ? '' : 's'}`);
        if (item.refs.length) detailHints.push(`${item.refs.length} ref${item.refs.length === 1 ? '' : 's'}`);
        if (roleBlocks.length) detailHints.push('review');
        const expandLabel = detailHints.length ? `▸ ${detailHints.join(' · ')}` : '▸ Details';

        const whatWhy = [
          item.what ? `<p class="p-what">${inlineCode(item.what)}</p>` : '',
          item.why ? `<p class="p-why">${inlineCode(item.why)}</p>` : '',
        ].filter(Boolean).join('') || '<p class="muted">—</p>';

        const fixBlock = Array.isArray(item.fixBullets) && item.fixBullets.length
          ? `<ul class="fix-list">${item.fixBullets.map((b) => `<li>${inlineCode(b)}</li>`).join('')}</ul>`
          : (item.fix ? `<p class="p-fix">${inlineCode(item.fix)}</p>` : '');
        const fixRisks = [
          fixBlock,
          item.risks ? `<p class="p-risks"><span class="risk-tag">Risk</span> ${inlineCode(item.risks)}</p>` : '',
        ].filter(Boolean).join('') || '<p class="muted">—</p>';

        const metaTag = [item.id, item.screen, item.category].filter(Boolean).join(' · ');

        return `
        <tr class="finding-row" data-idx="${item.index}" data-sev="${escapeHtml(item.severity)}" data-dec="${escapeHtml(item.decision)}" data-expandable="${hasDetails ? '1' : '0'}">
          <td class="col-sev">
            <span class="sev ${severityClass(item.severity)}">${escapeHtml(item.severity)}</span>
          </td>
          <td class="col-title">
            <div class="title-wrap">
              <div class="title-col">
                <div class="title-text">${escapeHtml(item.title)}</div>
                ${metaTag ? `<div class="meta-line">${escapeHtml(metaTag)}</div>` : ''}
                ${hasDetails ? `<button type="button" class="toggle detail-toggle" data-closed-label="${escapeHtml(expandLabel)}" aria-expanded="false">${escapeHtml(expandLabel)}</button>` : ''}
              </div>
            </div>
          </td>
          <td class="col-what">${whatWhy}</td>
          <td class="col-fix">${fixRisks}</td>
          <td class="col-dec">
            <select class="dec-select" tabindex="-1" aria-hidden="true" data-idx="${item.index}" aria-label="Decision for ${escapeHtml(item.title)}">
              <option value=""${item.decision === '' ? ' selected' : ''}>—</option>
              <option value="fix"${item.decision === 'fix' ? ' selected' : ''}>fix</option>
              <option value="file issue"${item.decision === 'file issue' ? ' selected' : ''}>file issue</option>
              <option value="reject"${item.decision === 'reject' ? ' selected' : ''}>reject</option>
            </select>
            <div class="v-toggles" role="group" aria-label="Decision switches">
              <button type="button" class="v-tog${item.decision === 'fix' ? ' on-fix' : ''}" data-set-dec="fix" aria-pressed="${item.decision === 'fix' ? 'true' : 'false'}">Fix</button>
              <button type="button" class="v-tog${item.decision === 'file issue' ? ' on-issue' : ''}" data-set-dec="file issue" aria-pressed="${item.decision === 'file issue' ? 'true' : 'false'}">Issue</button>
              <button type="button" class="v-tog${item.decision === 'reject' ? ' on-reject' : ''}" data-set-dec="reject" aria-pressed="${item.decision === 'reject' ? 'true' : 'false'}">Reject</button>
            </div>
            <textarea rows="1" class="item-comment" data-idx="${item.index}" placeholder="${item.decision === 'reject' ? 'Reason / comment (optional)…' : 'Add comment…'}" aria-label="Comment for ${escapeHtml(item.title)}">${escapeHtml(item.comment || item.reason || '')}</textarea>
          </td>
        </tr>
        ${hasDetails ? `<tr class="detail-row hidden" data-detail-for="${item.index}"><td colspan="5"><div class="detail-box">${detailBlocks.join('')}</div></td></tr>` : ''}`;
      }).join('\n');

  const isReviewKind = String(roundMeta?.kind || '').trim().toLowerCase() === 'review';
  const isAreas = coverageKind === 'areas' || (!coverageKind && isReviewKind);
  const coverageTitle = isAreas ? 'Areas reviewed' : 'CUJs tested';
  const coverageVerb = isAreas ? 'reviewed' : 'tested';
  const coverageSingular = isAreas ? 'area' : 'journey';
  const coveragePlural = isAreas ? 'areas' : 'journeys';
  const cujList = Array.isArray(cujs) ? cujs : [];
  const renderCujRow = (cuj, idx) => {
    const st = String(cuj.status || coverageVerb).toLowerCase();
    const stCls = st === 'passed' || st === 'ok' || st === 'done' ? 'ok'
      : st === 'failed' || st === 'issue' || st === 'blocked' ? 'bad'
        : st === 'skipped' || st === 'untested' || st === 'pending' ? 'muted'
          : 'info';
    const more = [];
    if (cuj.steps?.length) more.push(`<ol class="cuj-steps">${cuj.steps.map((s) => `<li>${inlineCode(s)}</li>`).join('')}</ol>`);
    if (cuj.shots?.length) {
      more.push(`<div class="shots">${cuj.shots.map((s) => `<button type="button" class="shot-btn" data-shot-src="${escapeHtml(s.src)}" data-shot-label="${escapeHtml(s.label)}"><img src="${escapeHtml(s.src)}" alt="${escapeHtml(s.label)}" /><span>${escapeHtml(path.basename(s.label))}</span></button>`).join('')}</div>`);
    }
    const evParts = [];
    if (cuj.steps?.length) evParts.push(`${cuj.steps.length} step${cuj.steps.length === 1 ? '' : 's'}`);
    if (cuj.shots?.length) evParts.push(`${cuj.shots.length} shot${cuj.shots.length === 1 ? '' : 's'}`);
    const evLabel = evParts.length ? `Evidence · ${evParts.join(' · ')}` : 'Evidence';
    return `<div class="cuj-card${cuj.checked ? ' is-checked' : ''}" data-cuj-idx="${idx}" data-status="${escapeHtml(st)}">
      <div class="cuj-row">
        <input type="checkbox" class="cuj-check" data-cuj-idx="${idx}" aria-label="Mark ${escapeHtml(cuj.title)} ${coverageVerb}"${cuj.checked ? ' checked' : ''} />
        <div class="cuj-body">
          <div class="cuj-top">
            <span class="cuj-title">${escapeHtml(cuj.title)}</span>
            <span class="cuj-pills">
              ${cuj.slot ? `<span class="cuj-pill slot">${escapeHtml(cuj.slot)}</span>` : ''}
              <span class="cuj-pill ${stCls}">${escapeHtml(st)}</span>
            </span>
          </div>
          ${cuj.notes ? `<span class="cuj-notes">${inlineCode(cuj.notes)}</span>` : ''}
        </div>
      </div>
      ${more.length ? `<details class="cuj-more"><summary>${escapeHtml(evLabel)}</summary><div class="cuj-more-body">${more.join('')}</div></details>` : ''}
    </div>`;
  };
  const cujIndexed = cujList.map((cuj, idx) => ({ cuj, idx, st: String(cuj.status || coverageVerb).toLowerCase() }));
  const cujFlagged = cujIndexed.filter((x) => !['passed', 'ok', 'done'].includes(x.st));
  const cujPassed = cujIndexed.filter((x) => ['passed', 'ok', 'done'].includes(x.st));
  const cujHasSplit = cujFlagged.length > 0 && cujPassed.length > 0;
  const cujPanelHtml = cujList.length === 0 ? '' : `
    <section class="cuj-panel" id="cuj-panel" aria-label="${coverageTitle}">
      <div class="cuj-head">
        <div class="cuj-head-left">
          <h2>${coverageTitle}</h2>
          <span class="cuj-counts" id="cuj-counts"></span>
          ${cujHasSplit ? `<span class="cuj-split-meta"><span class="cuj-bad-n">${cujFlagged.length} issue${cujFlagged.length === 1 ? '' : 's'}</span> · ${cujPassed.length} passed</span>` : ''}
          <div class="cuj-bar" aria-hidden="true"><i id="cuj-bar-fill"></i></div>
        </div>
        <button type="button" class="ghost-btn" id="cuj-toggle" aria-expanded="true">Collapse</button>
      </div>
      <div class="cuj-grid" id="cuj-grid">
        ${cujHasSplit
          ? `${cujFlagged.map((x) => renderCujRow(x.cuj, x.idx)).join('\n        ')}
        <details class="cuj-passed"><summary>Show ${cujPassed.length} passed ${cujPassed.length === 1 ? coverageSingular : coveragePlural}</summary><div class="cuj-passed-body">${cujPassed.map((x) => renderCujRow(x.cuj, x.idx)).join('\n        ')}</div></details>`
          : cujIndexed.map((x) => renderCujRow(x.cuj, x.idx)).join('\n        ')}
      </div>
    </section>`;

  const recheckList = Array.isArray(rechecks) ? rechecks : [];
  const recheckPanelHtml = recheckList.length === 0 ? '' : `
    <section class="cuj-panel" id="recheck-panel" aria-label="Open-issue rechecks">
      <div class="cuj-head">
        <div class="cuj-head-left">
          <h2>Open-issue rechecks</h2>
          <span class="cuj-counts">${recheckList.length} issue(s)</span>
        </div>
      </div>
      <div class="cuj-grid">
        ${recheckList.map((rc) => {
          const st = String(rc.status || 'open').toLowerCase();
          const cls = st === 'fixed' ? 'ok' : st === 'still-reproduces' ? 'bad' : 'info';
          const num = rc.number ? `#${rc.number}` : '';
          const titleHtml = rc.url
            ? `<a href="${escapeHtml(rc.url)}" target="_blank" rel="noopener">${escapeHtml(`${num} ${rc.title || ''}`.trim())}</a>`
            : escapeHtml(`${num} ${rc.title || ''}`.trim());
          return `<div class="cuj-card"><div class="cuj-top"><span class="cuj-title">${titleHtml}</span><span class="cuj-pill ${cls}">${escapeHtml(st)}</span></div>${rc.notes ? `<div class="cuj-notes">${inlineCode(rc.notes)}</div>` : ''}</div>`;
        }).join('\n        ')}
      </div>
    </section>`;

  const roundChips = [];
  if (roundMeta?.kind) roundChips.push(`kind: ${roundMeta.kind}`);
  if (roundMeta?.commit) roundChips.push(`commit: ${roundMeta.commit}`);
  if (roundMeta?.scope) roundChips.push(`scope: ${roundMeta.scope}`);
  const lensesText = Array.isArray(roundMeta?.lenses)
    ? roundMeta.lenses.map((l) => String(l ?? '').trim()).filter(Boolean).join(', ')
    : (typeof roundMeta?.lenses === 'string' ? roundMeta.lenses.trim() : '');
  if (lensesText) roundChips.push(`lenses: ${lensesText}`);
  if (roundMeta?.faultSeed) roundChips.push(`fault-seed: ${roundMeta.faultSeed}`);
  if (roundMeta?.chaosSeed) roundChips.push(`chaos-seed: ${roundMeta.chaosSeed}`);
  if (roundMeta?.personasSummary) roundChips.push(`personas: ${roundMeta.personasSummary}`);
  const roundMetaHtml = roundChips.length
    ? `<div class="round-meta-bar">${roundChips.map((c) => `<span class="cuj-pill slot">${escapeHtml(c)}</span>`).join(' ')}</div>`
    : '';

  const clientData = {
    reportId,
    title,
    rejectionsPath,
    served,
    coverageVerb,
    commit: roundMeta?.commit || '',
    rechecks: recheckList.map((rc) => ({
      number: rc.number || null,
      title: rc.title || '',
      status: rc.status || 'open',
      url: rc.url || '',
    })),
    cujs: cujList.map((c, idx) => ({ index: idx, id: c.id || `cuj-${idx + 1}`, title: c.title, checked: Boolean(c.checked) })),
    items: items.map(({ index, id, severity, title: t, fix, decision, comment, reason }) => ({
      index,
      id,
      severity,
      title: t,
      fix,
      decision,
      comment: comment || reason || '',
    })),
  };

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
${renderReportMetaTags({ kind: isReviewKind ? 'review' : 'qa', project, runDir })}
<title>${escapeHtml(title)}</title>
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
  :is(button, a, summary, input, textarea, select):focus-visible { outline: 1.5px solid var(--rule-strong); outline-offset: 2px; }
  .dec-select, .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
  :root.is-embedded #theme-toggle { display: none; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--ink);
    font: 13.5px/1.58 var(--sans);
    -webkit-font-smoothing: antialiased;
  }
  .page { max-width: 1160px; padding: 34px 48px 88px; }
  .topbar {
    padding-bottom: 20px;
    border-bottom: 1px solid var(--rule-strong);
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 16px 24px;
    flex-wrap: wrap;
  }
  .top-title { display: grid; gap: 6px; min-width: 0; }
  .top-eyebrow { font: 500 10.5px/1 var(--mono); letter-spacing: 0.1em; text-transform: uppercase; color: var(--faint); display: flex; flex-wrap: wrap; gap: 6px 12px; }
  .top-title h1 { margin: 0; font: 600 30px/1.08 var(--display); letter-spacing: -0.035em; }
  .note-wrap { margin-top: 8px; max-width: 74ch; }
  .note-banner { margin: 0; color: var(--muted); font-size: 13.5px; line-height: 1.58; }
  .note-banner.is-clamped { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .note-more { margin-top: 4px; background: none; border: 0; padding: 0; font: 500 10.5px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.06em; color: var(--faint); cursor: pointer; }
  .note-more:hover { color: var(--ink); }
  .top-actions { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
  .copy-btn {
    display: inline-flex; align-items: center; gap: 8px;
    font: 600 12px/1 var(--sans); letter-spacing: 0.02em;
    color: var(--accent-ink); background: var(--accent);
    border: 0; border-radius: 0; padding: 9px 15px; cursor: pointer; white-space: nowrap;
  }
  .copy-btn:hover { opacity: 0.86; }
  .copy-btn .copy-n { font: 500 11px/1 var(--mono); opacity: 0.78; }
  .ghost-btn {
    background: transparent; border: 0; border-bottom: 1px solid transparent; color: var(--muted);
    border-radius: 0; padding: 2px 0; font: 500 11px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.06em; cursor: pointer;
  }
  .ghost-btn:hover { color: var(--ink); border-bottom-color: var(--rule-strong); }

  .toolbar {
    position: sticky; top: 0; z-index: 30;
    background: var(--bg);
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 18px;
    padding: 12px 0; border-bottom: 1px solid var(--border);
  }
  .toolbar-left { display: flex; flex-wrap: wrap; align-items: baseline; gap: 10px 18px; }
  .counts { font: 500 11.5px/1 var(--mono); color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
  .controls { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 18px; }
  .f-group { display: inline-flex; align-items: baseline; gap: 12px; }
  .f-group + .f-group { border-left: 1px solid var(--border); padding-left: 16px; }
  .f-btn {
    background: transparent; border: 0; border-bottom: 1.5px solid transparent; padding: 3px 0;
    font: 500 11px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.06em;
    color: var(--faint); cursor: pointer;
  }
  .f-btn:hover { color: var(--ink); }
  .f-btn[aria-pressed="true"] { color: var(--ink); font-weight: 700; border-bottom-color: var(--rule-strong); }
  .controls input[type="search"] {
    font: 400 12.5px/1.3 var(--sans); color: var(--ink); background: transparent;
    border: 0; border-bottom: 1px solid var(--border); border-radius: 0; padding: 4px 2px; width: 150px;
  }
  .controls input::placeholder { color: var(--faint); }
  .controls input:focus { outline: none; border-bottom-color: var(--rule-strong); }

  main { padding-top: 6px; }
  .table-wrap { position: relative; overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; min-width: 780px; }
  thead th {
    text-align: left; font: 500 10px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.1em;
    color: var(--faint); background: transparent;
    border-bottom: 1px solid var(--rule-strong); padding: 12px 14px 10px 0;
  }
  th.col-sev, td.col-sev { width: 54px; }
  th.col-title, td.col-title { width: 24%; }
  th.col-what, td.col-what { width: 31%; border-left: 1px solid var(--border); padding-left: 18px; }
  th.col-fix, td.col-fix { width: 27%; border-left: 1px solid var(--border); padding-left: 18px; }
  th.col-dec, td.col-dec { position: relative; width: 174px; border-left: 1px solid var(--border); padding-left: 18px; padding-right: 0 !important; }
  tbody tr.finding-row td {
    vertical-align: top; padding: 18px 16px 18px 0; border-bottom: 1px solid var(--border);
  }
  tbody tr.finding-row td.col-what,
  tbody tr.finding-row td.col-fix,
  tbody tr.finding-row td.col-dec { padding-left: 18px; }
  tbody tr.finding-row:hover td { background: var(--surface-2); }
  tbody tr.finding-row.is-open td { background: var(--surface-2); border-bottom-color: var(--border); }
  tbody tr.finding-row[data-dec="reject"] { opacity: 0.5; }
  .sev {
    display: inline-block; font: 700 10.5px/1 var(--mono); letter-spacing: 0.05em;
    padding: 3px 6px; border: 1px solid transparent; border-radius: 0;
  }
  .sev-p0 { color: var(--p0-ink); background: var(--p0-bg); border-color: var(--p0-bd); }
  .sev-p1 { color: var(--p1-ink); background: var(--p1-bg); border-color: var(--p1-bd); }
  .sev-p2 { color: var(--p2-ink); background: var(--p2-bg); border-color: var(--p2-bd); }
  .sev-low { color: var(--low-ink); background: var(--low-bg); border-color: var(--low-bd); }
  .title-wrap { display: block; }
  .title-col { display: grid; gap: 4px; }
  .title-text { font-weight: 600; font-size: 14px; letter-spacing: -0.015em; color: var(--ink); word-break: break-word; line-height: 1.38; }
  .meta-line { font: 400 11px/1.3 var(--mono); color: var(--faint); word-break: break-word; }
  .toggle.detail-toggle {
    justify-self: start; margin-top: 4px; background: none; border: 0; border-bottom: 1px solid var(--border-strong);
    padding: 2px 0; font: 500 10.5px/1.2 var(--mono); letter-spacing: 0.04em; color: var(--muted); cursor: pointer;
    text-align: left;
  }
  .toggle.detail-toggle:hover, .finding-row.is-open .toggle.detail-toggle { color: var(--ink); border-bottom-color: var(--rule-strong); }
  tbody tr.finding-row[data-expandable="1"] .col-sev,
  tbody tr.finding-row[data-expandable="1"] .col-title { cursor: pointer; }

  .p-what, .p-why, .p-fix, .p-risks { margin: 0; word-break: break-word; }
  .p-what { color: var(--ink); font-size: 13.5px; }
  .p-why { margin-top: 6px; color: var(--muted); font-size: 13px; }
  .p-fix { color: var(--ink); font-size: 13.5px; }
  .p-risks { margin-top: 7px; color: var(--muted); font-size: 12.5px; }
  .risk-tag { font: 600 10px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.08em; color: var(--faint); margin-right: 4px; }
  .muted { margin: 0; color: var(--faint); }

  /* Keep collapsed rows crisp & scannable; reveal full prose when expanded */
  tr.finding-row:not(.is-open) .p-why { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  tr.finding-row:not(.is-open) .p-risks { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }

  /* Vignelli underlined text decision toggles */
  .v-toggles { display: flex; gap: 12px; align-items: center; margin-bottom: 10px; }
  .v-tog {
    background: none; border: 0; border-bottom: 1.5px solid transparent; padding: 0 0 3px;
    font: 500 10.5px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.06em;
    color: var(--faint); cursor: pointer;
  }
  .v-tog:hover { color: var(--ink); }
  .v-tog.on-fix { color: var(--ink); font-weight: 700; border-bottom-color: var(--ink); }
  .v-tog.on-issue { color: var(--info); font-weight: 700; border-bottom-color: var(--info); }
  .v-tog.on-reject { color: var(--signal); font-weight: 700; border-bottom-color: var(--signal); }

  .item-comment {
    display: block; width: 100%; font: inherit; font-size: 12px; line-height: 1.4;
    padding: 3px 0; border-radius: 0; border: 0; border-bottom: 1px solid var(--border);
    background: transparent; color: var(--ink); resize: vertical; min-height: 24px; max-height: 120px;
  }
  .item-comment::placeholder { color: var(--faint); }
  .item-comment:focus { outline: none; border-bottom-color: var(--rule-strong); }

  .detail-row td { padding: 0 18px 22px 46px; border-bottom: 1px solid var(--border-strong); background: var(--surface-2); }
  .detail-box { display: flex; flex-direction: column; gap: 14px; padding: 14px 0 4px 18px; border-left: 2px solid var(--rule-strong); }
  .detail-label { font: 500 10px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.1em; color: var(--faint); margin-bottom: 5px; }
  .detail-box code, .p-what code, .p-why code, .p-fix code, .p-risks code, .fix-list code, .cuj-notes code, .repro code {
    font-family: var(--mono); font-size: 0.92em; letter-spacing: -0.01em;
    padding: 0; background: transparent; color: inherit;
  }
  .fix-list { margin: 0; padding-left: 16px; display: grid; gap: 5px; font-size: 13.5px; color: var(--ink); }
  .fix-list li { overflow-wrap: anywhere; }
  .trace-caveat { margin: 0; font-size: 12px; font-style: italic; color: var(--muted); }
  .refs { display: flex; flex-wrap: wrap; gap: 6px 14px; }
  .ref-pill { font-family: var(--mono); font-size: 11.5px; padding: 0; color: var(--muted); text-decoration: none; }
  code.ref-pill { background: transparent; color: var(--muted); }
  a.ref-pill { border-bottom: 1px solid var(--border-strong); color: var(--ink); padding: 1px 0; }
  a.ref-pill:hover { border-bottom-color: var(--rule-strong); }
  .role-debate { border-top: 1px solid var(--border); padding-top: 10px; }
  .role-debate summary { cursor: pointer; font: 500 10.5px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.08em; color: var(--faint); }
  .role-debate summary:hover { color: var(--ink); }
  .role-debate-body { margin-top: 10px; display: grid; gap: 10px; padding-left: 14px; border-left: 1px solid var(--border-strong); }
  .shots { display: flex; flex-wrap: wrap; gap: 10px; }
  .shot-btn {
    background: var(--bg); border: 1px solid var(--border); border-radius: 0; padding: 4px;
    cursor: pointer; text-align: left; color: var(--muted); font: 400 10.5px/1.2 var(--mono); max-width: 180px;
  }
  .shot-btn img { display: block; max-width: 170px; max-height: 110px; margin-bottom: 4px; }
  .shot-btn span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .repro { margin: 0; padding-left: 18px; font-size: 13px; color: var(--muted); display: grid; gap: 5px; }
  .role-note { margin: 0; font-size: 12.5px; color: var(--muted); white-space: pre-wrap; line-height: 1.55; }
  .empty { text-align: center; padding: 36px; color: var(--faint); }
  .hidden { display: none !important; }
  .toast {
    position: fixed; right: 20px; bottom: 20px; z-index: 50;
    background: var(--accent); color: var(--accent-ink); padding: 9px 14px; border-radius: 0; font: 600 12px/1 var(--sans);
  }
  .modal-bg {
    position: fixed; inset: 0; z-index: 60; background: rgba(0,0,0,0.65);
    display: flex; align-items: center; justify-content: center; padding: 20px;
  }
  .modal-card {
    background: var(--bg); border: 1px solid var(--border-strong); border-radius: 0;
    padding: 18px; max-width: 680px; width: 100%; max-height: 90vh;
    display: flex; flex-direction: column; gap: 12px;
  }
  .modal-card textarea {
    width: 100%; height: 300px; font-family: var(--mono); font-size: 12px;
    background: var(--surface-2); color: var(--ink); border: 1px solid var(--border); border-radius: 0; padding: 10px;
  }
  .modal-card img { max-width: 100%; max-height: 78vh; object-fit: contain; }
  .modal-head { display: flex; justify-content: space-between; align-items: center; font-weight: 600; font-size: 13px; }
  .modal-close { background: none; border: 1px solid var(--border-strong); color: var(--ink); border-radius: 0; padding: 4px 10px; cursor: pointer; font: 500 11px/1 var(--mono); text-transform: uppercase; }

  /* Vignelli whisper-quiet hairline CUJ ledger */
  .cuj-panel { margin-top: 48px; }
  .cuj-head {
    display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap;
    padding-bottom: 10px; border-bottom: 1px solid var(--rule-strong);
  }
  .cuj-head-left { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; }
  .cuj-head h2 { margin: 0; font: 500 10.5px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.1em; color: var(--faint); }
  .cuj-counts { font: 500 11.5px/1 var(--mono); color: var(--ink); font-variant-numeric: tabular-nums; }
  .cuj-split-meta { font: 400 11px/1 var(--mono); color: var(--faint); }
  .cuj-bad-n { color: var(--signal); font-weight: 600; }
  .cuj-bar { width: 64px; height: 2px; background: var(--border); overflow: hidden; align-self: center; }
  .cuj-bar > i { display: block; height: 100%; background: var(--ink); width: 0%; transition: width 160ms; }
  .cuj-grid { display: grid; gap: 0; }
  .cuj-card { padding: 12px 0; border-bottom: 1px solid var(--border); min-width: 0; }
  .cuj-row { display: grid; grid-template-columns: 16px minmax(0, 1fr); gap: 10px; align-items: baseline; }
  .cuj-check { margin: 0; accent-color: var(--ink); cursor: pointer; align-self: start; margin-top: 3px; }
  .cuj-body { display: grid; grid-template-columns: 62px minmax(180px, 1fr) minmax(200px, 1.35fr) 64px; gap: 8px 16px; align-items: baseline; min-width: 0; }
  .cuj-top { display: contents; }
  #recheck-panel .cuj-top { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  #recheck-panel .cuj-notes { margin-top: 6px; border-left: 0; padding-left: 0; }
  .cuj-title { font-weight: 500; font-size: 13px; color: var(--ink); min-width: 0; line-height: 1.4; grid-column: 2; }
  .cuj-pills { display: contents; }
  .cuj-pill { font: 600 10px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.08em; }
  .cuj-pill.ok { color: var(--faint); grid-column: 1; grid-row: 1; }
  .cuj-pill.bad { color: var(--signal); grid-column: 1; grid-row: 1; }
  .cuj-pill.info { color: var(--info); grid-column: 1; grid-row: 1; }
  .cuj-pill.muted { color: var(--faint); grid-column: 1; grid-row: 1; }
  .cuj-pill.slot { color: var(--faint); font-weight: 400; grid-column: 4; grid-row: 1; justify-self: end; border-left: 1px solid var(--border); padding-left: 12px; width: 100%; text-align: right; }
  .cuj-notes { font-size: 12.5px; color: var(--muted); line-height: 1.48; grid-column: 3; grid-row: 1; border-left: 1px solid var(--border); padding-left: 16px; }
  .cuj-more { margin: 6px 0 0 104px; }
  .cuj-more summary { cursor: pointer; font: 500 10.5px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.06em; color: var(--faint); }
  .cuj-more summary:hover { color: var(--ink); }
  .cuj-more-body { margin-top: 8px; display: flex; flex-direction: column; gap: 8px; padding-left: 12px; border-left: 1px solid var(--border-strong); }
  .cuj-steps { margin: 0; padding-left: 16px; font-size: 12px; color: var(--muted); display: grid; gap: 3px; }
  .cuj-passed { padding-top: 12px; }
  .cuj-passed > summary { cursor: pointer; font: 500 11px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.06em; color: var(--faint); padding: 4px 0; }
  .cuj-passed > summary:hover { color: var(--ink); }
  .cuj-passed-body { margin-top: 4px; }
  .art-list { display: grid; gap: 6px; }
  .art-card { background: var(--bg); border: 1px solid var(--border); padding: 7px 10px; }
  .art-card summary { cursor: pointer; font-size: 12px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .art-badge { font: 600 10px/1 var(--mono); text-transform: uppercase; }
  .art-badge.ok { color: var(--ok); }
  .art-badge.bad { color: var(--signal); }
  .art-badge.warn { color: var(--signal); }
  .art-meta { font: 400 11px/1 var(--mono); color: var(--faint); margin-left: auto; }
  .art-body { margin-top: 8px; }
  .art-sub { font: 500 10px/1 var(--mono); text-transform: uppercase; letter-spacing: 0.08em; color: var(--faint); margin: 4px 0 3px; }
  .art-pre { margin: 0; padding: 10px; background: var(--surface-2); border: 1px solid var(--border); font: 11.5px/1.48 var(--mono); overflow-x: auto; max-height: 280px; white-space: pre-wrap; word-break: break-word; }
  @media (max-width: 820px) {
    .page { padding: 24px 18px 64px; }
    .cuj-body { grid-template-columns: 56px 1fr; }
    .cuj-notes { grid-column: 1 / -1; grid-row: auto; border-left: 0; padding-left: 0; }
    .cuj-pill.slot { grid-column: 2; grid-row: auto; justify-self: start; border-left: 0; padding-left: 0; text-align: left; }
    .cuj-more { margin-left: 26px; }
  }
</style>
</head>
<body>
  <div class="page">
  <header class="topbar">
    <div class="top-title">
      <div class="top-eyebrow">
        <span>${escapeHtml(generatedAt)}</span>
        ${roundChips.map((c) => `<span>· ${escapeHtml(c)}</span>`).join('')}
      </div>
      <h1>${escapeHtml(title)}</h1>
      ${note ? `<div class="note-wrap"><p class="note-banner${note.length > 150 ? ' is-clamped' : ''}" id="note-banner">${escapeHtml(note)}</p>${note.length > 150 ? '<button type="button" class="note-more" id="note-more">More ▾</button>' : ''}</div>` : ''}
    </div>
    <div class="top-actions">
      <button type="button" class="ghost-btn" id="theme-toggle" aria-pressed="false">Dark</button>
    </div>
  </header>

  <div class="toolbar">
    <div class="toolbar-left">
      <span class="counts" id="counts"></span>
      ${items.some((i) => i.traces?.length || i.repro?.length || i.caveat || i.screenshots?.length || i.artifacts?.length || i.refs?.length || i.advocate || i.judge) ? '<button type="button" class="ghost-btn" id="expand-all-btn">Expand all</button>' : ''}
    </div>
    <div class="controls">
      <select id="filter-sev" class="sr-only" tabindex="-1" aria-hidden="true" aria-label="Filter by severity">
        <option value="">All severities</option>
        ${severities.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('')}
      </select>
      <select id="filter-dec" class="sr-only" tabindex="-1" aria-hidden="true" aria-label="Filter by decision">
        <option value="">All decisions</option>
        <option value="__open">Undecided</option>
        <option value="fix">fix</option>
        <option value="file issue">file issue</option>
        <option value="reject">reject</option>
      </select>
      ${severities.length > 1 ? `<div class="f-group" role="group" aria-label="Filter by severity"><button type="button" class="f-btn" data-f-sev="" aria-pressed="true">All</button>${severities.map((s) => `<button type="button" class="f-btn" data-f-sev="${escapeHtml(s)}" aria-pressed="false">${escapeHtml(s)}</button>`).join('')}</div>` : ''}
      <div class="f-group" role="group" aria-label="Filter by decision">
        <button type="button" class="f-btn" data-f-dec="" aria-pressed="true">All</button>
        <button type="button" class="f-btn" data-f-dec="fix" aria-pressed="false">Fix</button>
        <button type="button" class="f-btn" data-f-dec="file issue" aria-pressed="false">Issue</button>
        <button type="button" class="f-btn" data-f-dec="reject" aria-pressed="false">Reject</button>
        <button type="button" class="f-btn" data-f-dec="__open" aria-pressed="false">Open</button>
      </div>
      <input type="search" id="search" placeholder="Search…" aria-label="Search findings" />
      <button type="button" class="copy-btn" id="copy-decisions"><span class="copy-lbl">Copy decisions</span><span class="copy-n" id="copy-count"></span> →</button>
    </div>
  </div>

  <main>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th class="col-sev">Sev</th>
            <th class="col-title">Title</th>
            <th class="col-what">What &amp; Why</th>
            <th class="col-fix">Fix &amp; Risks</th>
            <th class="col-dec">Decision &amp; Comment</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
          <tr id="filter-empty" class="hidden"><td colspan="5" class="empty">No findings match the current filters.</td></tr>
        </tbody>
      </table>
    </div>
    ${recheckPanelHtml}
    ${cujPanelHtml}
  </main>
  </div>

  <div id="toast" class="toast hidden" role="status"></div>

  <div id="copy-modal" class="modal-bg hidden" role="dialog" aria-modal="true">
    <div class="modal-card">
      <div class="modal-head"><span>Copy decisions for your LLM</span><button type="button" class="modal-close" data-close="copy-modal">Close</button></div>
      <textarea id="copy-text" readonly></textarea>
    </div>
  </div>

  <div id="lightbox" class="modal-bg hidden" role="dialog" aria-modal="true">
    <div class="modal-card" style="max-width:92vw">
      <div class="modal-head"><span id="lb-label"></span><button type="button" class="modal-close" data-close="lightbox">Close</button></div>
      <img id="lb-img" alt="" />
    </div>
  </div>

<script id="ptal-report-data" type="application/json">${safeJson(clientData)}</script>
<script>
(() => {
  if (window.self !== window.top) document.documentElement.classList.add('is-embedded');
  const data = JSON.parse(document.getElementById('ptal-report-data').textContent);
  const storageKey = 'ptal.decisions.' + data.reportId;
  const cujStorageKey = 'ptal.cujs.' + data.reportId;
  ${buildThemeToggleJs({ storageKey: 'ptal.theme', buttonId: 'theme-toggle', preferSystem: true, useAriaPressed: true })}

  // CUJ coverage clicker UI
  const savedCujs = (() => {
    try { return JSON.parse(localStorage.getItem(cujStorageKey) || '{}'); } catch { return {}; }
  })();
  const cujCountsEl = document.getElementById('cuj-counts');
  const cujBarFill = document.getElementById('cuj-bar-fill');
  const updateCujCounts = () => {
    if (!cujCountsEl || !Array.isArray(data.cujs)) return;
    const total = data.cujs.length;
    const done = data.cujs.filter((c) => c.checked).length;
    cujCountsEl.textContent = done + ' / ' + total + ' ' + (data.coverageVerb || 'tested');
    if (cujBarFill) cujBarFill.style.width = (total ? Math.round((done / total) * 100) : 0) + '%';
  };
  const persistCujs = () => {
    const out = {};
    for (const c of (data.cujs || [])) out[c.id] = Boolean(c.checked);
    try { localStorage.setItem(cujStorageKey, JSON.stringify(out)); } catch {}
  };
  for (const chk of document.querySelectorAll('.cuj-check')) {
    const idx = Number(chk.dataset.cujIdx);
    const cuj = (data.cujs || [])[idx];
    if (!cuj) continue;
    if (typeof savedCujs[cuj.id] === 'boolean') cuj.checked = savedCujs[cuj.id];
    chk.checked = cuj.checked;
    const card = chk.closest('.cuj-card');
    if (card) card.classList.toggle('is-checked', cuj.checked);
    chk.addEventListener('change', () => {
      cuj.checked = chk.checked;
      if (card) card.classList.toggle('is-checked', cuj.checked);
      persistCujs();
      updateCujCounts();
    });
  }
  const cujToggle = document.getElementById('cuj-toggle');
  const cujGrid = document.getElementById('cuj-grid');
  if (cujToggle && cujGrid) {
    cujToggle.addEventListener('click', () => {
      const hidden = cujGrid.classList.toggle('hidden');
      cujToggle.setAttribute('aria-expanded', String(!hidden));
      cujToggle.textContent = hidden ? 'Expand' : 'Collapse';
    });
  }
  updateCujCounts();
  const saved = (() => {
    try { return JSON.parse(localStorage.getItem(storageKey) || '{}'); } catch { return {}; }
  })();

  for (const item of data.items) {
    if (saved[item.index]) {
      item.decision = saved[item.index].decision ?? item.decision;
      item.comment = saved[item.index].comment ?? saved[item.index].reason ?? item.comment;
    }
  }

  ${buildToastJs({ toastId: 'toast', mode: 'class', durationMs: 2400 })}

  function persistLocal() {
    const out = {};
    for (const item of data.items) out[item.index] = { decision: item.decision, comment: item.comment };
    try { localStorage.setItem(storageKey, JSON.stringify(out)); } catch {}
  }

  async function logRejection(item) {
    const isHttp = window.location.protocol === 'http:' || window.location.protocol === 'https:';
    if (!isHttp || typeof fetch !== 'function') return;
    try {
      const res = await fetch('/api/reject', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: item.title, severity: item.severity, reason: item.comment }),
      });
      if (res.ok) {
        showToast('Saved rejection to ' + data.rejectionsPath);
        if (window.parent && window.parent !== window) {
          try { window.parent.postMessage({ type: 'ptal:rejection-saved' }, window.location.origin); } catch {}
        }
      }
    } catch {}
  }

  function updateCounts() {
    let fix = 0, issue = 0, reject = 0, open = 0, commented = 0;
    for (const item of data.items) {
      if (item.decision === 'fix') fix++;
      else if (item.decision === 'file issue') issue++;
      else if (item.decision === 'reject') reject++;
      else open++;
      if ((item.comment || '').trim()) commented++;
    }
    const parts = [];
    if (fix) parts.push(fix + ' fix');
    if (issue) parts.push(issue + ' file issue');
    if (reject) parts.push(reject + ' reject');
    if (open) parts.push(open + ' undecided');
    if (commented) parts.push(commented + ' commented');
    document.getElementById('counts').textContent = parts.join(' · ') || '0 findings';
    const copyCountEl = document.getElementById('copy-count');
    const decided = fix + issue + reject;
    if (copyCountEl) copyCountEl.textContent = decided ? String(decided) : '';
  }

  function applyFilters() {
    const sev = document.getElementById('filter-sev').value;
    const dec = document.getElementById('filter-dec').value;
    const q = document.getElementById('search').value.trim().toLowerCase();
    let visible = 0;
    const rows = Array.from(document.querySelectorAll('tr.finding-row'));
    for (const row of rows) {
      const rSev = row.dataset.sev;
      const rDec = row.dataset.dec;
      const detail = document.querySelector('tr.detail-row[data-detail-for="' + row.dataset.idx + '"]');
      const text = (row.textContent + ' ' + (detail ? detail.textContent : '')).toLowerCase();
      const show = (!sev || rSev === sev)
        && (!dec || (dec === '__open' ? rDec === '' : rDec === dec))
        && (!q || text.includes(q));
      row.classList.toggle('hidden', !show);
      if (show) visible += 1;
      if (detail && !show) { detail.classList.add('hidden'); row.classList.remove('is-open'); }
    }
    const emptyRow = document.getElementById('filter-empty');
    if (emptyRow) emptyRow.classList.toggle('hidden', !(rows.length > 0 && visible === 0));
  }

  function setRowExpanded(row, open) {
    const idx = row.dataset.idx;
    const detail = document.querySelector('tr.detail-row[data-detail-for="' + idx + '"]');
    const btn = row.querySelector('.detail-toggle');
    if (!detail) return;
    detail.classList.toggle('hidden', !open);
    row.classList.toggle('is-open', open);
    if (btn) {
      btn.textContent = open ? '▾ Hide details' : (btn.dataset.closedLabel || '▸ Details');
      btn.setAttribute('aria-expanded', String(open));
    }
  }

  const noteMoreBtn = document.getElementById('note-more');
  const noteEl = document.getElementById('note-banner');
  if (noteMoreBtn && noteEl) {
    noteMoreBtn.addEventListener('click', () => {
      const clamped = noteEl.classList.toggle('is-clamped');
      noteMoreBtn.textContent = clamped ? 'More ▾' : 'Less ▴';
    });
  }

  for (const row of document.querySelectorAll('tr.finding-row')) {
    const idx = Number(row.dataset.idx);
    const item = data.items[idx];
    const sel = row.querySelector('.dec-select');
    const commentInput = row.querySelector('.item-comment');
    const updateToggles = () => {
      for (const b of row.querySelectorAll('.v-tog')) {
        const v = b.dataset.setDec;
        const on = item.decision === v;
        b.setAttribute('aria-pressed', String(on));
        b.classList.toggle('on-fix', on && v === 'fix');
        b.classList.toggle('on-issue', on && v === 'file issue');
        b.classList.toggle('on-reject', on && v === 'reject');
      }
    };
    sel.value = item.decision;
    row.dataset.dec = item.decision;
    updateToggles();
    commentInput.value = item.comment || '';
    const autoSize = () => {
      commentInput.style.height = 'auto';
      commentInput.style.height = Math.min(Math.max(commentInput.scrollHeight, 24), 120) + 'px';
    };
    const updatePlaceholder = () => {
      commentInput.placeholder = item.decision === 'reject'
        ? 'Reason / comment (optional)…'
        : 'Add comment…';
    };
    updatePlaceholder();
    autoSize();

    const applyDecision = (nextVal) => {
      item.decision = nextVal;
      sel.value = nextVal;
      row.dataset.dec = nextVal;
      updateToggles();
      updatePlaceholder();
      persistLocal();
      updateCounts();
      applyFilters();
      if (item.decision === 'reject') {
        logRejection(item);
        commentInput.focus();
      }
    };
    sel.addEventListener('change', () => applyDecision(sel.value));
    for (const b of row.querySelectorAll('.v-tog')) {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        const target = b.dataset.setDec;
        applyDecision(item.decision === target ? '' : target);
      });
    }

    const saveComment = (shouldLog) => {
      item.comment = commentInput.value.trim();
      persistLocal();
      updateCounts();
      if (shouldLog && item.decision === 'reject' && item.comment) logRejection(item);
    };
    commentInput.addEventListener('input', () => {
      autoSize();
      saveComment(false);
    });
    commentInput.addEventListener('blur', () => saveComment(true));
    commentInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveComment(true); commentInput.blur(); }
    });

    const toggleBtn = row.querySelector('.detail-toggle');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        setRowExpanded(row, !row.classList.contains('is-open'));
      });
    }
    if (row.dataset.expandable === '1') {
      let downX = 0, downY = 0, dragged = false;
      row.addEventListener('pointerdown', (e) => {
        downX = e.clientX;
        downY = e.clientY;
        dragged = false;
      });
      row.addEventListener('pointermove', (e) => {
        if (Math.hypot(e.clientX - downX, e.clientY - downY) > 4) dragged = true;
      });
      row.addEventListener('click', (e) => {
        if (e.target.closest('select, input, textarea, a, button, .v-tog')) return;
        if (dragged) return;
        const sel = window.getSelection ? window.getSelection() : null;
        if (sel && sel.type === 'Range' && sel.toString().trim()) return;
        setRowExpanded(row, !row.classList.contains('is-open'));
      });
    }
  }

  const expandAllBtn = document.getElementById('expand-all-btn');
  if (expandAllBtn) {
    let allOpen = false;
    expandAllBtn.addEventListener('click', () => {
      allOpen = !allOpen;
      for (const row of document.querySelectorAll('tr.finding-row[data-expandable="1"]:not(.hidden)')) {
        setRowExpanded(row, allOpen);
      }
      expandAllBtn.textContent = allOpen ? 'Collapse all' : 'Expand all';
    });
  }

  for (const btn of document.querySelectorAll('[data-f-sev]')) {
    btn.addEventListener('click', () => {
      const val = btn.dataset.fSev;
      document.getElementById('filter-sev').value = val;
      for (const b of document.querySelectorAll('[data-f-sev]')) b.setAttribute('aria-pressed', String(b === btn));
      applyFilters();
    });
  }
  for (const btn of document.querySelectorAll('[data-f-dec]')) {
    btn.addEventListener('click', () => {
      const val = btn.dataset.fDec;
      document.getElementById('filter-dec').value = val;
      for (const b of document.querySelectorAll('[data-f-dec]')) b.setAttribute('aria-pressed', String(b === btn));
      applyFilters();
    });
  }
  document.getElementById('filter-sev').addEventListener('change', applyFilters);
  document.getElementById('filter-dec').addEventListener('change', applyFilters);
  document.getElementById('search').addEventListener('input', applyFilters);

  function formatDecisionsMarkdown() {
    const groups = { fix: [], 'file issue': [], reject: [], commented: [] };
    for (const item of data.items) {
      if (groups[item.decision]) groups[item.decision].push(item);
      else if ((item.comment || '').trim()) groups.commented.push(item);
    }
    const lines = ['PTAL decisions — ' + data.title, ''];
    const fmt = (item) => {
      const id = item.id ? ' (' + item.id + ')' : '';
      return '- [' + item.severity + '] ' + item.title + id;
    };
    const pushComment = (item, label) => {
      const text = (item.comment || '').trim();
      if (text) lines.push('  - ' + label + ': ' + text.replace(/\\s*\\n\\s*/g, ' '));
    };
    if (groups.fix.length) {
      lines.push('### Fix (' + groups.fix.length + ')');
      for (const item of groups.fix) {
        lines.push(fmt(item) + (item.fix ? ' — ' + item.fix : ''));
        pushComment(item, 'Comment');
      }
      lines.push('');
    }
    if (groups['file issue'].length) {
      lines.push('### File issue (' + groups['file issue'].length + ')');
      for (const item of groups['file issue']) {
        lines.push(fmt(item) + (item.fix ? ' — ' + item.fix : ''));
        pushComment(item, 'Comment');
      }
      if (data.commit) {
        lines.push('  - Footer tag for future rechecks: \`Found by PTAL at ' + data.commit + '.\`');
      }
      lines.push('');
    }
    const fixedRechecks = (data.rechecks || []).filter((r) => String(r.status || '').toLowerCase() === 'fixed' && r.number);
    if (fixedRechecks.length) {
      lines.push('### Rechecks verified fixed (' + fixedRechecks.length + ')');
      for (const rc of fixedRechecks) {
        lines.push('- Close #' + rc.number + (rc.title ? ' (' + rc.title + ')' : '') + (data.commit ? ' — verified fixed at \`' + data.commit + '\`' : ''));
      }
      lines.push('');
    }
    if (groups.reject.length) {
      lines.push('### Reject (' + groups.reject.length + ') — record in ' + data.rejectionsPath);
      for (const item of groups.reject) {
        lines.push(fmt(item));
        pushComment(item, 'Reason');
      }
      lines.push('');
    }
    if (groups.commented.length) {
      lines.push('### Comments — undecided (' + groups.commented.length + ')');
      for (const item of groups.commented) {
        lines.push(fmt(item));
        pushComment(item, 'Comment');
      }
      lines.push('');
    }
    if (lines.length === 2) lines.push('No decisions or comments yet.');
    return lines.join('\\n').trim() + '\\n';
  }

  document.getElementById('copy-decisions').addEventListener('click', async () => {
    const text = formatDecisionsMarkdown();
    const lbl = document.querySelector('#copy-decisions .copy-lbl');
    try {
      await navigator.clipboard.writeText(text);
      showToast('Copied decisions to clipboard');
      if (lbl) { lbl.textContent = 'Copied ✓'; setTimeout(() => { lbl.textContent = 'Copy decisions'; }, 1600); }
    } catch {
      document.getElementById('copy-text').value = text;
      document.getElementById('copy-modal').classList.remove('hidden');
      document.getElementById('copy-text').select();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      document.getElementById('copy-modal').classList.add('hidden');
      document.getElementById('lightbox').classList.add('hidden');
    }
  });

  for (const btn of document.querySelectorAll('.shot-btn')) {
    btn.addEventListener('click', () => {
      document.getElementById('lb-img').src = btn.dataset.shotSrc;
      document.getElementById('lb-label').textContent = btn.dataset.shotLabel;
      document.getElementById('lightbox').classList.remove('hidden');
    });
  }
  for (const btn of document.querySelectorAll('.modal-close')) {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.close).classList.add('hidden');
    });
  }
  for (const bg of document.querySelectorAll('.modal-bg')) {
    bg.addEventListener('click', (e) => {
      if (e.target === bg) bg.classList.add('hidden');
    });
  }

  updateCounts();
})();
</script>
</body>
</html>
`;
}

export function writeFindingsReport({
  inputFile = '',
  runDir = '',
  title = '',
  project = '',
  note = '',
  out = '',
  rejectionsPath = '.ptal/rejections.md',
  served = false,
} = {}) {
  const loaded = loadReportInput({ inputFile, runDir });
  const effectiveRunDir = runDir ? path.resolve(runDir) : path.dirname(loaded.file);
  const resolvedTitle = title || loaded.metaTitle || path.basename(effectiveRunDir) || 'PTAL Report';
  const resolvedNote = note || loaded.metaNote || '';
  const items = loaded.rawItems.map((raw, idx) => normalizeItem(raw, idx, effectiveRunDir));
  const cujs = normalizeCujs(loaded.rawCujs, effectiveRunDir);
  let rechecks = Array.isArray(loaded.rawRechecks) ? loaded.rawRechecks : [];
  if (!rechecks.length && effectiveRunDir) {
    const rcFile = path.join(effectiveRunDir, 'rechecks.json');
    if (fs.existsSync(rcFile)) {
      try {
        const parsedRc = JSON.parse(fs.readFileSync(rcFile, 'utf8'));
        if (Array.isArray(parsedRc.issues)) rechecks = parsedRc.issues;
      } catch {
        // ignore
      }
    }
  }
  let roundMeta = loaded.rawRoundMeta || null;
  if (!roundMeta && effectiveRunDir) {
    const mFile = path.join(effectiveRunDir, 'manifest.json');
    if (fs.existsSync(mFile)) {
      try {
        const m = JSON.parse(fs.readFileSync(mFile, 'utf8'));
        roundMeta = {
          kind: m.kind || '',
          commit: m.roundPlan?.commit || '',
          faultSeed: m.faultSeed || null,
          chaosSeed: m.chaosSeed || null,
          personasSummary: m.roundPlan?.personasSummary || '',
        };
      } catch {
        // ignore
      }
    }
  }
  const resolvedProject = project || (rejectionsPath && path.basename(path.dirname(path.resolve(rejectionsPath))) === '.ptal'
    ? path.basename(path.dirname(path.dirname(path.resolve(rejectionsPath))))
    : '');
  const htmlPath = uniqueReportPath({ title: resolvedTitle, out });
  const html = renderReportHtml({
    title: resolvedTitle,
    note: resolvedNote,
    items,
    cujs,
    coverageKind: loaded.coverageKind,
    rechecks,
    roundMeta,
    project: resolvedProject,
    runDir: effectiveRunDir,
    rejectionsPath,
    hasRunDir: Boolean(effectiveRunDir && fs.existsSync(effectiveRunDir)),
    served,
  });
  fs.writeFileSync(htmlPath, html, 'utf8');
  return { htmlPath, count: items.length, title: resolvedTitle, runDir: effectiveRunDir };
}

export const REPORTS_TMP_DIR = path.join(os.tmpdir(), 'ptal-reports');

/**
 * Stop any background `serveReport` servers recorded under `reportsDir`
 * (excluding the current process) and prune stale PID files.
 */
export function stopReportServers(reportsDir = REPORTS_TMP_DIR) {
  return stopTrackedServers(reportsDir, /^server-\d+-\d+\.json$/);
}

export function serveReport({ htmlPath, runDir = '', rejectionsPath = '.ptal/rejections.md', reportsDir = REPORTS_TMP_DIR } = {}) {
  const absHtml = path.resolve(htmlPath);
  const absRun = runDir ? path.resolve(runDir) : '';
  const absRejections = path.resolve(rejectionsPath);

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
        const body = fs.readFileSync(absHtml);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }

      if (method === 'GET' && absRun && url.pathname.startsWith('/files/')) {
        let rel = '';
        try {
          rel = decodeURIComponent(url.pathname.slice('/files/'.length)).replace(/^\/+/, '');
        } catch {
          res.writeHead(400);
          res.end('bad path');
          return;
        }
        const candidate = resolveContainedFile(absRun, rel);
        if (candidate) {
          const ext = path.extname(candidate).toLowerCase();
          const body = fs.readFileSync(candidate);
          res.writeHead(200, {
            'Content-Type': FILE_MIME[ext] || 'application/octet-stream',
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
        try {
          const raw = (await readBody(req, 1_048_576)).toString('utf8');
          const payload = JSON.parse(raw || '{}');
          const result = recordHumanRejection(absRejections, payload);
          const body = JSON.stringify({ ok: true, ...result });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(body);
        } catch (err) {
          const status = err?.statusCode === 413 ? 413 : 400;
          res.writeHead(status, {
            'Content-Type': 'application/json; charset=utf-8',
            ...(status === 413 ? { Connection: 'close' } : {}),
          });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
        return;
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

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const url = `http://127.0.0.1:${port}/`;
      let pidFile = '';
      if (reportsDir) {
        try {
          fs.mkdirSync(reportsDir, { recursive: true });
          pidFile = path.join(reportsDir, `server-${process.pid}-${port}.json`);
          fs.writeFileSync(
            pidFile,
            JSON.stringify({ pid: process.pid, port, url, htmlPath: absHtml, startedAt: new Date().toISOString() }) + '\n',
            'utf8',
          );
        } catch {
          pidFile = '';
        }
      }
      const cleanupPidFile = () => {
        if (!pidFile) return;
        try {
          fs.rmSync(pidFile, { force: true });
        } catch {
          // ignore
        }
        pidFile = '';
      };
      server.once('close', cleanupPidFile);
      const onSignal = () => {
        cleanupPidFile();
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 250).unref();
      };
      process.once('SIGTERM', onSignal);
      process.once('SIGINT', onSignal);
      server.once('close', () => {
        process.off('SIGTERM', onSignal);
        process.off('SIGINT', onSignal);
      });
      resolve({ server, port, url, pidFile });
    });
  });
}
