#!/usr/bin/env node
/**
 * AutoQA CLI entrypoint.
 */

import fs from 'node:fs';
import { cmdAdjudicate } from '../src/adjudicate.mjs';
import { cmdAdvocate } from '../src/advocate.mjs';
import { cmdBudget } from '../src/budget.mjs';
import { cmdCapture } from '../src/capture.mjs';
import { cmdDecisions } from '../src/decisions.mjs';
import { cmdProductMap } from '../src/product-map.mjs';
import { cmdDiscover } from '../src/discover.mjs';
import { cmdDoctor } from '../src/doctor.mjs';
import { cmdFinding } from '../src/findings.mjs';
import { cmdFindings } from '../src/findings-merge.mjs';
import { cmdLedgerMatch } from '../src/ledger-match.mjs';
import { cmdPushbackEval } from '../src/pushback-eval.mjs';
import { cmdTimeline } from '../src/timeline.mjs';
import { cmdVerify } from '../src/verify.mjs';
import {
  cmdDedup,
  cmdFaults,
  cmdDesignReview,
  cmdGraph,
  cmdInit,
  cmdLogs,
  cmdStart,
  cmdStatus,
  cmdStop,
} from '../src/harness.mjs';
import { cmdReport } from '../src/report.mjs';
import { cmdScenarios } from '../src/scenarios.mjs';
import { cmdSkills } from '../src/skills.mjs';
import { cmdWorkflow } from '../src/workflow.mjs';

const HELP = `autoqa — Multi-user isolated CUJ testing, live fault-injection proxy & Design Review toolkit

Usage:
  autoqa <command> [options]

Commands:
  init [--dir <path>] [--force]
      Scaffold autoqa.config.mjs and .autoqa/{personas.mjs,by-design.md,journeys.md,brand-rubric.md}.
      Also creates an empty .autoqa/decisions.jsonl. An existing ledger is never overwritten.

  doctor [--config <path>]
      Preflight Node.js, Playwright Chromium and system libraries, free control/slot/driver
      ports, config, backend/frontend reachability, and docs files.
      Also runs automatically at the beginning of start.

  discover [--config <path>] [--dir <path>] [--url <url>] [--run-dir <path>]
           [--out <path>] [--depth N] [--max-pages N]
      Read the README, router definitions, and API schema, then breadth-first
      crawl from / using inspect (bounded depth). Record screens, controls, and
      links. Send GET only — never POST, PUT, PATCH, DELETE, or any other write.
      Write .autoqa/app-model.md (and <runDir>/app-model.md with --run-dir).
      Scaffold .autoqa/brand-rubric.md when it is missing.

  capture [--config <path>] [--dir <path>] [--url <url>] [--run-dir <path>]
          [--scenarios <path>] [--viewports iphone-15,desktop-1440]
          [--themes light,dark] [--font-scales 1,1.25]
          [--states ready,empty,loading,error] [--depth N] [--max-pages N]
      Design sweep without QA testers. Crawl from / or replay open / GET click
      steps. Cover viewports, light/dark, and font scales. Capture empty
      (offline), loading (slow), and error (html-502) states. Send GET only.
      Write shots, a deduplicated design-review-shots/ bundle, and nav-graph.json.

  scenarios [--config <path>] [--dir <path>] [--run-dir <path>] [--model <path>] [--force]
      Read the app model and write journeys, personas, and ranked scenarios.
      The output includes a multi-user interaction: actors, ordered steps per actor,
      sync points, and the effect across users (A invites → B sees the invite).
      Personas export defaultSlots() for start. Does not start a run. Edit the
      files before autoqa start. Existing files stay unless they are the init
      scaffold or you pass --force.

  start [--config <path>] [--fault-preset <preset>] [--viewport <preset|WxH>]
        [--locale <bcp47>] [--color-scheme <light|dark>] [--no-browsers]
        [--skip-seed] [--rebuild] [--run-dir <dir>] [--quick|--deep]
        [--max-subagents <n>] [--screenshots-per-slot <n>] [--wall-clock-ms <ms>]
        [--advocate-severity <P0|P1|P2|P3>] [--max-advocate-calls <n>]
      Start backend/frontend (or attach), the multi-origin proxy cluster, and per-slot browsers.
      --quick uses the 3 minute (180000ms) preset. --deep is the default.
      When the config sets target.url, direct mode opens that deployed URL in one
      isolated Playwright context per slot (no proxy; auth from storageState).
      Fault-injected slots apply presets in the browser, including cross-origin APIs.
      Do not run writes against production.

  status [--config <path>]
      Check health of backend, proxy, fault engine, and browser drivers.

  faults <status|off|flaky|transient-503|write-500|rate-limit-429|offline|slow|hang|html-502|auth-401|custom>
  faults fail-next <METHOD|*> <PATH|*> <STATUS|drop|hang|html-502|delay> [--count N] [--delay MS]
  faults clear-rules
      Inspect or live-switch fault profiles on fault-injected slots without restarting browsers.
      Direct mode applies the same presets and fail-next rules in the browser (page.route),
      including cross-origin APIs, and records them in faults.jsonl with X-AutoQA-Fault.

  logs [--config <path>] [--tail 80] [--errors]
      Inspect backend logs and the injected faults.jsonl audit ledger.

  dedup [--run-dir <path>] [--out <dir>] [--threshold 0.98]
      Deduplicate run screenshots using perceptual hashing + sidecar route metadata and
      emit design-review-shots/ + INDEX.md.

  graph [--run-dir <path>] [--out <dir>] [--threshold 0.98]
      Build nav-graph.json from unique screens (after dedup). Edges are labelled
      with the transition action and its frequency. Entry points and dead ends are flagged.

  design-review [--run-dir <path>] [--out <dir>] [--threshold 0.98] [--check] [--captures] [--html] [--file <path>] [--ledger <path>] [--findings <path>]
      Review each screen and each graph edge. Writes design-findings.json
      (tier tactical or radical, each with direction) and a one-page design-assessment.md.
      Radical items go through the solution advocate. Taste-only disputes default to defer-human.
      --check validates an existing design-findings.json against nav-graph.json.
      --captures requires a before/after pair on each tactical finding and a rendered mockup
      on each radical finding, then writes those paths onto design-findings.json.
      --html writes design-review.html from the findings already on disk. It does not
      rewrite them. The page opens offline: assessment, clickable navigation graph,
      before/after slider or side-by-side for tactical fixes, mockups for radical
      redesigns, advocate counter-case screenshots beside those views, and filters
      for tier, dimension, and verdict. --ledger and --findings select decisions.jsonl
      and findings.jsonl.

  finding add [--run-dir <dir>] [--slot <id>] [--json <object>]
      Append one candidate to <runDir>/findings.jsonl. Pass --json '<object>' or pipe
      the object on stdin. Invalid findings are rejected and not written. Free prose
      is rejected. Schema: skills/autoqa/references/findings-schema.md.

  decisions list [--ledger <path>] [--dir <path>] [--all] [--json]
  decisions show <id> [--ledger <path>] [--json]
  decisions override <id> <verdict> --reason <text> [--by <name>] [--rationale <text>]
  decisions reopen <id> [--reason <text>] [--by <name>]
  decisions export [--out <file>] [--ledger <path>]
  decisions init [--dir <path>]
      Append-only .autoqa/decisions.jsonl in the target repo. show prints the full
      history of an id. override appends a human line and is shown as final.
      reopen appends a human reopen. init creates an empty ledger and does not
      overwrite one. A rejection reason current on 3 or more decisions is suggested
      as a by-design.md line. Invalid writes are rejected and not written.

  product-map [build|summary|answer] [--dir <path>] [--run-dir <path>]
              [--nav-graph <path>] [--ledger <path>] [--question <text>]
      Write .autoqa/product-map.json, product-map.md, product-map.html, and
      product-summary.md. Nodes are features, screens, loops, mechanics, and
      decisions (ledger id D-0001, not a line number). Edges are depends-on,
      part-of, decided-by, and affects. Seeded from app-model.md and
      nav-graph.json, then refreshed when a decision is appended.
      product-map.html opens offline (zoom, pan, filter, select a node).
      summary prints the get-up-to-speed text. answer reads only that file.

  verify [--run-dir <dir>] [--scenarios <file>] [--json]
      Check each scenario's screenshots in order against the expected state
      (content, data from other users, error states). Append candidate findings
      with screenshot evidence. Does not write the decision ledger.

  timeline [--run-dir <dir>] [--slot <id>] [--json]
      Merge driver actions, netlog, console errors, the server log, and faults into
      one time-ordered stream. Writes <runDir>/timeline.jsonl.
      --slot prints that slot; server lines that name no slot stay.

  timeline analyze [--run-dir <dir>] [--slot <id>] [--json]
      Append candidate findings for slow actions (more than 1s with no feedback),
      silent failures, retry storms, real backend errors (not injected), and
      surprising redirects. Candidates only; this pass does not verdict.

  findings merge [--run-dir <dir>] [--ledger <path>] [--by-design <path>]
                 [--confirm <file>] [--dry-run] [--json]
      Cluster candidates by route, component, and error signature. Duplicates across
      slots collapse to one finding that lists every affected slot. The filter gate
      records by-design, graceful-fault, nitpick, edge-case, or no-evidence.
      Thresholds live in autoqa.config.mjs under filter. Filtered items are written
      to filtered.jsonl and appended to the ledger as reject lines by the filter actor.
      --dry-run prints the proposal. --confirm is the LLM pass. Ledger match runs after.

  ledger-match [--run-dir <dir>] [--app-dir <path>] [--ledger <path>] [--confirm <file>] [--json]
      Match open candidates against .autoqa/decisions.jsonl before the advocate.
      Fingerprint identity first, then a semantic pass (--confirm is the LLM override).
      Suppresses previously decided items, evaluates reopen_if, flags flip-flops, and
      raises regressions of accepted decisions. Human lines are never reopened.

  advocate [--run-dir <dir>] [--app-dir <path>] [--ledger <path>] [--by-design <path>] [--json]
      One evidence-backed position per open finding, at most one rebuttal.
      Writes advocate.jsonl and records the case on the finding. Uses the
      read-only advocate slot and batches per screen. Does not append ledger lines.
      A case with no checkable evidence is rejected. Schema: skills/autoqa/references/advocate.md.

  adjudicate [--run-dir <dir>] [--app-dir <path>] [--ledger <path>] [--by-design <path>] [--json]
      Judge each finding the advocate examined. Applies the ordered rubric,
      appends one ledger line per verdict (decided_by judge), and updates
      finding status. At most one reviewer rebuttal and one needs-evidence
      retest. Human ledger lines are never overturned.
      Schema: skills/autoqa/references/adjudicate.md.

  pushback-eval [--app-dir <path>] [--labels <file>] [--runs N] [--json] [--keep]
      Score the labelled buggy-shop pushback set over N rounds (default 3).
      Prints a scorecard: real-bug concede rate, real-bug acceptance,
      rejection precision, and flip-flop count. Exits 1 when real-bug
      acceptance is below 90% or flip-flops are above 0.

  report [--config <path>] [--run-dir <path>] [--ledger <path>] [--findings] [--review] [--expect-no-new]
      Write report.md and a self-contained report.html from findings.jsonl.
      The table sorts and filters by severity, title, what happened, why it
      matters, fix, risks, and decision. A contested finding has a badge.
      Expanding a row shows repro steps, screenshots (lightbox), netlog and log
      excerpts, scenario context, the advocate's case, and the judge's rationale.
      Rejected, deferred to human, and previously decided are separate sections.
      Filtered items stay in an appendix. This path does not append ledger lines.
      --review judges .autoqa/review.json instead and appends new verdicts.
      --expect-no-new fails when that judge raises anything already decided.

  stop [--config <path>]
      Stop all running AutoQA processes while preserving logs, screenshots, and manifest.json.

  skills install [--target .claude/skills|.agents/skills] [--dir <path>]
      Copy bundled skills into .claude/skills and .agents/skills (both, unless --target is set).

  workflow [show|phases|open|status|next|mark]
      Show the run-folder artifact contract and resume /autoqa qa or /autoqa design.
      The ledger is .autoqa/decisions.jsonl. The advocate and the judge are separate subagents.

  budget [show|plan|summary]
      Show or apply the quick/deep run budget. Caps cover subagents, screenshots
      per slot, wall-clock time, advocate severity, and advocate calls per run.
      The quick preset's stated wall-clock limit is 180000ms.

  help
      Show this help text.
`;

const [cmd = 'help', ...rest] = process.argv.slice(2);

try {
  switch (cmd) {
    case 'init':
      await cmdInit(rest);
      break;
    case 'doctor': {
      const report = await cmdDoctor(rest);
      if (!report.ok) process.exit(1);
      break;
    }
    case 'discover':
      await cmdDiscover(rest);
      break;
    case 'capture':
      await cmdCapture(rest);
      break;
    case 'scenarios':
      await cmdScenarios(rest);
      break;
    case 'start':
      await cmdStart(rest);
      break;
    case 'status':
      await cmdStatus(rest);
      break;
    case 'faults':
      await cmdFaults(rest);
      break;
    case 'logs':
      await cmdLogs(rest);
      break;
    case 'dedup':
      await cmdDedup(rest);
      break;
    case 'graph':
      await cmdGraph(rest);
      break;
    case 'design-review':
      await cmdDesignReview(rest);
      break;
    case 'finding':
      await cmdFinding(rest);
      break;
    case 'decisions':
      await cmdDecisions(rest);
      break;
    case 'product-map':
      await cmdProductMap(rest);
      break;
    case 'verify':
      await cmdVerify(rest);
      break;
    case 'timeline':
      await cmdTimeline(rest);
      break;
    case 'findings':
      await cmdFindings(rest);
      break;
    case 'ledger-match':
      await cmdLedgerMatch(rest);
      break;
    case 'advocate':
      await cmdAdvocate(rest);
      break;
    case 'adjudicate':
      await cmdAdjudicate(rest);
      break;
    case 'pushback-eval':
      await cmdPushbackEval(rest);
      break;
    case 'report':
      await cmdReport(rest);
      break;
    case 'stop':
      await cmdStop(rest);
      break;
    case 'skills':
      await cmdSkills(rest);
      break;
    case 'workflow':
      await cmdWorkflow(rest);
      break;
    case 'budget':
      await cmdBudget(rest);
      break;
    case '--version':
    case '-v': {
      const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
      console.log(pkg.version);
      break;
    }
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      break;
    default:
      console.error(`[autoqa] unknown command "${cmd}"\n`);
      console.log(HELP);
      process.exit(2);
  }
} catch (err) {
  console.error(`[autoqa] error: ${err.message}`);
  process.exit(1);
}
