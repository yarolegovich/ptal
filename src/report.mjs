/**
 * `ptal report` CLI dispatcher.
 *
 * Renders and serves self-contained interactive HTML reports from LLM-authored
 * JSON/JSONL inputs:
 *   - QA findings report (`src/findings-report.mjs`)
 *   - Design / Redesign side-by-side preview (`--design`, `src/design-review-html.mjs`)
 */

import fs from 'node:fs';
import path from 'node:path';

import { loadConfig, resolveOptionalConfigPath } from './config.mjs';
import { serveReport, stopReportServers, writeFindingsReport } from './findings-report.mjs';
import { getArg, hasFlag } from './utils.mjs';

const REPORT_HELP = `ptal report — render & serve interactive HTML QA or design-review reports

Usage:
  ptal report [--input <file>] [--run-dir <path>] [--title <text>] [--note <text>] [--out <file.html>] [--rejections <path>] [--no-serve]
  ptal report --design [--run-dir <path>] [--file <design-findings.json>] [--title <text>] [--out <file.html>] [--rejections <path>] [--no-serve]
  ptal report --stop

Options:
  --input <file>        JSON array, JSONL, or { title, cujs, rechecks, items }
  --run-dir <path>      run directory (default: current run)
  --title <text>        report heading
  --note <text>         optional top banner note
  --out <file.html>     output path (default: unique file under <tmpdir>/ptal-reports/)
  --rejections <path>   rejections baseline (default: .ptal/rejections.md; synced with .ptal/decisions.jsonl)
  --no-serve            write the HTML file and exit without starting the HTTP server
  --stop                stop tracked background report servers
  --design              render design-review.html (side-by-side before/after & mockup preview)
`;

export async function cmdReport(args = []) {
  if (hasFlag(args, '--help') || hasFlag(args, '-h') || args[0] === 'help') {
    console.log(REPORT_HELP);
    return { ok: true };
  }

  if (hasFlag(args, '--stop')) {
    const res = stopReportServers();
    console.log(`[ptal] stopped ${res.stopped} report server(s) (pruned ${res.pruned} stale)`);
    return { ok: true, ...res };
  }

  if (hasFlag(args, '--design')) {
    const { cmdDesignReview } = await import('./design-review-html.mjs');
    const passthrough = args.filter((arg) => arg !== '--design');
    return await cmdDesignReview(['--html', ...passthrough]);
  }

  const inputArg = getArg(args, '--input', '');
  const runDirArg = getArg(args, '--run-dir', '');
  const configArg = getArg(args, '--config', '');
  const configPath = resolveOptionalConfigPath(configArg || undefined);
  const config = configPath ? await loadConfig(configPath) : null;

  let resolvedRun = runDirArg ? path.resolve(runDirArg) : '';
  if (!resolvedRun && config?.workDir) {
    const stateFile = path.join(config.workDir, 'state.json');
    if (fs.existsSync(stateFile)) {
      try {
        resolvedRun = JSON.parse(fs.readFileSync(stateFile, 'utf8')).runDir || '';
      } catch {
        resolvedRun = '';
      }
    }
    if (!resolvedRun) {
      const current = path.join(config.workDir, 'current');
      if (fs.existsSync(current)) resolvedRun = fs.realpathSync(current);
    }
  }

  const noServe = hasFlag(args, '--no-serve');
  const rejectionsPath = getArg(
    args,
    '--rejections',
    path.join(config?.baseDir || process.cwd(), '.ptal', 'rejections.md'),
  );
  const written = writeFindingsReport({
    inputFile: inputArg,
    runDir: resolvedRun,
    title: getArg(args, '--title', '') || (config?.name ? `${config.name} report` : ''),
    project: config?.slug || config?.name || path.basename(config?.baseDir || process.cwd()),
    note: getArg(args, '--note', ''),
    out: getArg(args, '--out', ''),
    rejectionsPath,
    served: !noServe,
  });
  console.log(`[ptal] report saved: ${written.htmlPath} (${written.count} findings)`);
  if (noServe) return written;
  const { url } = await serveReport({
    htmlPath: written.htmlPath,
    runDir: written.runDir,
    rejectionsPath,
  });
  console.log(`[ptal] open in browser: ${url}`);
  console.log(`[ptal] rejections log:  ${path.resolve(rejectionsPath)}`);
  return { ...written, url };
}
