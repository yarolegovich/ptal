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
import { appendRejection } from './rejections.mjs';
import { escapeHtml, isAllowedLocalOrigin, readBody, resolveContainedFile, safeJson } from './utils.mjs';

const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

const FILE_MIME = {
  ...IMAGE_MIME,
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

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
  const baseDir = out ? path.dirname(path.resolve(out)) : path.join(os.tmpdir(), 'ptal-reports');
  fs.mkdirSync(baseDir, { recursive: true });
  if (out) {
    const resolved = path.resolve(out);
    if (!fs.existsSync(resolved)) return resolved;
    const ext = path.extname(resolved) || '.html';
    const stem = resolved.slice(0, resolved.length - ext.length);
    for (let i = 0; i < 20; i += 1) {
      const rand = crypto.randomBytes(2).toString('hex');
      const candidate = `${stem}-${rand}${ext}`;
      if (!fs.existsSync(candidate)) return candidate;
    }
  }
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
  let rawRechecks = [];
  let rawRoundMeta = null;
  if (text.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed.title === 'string') metaTitle = parsed.title.trim();
      if (typeof parsed.note === 'string') metaNote = parsed.note.trim();
      const cujList = parsed.cujs ?? parsed.journeys ?? parsed.scenarios;
      if (Array.isArray(cujList)) rawCujs = cujList;
      if (Array.isArray(parsed.rechecks)) rawRechecks = parsed.rechecks;
      if (parsed.roundMeta && typeof parsed.roundMeta === 'object') rawRoundMeta = parsed.roundMeta;
    } catch {
      // JSONL
    }
  }
  const rawItems = parseFindingsText(text);
  return { file, rawItems, metaTitle, metaNote, rawCujs, rawRechecks, rawRoundMeta };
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
      const candidate = path.isAbsolute(ref) ? ref : path.resolve(runDir, ref);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile() && fs.statSync(candidate).size <= 5 * 1024 * 1024) {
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
    return `<a class="ref-pill" href="${safe}" target="_blank" rel="noopener">${safe}</a>`;
  }
  if (hasRunDir && /\.html(?:$|[?#])/i.test(ref) && !path.isAbsolute(ref) && !ref.includes('..')) {
    return `<a class="ref-pill" href="/files/${encodeURI(ref)}" target="_blank" rel="noopener">${safe}</a>`;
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
  rechecks = [],
  roundMeta = null,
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
        if (item.advocate) {
          detailBlocks.push(
            `<div class="detail-group"><div class="detail-label">Advocate</div><p class="role-note">${inlineCode(item.advocate)}</p></div>`,
          );
        }
        if (item.judge) {
          detailBlocks.push(
            `<div class="detail-group"><div class="detail-label">Judge</div><p class="role-note">${inlineCode(item.judge)}</p></div>`,
          );
        }

        const whatWhy = [
          item.what ? `<p class="p-what">${inlineCode(item.what)}</p>` : '',
          item.why ? `<p class="p-why">${inlineCode(item.why)}</p>` : '',
        ].filter(Boolean).join('') || '<p class="muted">—</p>';

        const fixBlock = Array.isArray(item.fixBullets) && item.fixBullets.length
          ? `<ul class="fix-list">${item.fixBullets.map((b) => `<li>${inlineCode(b)}</li>`).join('')}</ul>`
          : (item.fix ? `<p class="p-fix">${inlineCode(item.fix)}</p>` : '');
        const fixRisks = [
          fixBlock,
          item.risks ? `<p class="p-risks"><span class="risk-tag">Risk:</span> ${inlineCode(item.risks)}</p>` : '',
        ].filter(Boolean).join('') || '<p class="muted">—</p>';

        const metaTag = [item.id, item.screen, item.category].filter(Boolean).join(' · ');

        return `
        <tr class="finding-row" data-idx="${item.index}" data-sev="${escapeHtml(item.severity)}" data-dec="${escapeHtml(item.decision)}" data-expandable="${hasDetails ? '1' : '0'}">
          <td class="col-sev">
            <span class="sev ${severityClass(item.severity)}">${escapeHtml(item.severity)}</span>
          </td>
          <td class="col-title">
            <div class="title-wrap">
              ${hasDetails ? '<button type="button" class="toggle" aria-expanded="false" title="Toggle details">▸</button>' : '<span class="toggle-spacer"></span>'}
              <div>
                <div class="title-text">${escapeHtml(item.title)}</div>
                ${metaTag ? `<div class="meta-line">${escapeHtml(metaTag)}</div>` : ''}
              </div>
            </div>
          </td>
          <td class="col-what">${whatWhy}</td>
          <td class="col-fix">${fixRisks}</td>
          <td class="col-dec">
            <select class="dec-select" data-idx="${item.index}" aria-label="Decision for ${escapeHtml(item.title)}">
              <option value=""${item.decision === '' ? ' selected' : ''}>—</option>
              <option value="fix"${item.decision === 'fix' ? ' selected' : ''}>fix</option>
              <option value="file issue"${item.decision === 'file issue' ? ' selected' : ''}>file issue</option>
              <option value="reject"${item.decision === 'reject' ? ' selected' : ''}>reject</option>
            </select>
            <textarea rows="1" class="item-comment" data-idx="${item.index}" placeholder="${item.decision === 'reject' ? 'Reason / comment (optional)…' : 'Add comment (optional)…'}" aria-label="Comment for ${escapeHtml(item.title)}">${escapeHtml(item.comment || item.reason || '')}</textarea>
          </td>
        </tr>
        ${hasDetails ? `<tr class="detail-row hidden" data-detail-for="${item.index}"><td colspan="5"><div class="detail-box">${detailBlocks.join('')}</div></td></tr>` : ''}`;
      }).join('\n');

  const cujList = Array.isArray(cujs) ? cujs : [];
  const cujPanelHtml = cujList.length === 0 ? '' : `
    <section class="cuj-panel" id="cuj-panel" aria-label="CUJs tested">
      <div class="cuj-head">
        <div class="cuj-head-left">
          <h2>CUJs tested</h2>
          <span class="cuj-counts" id="cuj-counts"></span>
          <div class="cuj-bar" aria-hidden="true"><i id="cuj-bar-fill"></i></div>
        </div>
        <button type="button" class="ghost-btn" id="cuj-toggle" aria-expanded="true">Collapse</button>
      </div>
      <div class="cuj-grid" id="cuj-grid">
        ${cujList.map((cuj, idx) => {
          const st = String(cuj.status || 'tested').toLowerCase();
          const stCls = st === 'passed' || st === 'ok' || st === 'done' ? 'ok'
            : st === 'failed' || st === 'issue' || st === 'blocked' ? 'bad'
              : st === 'skipped' || st === 'untested' || st === 'pending' ? 'muted'
                : 'info';
          const more = [];
          if (cuj.steps?.length) more.push(`<ol class="cuj-steps">${cuj.steps.map((s) => `<li>${inlineCode(s)}</li>`).join('')}</ol>`);
          if (cuj.shots?.length) {
            more.push(`<div class="shots">${cuj.shots.map((s) => `<button type="button" class="shot-btn" data-shot-src="${escapeHtml(s.src)}" data-shot-label="${escapeHtml(s.label)}"><img src="${escapeHtml(s.src)}" alt="${escapeHtml(s.label)}" /><span>${escapeHtml(path.basename(s.label))}</span></button>`).join('')}</div>`);
          }
          return `<div class="cuj-card${cuj.checked ? ' is-checked' : ''}" data-cuj-idx="${idx}">
            <label class="cuj-row">
              <input type="checkbox" class="cuj-check" data-cuj-idx="${idx}"${cuj.checked ? ' checked' : ''} />
              <span class="cuj-body">
                <span class="cuj-top">
                  <span class="cuj-title">${escapeHtml(cuj.title)}</span>
                  <span class="cuj-pills">
                    ${cuj.slot ? `<span class="cuj-pill slot">${escapeHtml(cuj.slot)}</span>` : ''}
                    <span class="cuj-pill ${stCls}">${escapeHtml(st)}</span>
                  </span>
                </span>
                ${cuj.notes ? `<span class="cuj-notes">${inlineCode(cuj.notes)}</span>` : ''}
              </span>
            </label>
            ${more.length ? `<details class="cuj-more"><summary>Details</summary><div class="cuj-more-body">${more.join('')}</div></details>` : ''}
          </div>`;
        }).join('\n        ')}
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
<title>${escapeHtml(title)}</title>
<style>
  :root {
    --bg: #f6f6f3;
    --surface: #ffffff;
    --surface-alt: #f0efe9;
    --border: #e2e0d8;
    --ink: #16181d;
    --muted: #5c6270;
    --accent: #0f766e;
    --accent-ink: #ffffff;
    --p0-bg: #fee2e2; --p0-ink: #991b1b;
    --p1-bg: #ffedd5; --p1-ink: #9a3412;
    --p2-bg: #fef9c3; --p2-ink: #854d0e;
    --low-bg: #e5e7eb; --low-ink: #374151;
    --fix-bg: #dcfce7; --fix-ink: #166534; --fix-bd: #86efac;
    --issue-bg: #dbeafe; --issue-ink: #1e40af; --issue-bd: #93c5fd;
    --rej-bg: #f3f4f6; --rej-ink: #4b5563; --rej-bd: #d1d5db;
    --note-bg: #fef3c7; --note-ink: #78350f; --note-bd: #fcd34d;
  }
  :root[data-theme="dark"] {
      --bg: #111317;
      --surface: #181b21;
      --surface-alt: #21252d;
      --border: #2c313c;
      --ink: #eef0f4;
      --muted: #9aa1b0;
      --accent: #2dd4bf;
      --accent-ink: #08201e;
      --p0-bg: #450a0a; --p0-ink: #fca5a5;
      --p1-bg: #431407; --p1-ink: #fdba74;
      --p2-bg: #422006; --p2-ink: #fde047;
      --low-bg: #1f242d; --low-ink: #d1d5db;
      --fix-bg: #052e16; --fix-ink: #86efac; --fix-bd: #166534;
      --issue-bg: #172554; --issue-ink: #93c5fd; --issue-bd: #1d4ed8;
      --rej-bg: #1f242d; --rej-ink: #9ca3af; --rej-bd: #374151;
      --note-bg: #3b2606; --note-ink: #fde68a; --note-bd: #92400e;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg: #111317;
      --surface: #181b21;
      --surface-alt: #21252d;
      --border: #2c313c;
      --ink: #eef0f4;
      --muted: #9aa1b0;
      --accent: #2dd4bf;
      --accent-ink: #08201e;
      --p0-bg: #450a0a; --p0-ink: #fca5a5;
      --p1-bg: #431407; --p1-ink: #fdba74;
      --p2-bg: #422006; --p2-ink: #fde047;
      --low-bg: #1f242d; --low-ink: #d1d5db;
      --fix-bg: #052e16; --fix-ink: #86efac; --fix-bd: #166534;
      --issue-bg: #172554; --issue-ink: #93c5fd; --issue-bd: #1d4ed8;
      --rej-bg: #1f242d; --rej-ink: #9ca3af; --rej-bd: #374151;
      --note-bg: #3b2606; --note-ink: #fde68a; --note-bd: #92400e;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--ink);
    font: 13.5px/1.48 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .topbar {
    position: sticky;
    top: 0;
    z-index: 20;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
    padding: 10px 16px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 14px;
  }
  .top-title { display: flex; align-items: baseline; gap: 8px; margin-right: auto; }
  .top-title h1 { margin: 0; font-size: 15px; font-weight: 700; letter-spacing: -0.01em; }
  .top-title .stamp { font-size: 11.5px; color: var(--muted); }
  .counts { font-size: 12px; color: var(--muted); white-space: nowrap; }
  .controls { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .controls select, .controls input {
    font: inherit;
    font-size: 12.5px;
    color: var(--ink);
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 5px 8px;
  }
  .copy-btn {
    font: inherit;
    font-size: 12.5px;
    font-weight: 600;
    color: var(--accent-ink);
    background: var(--accent);
    border: none;
    border-radius: 6px;
    padding: 6px 12px;
    cursor: pointer;
    white-space: nowrap;
  }
  .copy-btn:hover { opacity: 0.9; }
  .note-banner {
    margin: 12px 16px 0;
    padding: 8px 12px;
    background: var(--note-bg);
    color: var(--note-ink);
    border: 1px solid var(--note-bd);
    border-radius: 8px;
    font-size: 12.5px;
  }
  main { padding: 12px 16px 40px; }
  .table-wrap {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    overflow-x: auto;
  }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; min-width: 860px; }
  thead th {
    text-align: left;
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
    background: var(--surface-alt);
    border-bottom: 1px solid var(--border);
    padding: 8px 10px;
  }
  th.col-sev, td.col-sev { width: 64px; text-align: center; }
  th.col-title, td.col-title { width: 22%; }
  th.col-what, td.col-what { width: 32%; }
  th.col-fix, td.col-fix { width: 27%; }
  th.col-dec, td.col-dec { width: 200px; }
  tbody tr.finding-row td {
    vertical-align: top;
    padding: 10px 10px;
    border-bottom: 1px solid var(--border);
  }
  tbody tr.finding-row:hover td { background: var(--surface-alt); }
  tbody tr.finding-row[data-dec="reject"] { opacity: 0.62; }
  .sev {
    display: inline-block;
    font-size: 11px;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 999px;
  }
  .sev-p0 { background: var(--p0-bg); color: var(--p0-ink); }
  .sev-p1 { background: var(--p1-bg); color: var(--p1-ink); }
  .sev-p2 { background: var(--p2-bg); color: var(--p2-ink); }
  .sev-low { background: var(--low-bg); color: var(--low-ink); }
  .title-wrap { display: flex; align-items: flex-start; gap: 6px; }
  .toggle {
    background: none;
    border: none;
    color: var(--muted);
    cursor: pointer;
    padding: 0 2px;
    font-size: 12px;
    line-height: 1.45;
    flex: none;
  }
  .toggle-spacer { width: 14px; flex: none; }
  .title-text { font-weight: 600; color: var(--ink); word-break: break-word; }
  .meta-line { font-size: 11px; color: var(--muted); margin-top: 2px; word-break: break-word; }
  .p-what, .p-why, .p-fix, .p-risks { margin: 0; word-break: break-word; }
  .p-why { margin-top: 7px; color: var(--muted); }
  .p-risks { margin-top: 7px; color: var(--muted); font-size: 12.5px; }
  .risk-tag { font-weight: 600; color: var(--ink); }
  .muted { margin: 0; color: var(--muted); }
  .dec-select {
    width: 100%;
    font: inherit;
    font-size: 12.5px;
    font-weight: 600;
    padding: 5px 8px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--ink);
    cursor: pointer;
  }
  .finding-row[data-dec="fix"] .dec-select { background: var(--fix-bg); color: var(--fix-ink); border-color: var(--fix-bd); }
  .finding-row[data-dec="file issue"] .dec-select { background: var(--issue-bg); color: var(--issue-ink); border-color: var(--issue-bd); }
  .finding-row[data-dec="reject"] .dec-select { background: var(--rej-bg); color: var(--rej-ink); border-color: var(--rej-bd); }
  .item-comment {
    display: block;
    width: 100%;
    margin-top: 5px;
    font: inherit;
    font-size: 11.5px;
    line-height: 1.35;
    padding: 4px 6px;
    border-radius: 5px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--ink);
    resize: vertical;
    min-height: 26px;
    max-height: 120px;
  }
  .item-comment:focus {
    outline: none;
    border-color: var(--accent);
  }
  .detail-row td { padding: 0 12px 12px 74px; border-bottom: 1px solid var(--border); background: var(--surface-alt); }
  .detail-box { display: flex; flex-direction: column; gap: 10px; padding-top: 10px; }
  .detail-label { font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin-bottom: 3px; }
  .detail-box code, .p-what code, .p-why code, .p-fix code, .p-risks code, .fix-list code {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11.5px;
    padding: 1px 4px;
    border-radius: 4px;
    background: var(--surface);
    border: 1px solid var(--border);
  }
  .fix-list { margin: 0; padding-left: 16px; display: grid; gap: 3px; }
  .trace-caveat { margin: 0; font-size: 12px; font-style: italic; color: var(--muted); }
  .refs { display: flex; flex-wrap: wrap; gap: 6px; }
  .ref-pill {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11.5px;
    padding: 2px 7px;
    border-radius: 5px;
    background: var(--surface);
    border: 1px solid var(--border);
    color: var(--ink);
    text-decoration: none;
  }
  a.ref-pill { color: var(--accent); }
  a.ref-pill:hover { text-decoration: underline; }
  .shots { display: flex; flex-wrap: wrap; gap: 8px; }
  .shot-btn {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 4px;
    cursor: pointer;
    text-align: left;
    color: var(--muted);
    font-size: 11px;
    max-width: 180px;
  }
  .shot-btn img { display: block; max-width: 170px; max-height: 110px; border-radius: 4px; margin-bottom: 3px; }
  .shot-btn span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .repro { margin: 0; padding-left: 18px; font-size: 12.5px; }
  .role-note { margin: 0; font-size: 12.5px; color: var(--ink); white-space: pre-wrap; }
  .empty { text-align: center; padding: 32px; color: var(--muted); }
  .hidden { display: none !important; }
  .toast {
    position: fixed;
    right: 16px;
    bottom: 16px;
    z-index: 50;
    background: var(--ink);
    color: var(--surface);
    padding: 8px 14px;
    border-radius: 8px;
    font-size: 12.5px;
    font-weight: 500;
    box-shadow: 0 4px 14px rgba(0,0,0,0.2);
  }
  .modal-bg {
    position: fixed;
    inset: 0;
    z-index: 60;
    background: rgba(0,0,0,0.65);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
  }
  .modal-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 16px;
    max-width: 680px;
    width: 100%;
    max-height: 90vh;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .modal-card textarea {
    width: 100%;
    height: 300px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    background: var(--bg);
    color: var(--ink);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 8px;
  }
  .modal-card img { max-width: 100%; max-height: 78vh; object-fit: contain; border-radius: 6px; }
  .modal-head { display: flex; justify-content: space-between; align-items: center; font-weight: 600; font-size: 13px; }
  .modal-close { background: none; border: 1px solid var(--border); color: var(--ink); border-radius: 6px; padding: 3px 9px; cursor: pointer; font-size: 12px; }
  .ghost-btn {
    background: var(--surface); border: 1px solid var(--border); color: var(--ink);
    border-radius: 6px; padding: 5px 10px; font: 500 12px/1 inherit; cursor: pointer;
  }
  .ghost-btn:hover { background: var(--surface-alt); }
  .cuj-panel {
    background: var(--surface); border: 1px solid var(--border); border-radius: 10px;
    padding: 12px 14px; margin-bottom: 14px;
  }
  .cuj-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .cuj-head-left { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .cuj-head h2 { margin: 0; font-size: 13.5px; font-weight: 700; }
  .cuj-counts { font-size: 12px; color: var(--muted); font-weight: 500; }
  .cuj-bar { width: 96px; height: 6px; border-radius: 999px; background: var(--surface-alt); overflow: hidden; border: 1px solid var(--border); }
  .cuj-bar > i { display: block; height: 100%; background: var(--accent); width: 0%; transition: width 160ms; }
  .cuj-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 8px; margin-top: 10px; }
  .cuj-card {
    background: var(--surface-alt); border: 1px solid var(--border); border-radius: 8px;
    padding: 8px 10px; transition: border-color 140ms;
  }
  .cuj-card.is-checked { border-color: var(--accent); }
  .cuj-row { display: flex; align-items: flex-start; gap: 8px; cursor: pointer; }
  .cuj-check { margin-top: 2px; accent-color: var(--accent); cursor: pointer; flex: none; }
  .cuj-body { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1; }
  .cuj-top { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; }
  .cuj-title { font-weight: 600; font-size: 12.5px; color: var(--ink); }
  .cuj-pills { display: inline-flex; gap: 4px; flex: none; }
  .cuj-pill {
    font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em;
    padding: 1px 6px; border-radius: 999px; border: 1px solid var(--border);
  }
  .cuj-pill.ok { background: var(--fix-bg); color: var(--fix-ink); border-color: var(--fix-bd); }
  .cuj-pill.bad { background: var(--p0-bg); color: var(--p0-ink); border-color: transparent; }
  .cuj-pill.info { background: var(--issue-bg); color: var(--issue-ink); border-color: var(--issue-bd); }
  .cuj-pill.muted, .cuj-pill.slot { background: var(--surface); color: var(--muted); }
  .cuj-notes { font-size: 11.5px; color: var(--muted); line-height: 1.35; }
  .cuj-more { margin-top: 6px; padding-top: 6px; border-top: 1px solid var(--border); }
  .cuj-more summary { cursor: pointer; font-size: 11px; font-weight: 600; color: var(--accent); }
  .cuj-more-body { margin-top: 6px; display: flex; flex-direction: column; gap: 6px; }
  .cuj-steps { margin: 0; padding-left: 16px; font-size: 11.5px; color: var(--muted); display: grid; gap: 2px; }
  .round-meta-bar { display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 20px 0; }
  .art-list { display: grid; gap: 6px; }
  .art-card { background: var(--surface); border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; }
  .art-card summary { cursor: pointer; font-size: 12px; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .art-badge { font-size: 10.5px; font-weight: 700; padding: 1px 6px; border-radius: 999px; }
  .art-badge.ok { background: var(--fix-bg); color: var(--fix-ink); }
  .art-badge.bad { background: var(--p0-bg); color: var(--p0-ink); }
  .art-badge.warn { background: var(--note-bg); color: var(--note-ink); }
  .art-meta { font-size: 11px; color: var(--muted); margin-left: auto; }
  .art-body { margin-top: 8px; }
  .art-sub { font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); margin: 4px 0 2px; }
  .art-pre { margin: 0; padding: 8px; background: var(--surface-alt); border: 1px solid var(--border); border-radius: 4px; font-size: 11.5px; overflow-x: auto; max-height: 280px; white-space: pre-wrap; word-break: break-word; }
</style>
</head>
<body>
  <header class="topbar">
    <div class="top-title">
      <h1>${escapeHtml(title)}</h1>
      <span class="stamp">${escapeHtml(generatedAt)}</span>
    </div>
    <span class="counts" id="counts"></span>
    <div class="controls">
      <select id="filter-sev" aria-label="Filter by severity">
        <option value="">All severities</option>
        ${severities.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('')}
      </select>
      <select id="filter-dec" aria-label="Filter by decision">
        <option value="">All decisions</option>
        <option value="__open">Undecided</option>
        <option value="fix">fix</option>
        <option value="file issue">file issue</option>
        <option value="reject">reject</option>
      </select>
      <input type="search" id="search" placeholder="Search…" aria-label="Search findings" />
      <button type="button" class="ghost-btn" id="theme-toggle" aria-pressed="false">Dark mode</button>
      <button type="button" class="copy-btn" id="copy-decisions">Copy decisions</button>
    </div>
  </header>

  ${note ? `<div class="note-banner">${escapeHtml(note)}</div>` : ''}
  ${roundMetaHtml}

  <main>
    ${recheckPanelHtml}
    ${cujPanelHtml}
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
        </tbody>
      </table>
    </div>
  </main>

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
  const data = JSON.parse(document.getElementById('ptal-report-data').textContent);
  const storageKey = 'ptal.decisions.' + data.reportId;
  const cujStorageKey = 'ptal.cujs.' + data.reportId;
  const themeKey = 'ptal.theme';
  const rootEl = document.documentElement;
  const themeBtn = document.getElementById('theme-toggle');
  const preferredTheme = () => {
    try {
      const s = localStorage.getItem(themeKey);
      if (s === 'light' || s === 'dark') return s;
    } catch {}
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  };
  const applyTheme = (t) => {
    rootEl.setAttribute('data-theme', t);
    if (themeBtn) {
      themeBtn.setAttribute('aria-pressed', String(t === 'dark'));
      themeBtn.textContent = t === 'dark' ? 'Light mode' : 'Dark mode';
    }
  };
  applyTheme(preferredTheme());
  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const next = rootEl.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      try { localStorage.setItem(themeKey, next); } catch {}
    });
  }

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
    cujCountsEl.textContent = done + ' / ' + total + ' tested';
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

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
  }

  function persistLocal() {
    const out = {};
    for (const item of data.items) out[item.index] = { decision: item.decision, comment: item.comment };
    try { localStorage.setItem(storageKey, JSON.stringify(out)); } catch {}
  }

  async function logRejection(item) {
    if (!data.served) return;
    try {
      const res = await fetch('/api/reject', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: item.title, severity: item.severity, reason: item.comment }),
      });
      if (res.ok) showToast('Saved rejection to ' + data.rejectionsPath);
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
  }

  function applyFilters() {
    const sev = document.getElementById('filter-sev').value;
    const dec = document.getElementById('filter-dec').value;
    const q = document.getElementById('search').value.trim().toLowerCase();
    for (const row of document.querySelectorAll('tr.finding-row')) {
      const rSev = row.dataset.sev;
      const rDec = row.dataset.dec;
      const text = row.textContent.toLowerCase();
      const show = (!sev || rSev === sev)
        && (!dec || (dec === '__open' ? rDec === '' : rDec === dec))
        && (!q || text.includes(q));
      row.classList.toggle('hidden', !show);
      const detail = document.querySelector('tr.detail-row[data-detail-for="' + row.dataset.idx + '"]');
      if (detail && !show) detail.classList.add('hidden');
    }
  }

  for (const row of document.querySelectorAll('tr.finding-row')) {
    const idx = Number(row.dataset.idx);
    const item = data.items[idx];
    const sel = row.querySelector('.dec-select');
    const commentInput = row.querySelector('.item-comment');
    sel.value = item.decision;
    row.dataset.dec = item.decision;
    commentInput.value = item.comment || '';
    const autoSize = () => {
      commentInput.style.height = 'auto';
      commentInput.style.height = Math.min(Math.max(commentInput.scrollHeight, 26), 120) + 'px';
    };
    const updatePlaceholder = () => {
      commentInput.placeholder = item.decision === 'reject'
        ? 'Reason / comment (optional)…'
        : 'Add comment (optional)…';
    };
    updatePlaceholder();
    autoSize();

    sel.addEventListener('change', () => {
      item.decision = sel.value;
      row.dataset.dec = item.decision;
      updatePlaceholder();
      persistLocal();
      updateCounts();
      applyFilters();
      if (item.decision === 'reject') {
        logRejection(item);
        commentInput.focus();
      }
    });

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

    if (row.dataset.expandable === '1') {
      row.addEventListener('click', (e) => {
        if (e.target.closest('select, input, textarea, a, button.shot-btn')) return;
        const detail = document.querySelector('tr.detail-row[data-detail-for="' + idx + '"]');
        const btn = row.querySelector('.toggle');
        if (!detail) return;
        const open = detail.classList.toggle('hidden') === false;
        if (btn) {
          btn.textContent = open ? '▾' : '▸';
          btn.setAttribute('aria-expanded', String(open));
        }
      });
    }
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
    try {
      await navigator.clipboard.writeText(text);
      showToast('Copied decisions to clipboard');
    } catch {
      document.getElementById('copy-text').value = text;
      document.getElementById('copy-modal').classList.remove('hidden');
      document.getElementById('copy-text').select();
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

export function reportMode(args = [], runDir = '') {
  if (args.includes('--review') || (args.includes('--expect-no-new') && !args.includes('--findings') && !args.includes('--input'))) {
    return 'review';
  }
  if (args.includes('--input') || args.includes('--findings')) return 'findings';
  if (runDir) {
    for (const name of ['report-input.json', 'findings.jsonl', 'findings.json']) {
      if (fs.existsSync(path.join(runDir, name))) return 'findings';
    }
  }
  return 'review';
}

export function writeFindingsReport({
  inputFile = '',
  runDir = '',
  title = '',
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
  const htmlPath = uniqueReportPath({ title: resolvedTitle, out });
  const html = renderReportHtml({
    title: resolvedTitle,
    note: resolvedNote,
    items,
    cujs,
    rechecks,
    roundMeta,
    rejectionsPath,
    hasRunDir: Boolean(effectiveRunDir && fs.existsSync(effectiveRunDir)),
    served,
  });
  fs.writeFileSync(htmlPath, html, 'utf8');
  return { htmlPath, count: items.length, title: resolvedTitle, runDir: effectiveRunDir };
}

export const REPORTS_TMP_DIR = path.join(os.tmpdir(), 'ptal-reports');

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Stop any background `serveReport` servers recorded under `reportsDir`
 * (excluding the current process) and prune stale PID files.
 */
export function stopReportServers(reportsDir = REPORTS_TMP_DIR) {
  if (!fs.existsSync(reportsDir)) return { stopped: 0, pruned: 0 };
  let stopped = 0;
  let pruned = 0;
  for (const name of fs.readdirSync(reportsDir)) {
    if (!/^server-\d+-\d+\.json$/.test(name)) continue;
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
          const result = appendRejection(absRejections, payload);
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
