#!/usr/bin/env node
/**
 * PTAL CLI: user-facing `ptal ui` hub plus focused utilities that save the LLM
 * from reinventing HTML report templates, isolated multi-origin fault proxies,
 * and scoped process chaos on every run.
 *
 * Workflows run via `/ptal`, `/ptal-e2e`, `/ptal-design`, `/ptal-redesign`, or `/ptal-mind-map`.
 */

import fs from 'node:fs';

import { cmdChaos } from '../src/chaos.mjs';
import {
  cmdFaults,
  cmdInit,
  cmdLogs,
  cmdStart,
  cmdStatus,
  cmdStop,
} from '../src/harness.mjs';
import { cmdProductMap } from '../src/product-map.mjs';
import { cmdReport } from '../src/report.mjs';
import { cmdSkills } from '../src/skills.mjs';
import { cmdUi } from '../src/ui-hub.mjs';

const HELP = `ptal — local project UI hub, HTML report templates, and fault/chaos proxy for PTAL skills.
Run "npx ptal ui" in your project dir to browse reports, the Product Book,
the mind map, and .ptal/ knowledge. Workflows run via /ptal, /ptal-e2e,
/ptal-design, /ptal-redesign, or /ptal-mind-map.

Usage:
  ptal <command> [options]

User UI:
  ui [--dir <path>] [--port <n>] [--open] [--stop]
                                      Start single project hub (reports browser, Product Book, mind map, knowledge)

Setup:
  init [--kind web|api|cli] [--dir <path>] [--force]
                                      Scaffold minimal ptal.config.mjs and .ptal/* baseline files
  skills install [--target ...]       Install bundled PTAL skills into .claude/ and .agents/

Report & Book Templates:
  report [--design] [--input <file>] [--run-dir <dir>] [--title <text>] [--no-serve] [--stop]
                                      Render interactive QA or Design Review HTML report and serve locally
  mind-map [build|summary] [--dir <path>] [--run-dir <dir>]
                                      Compile .ptal/product-book.json + decisions.jsonl into product-map.* (on-demand)

Optional Multi-Origin Fault Proxy & Process Chaos:
  start [--config <path>] [--url <url>] [--kind web|api|cli] [--fault-preset <p>] [--fault-seed <n>]
                                      Start optional backend/frontend and multi-origin fault proxy (prints slot URLs)
  stop [--config <path>] [--url <url>]
                                      Stop managed PTAL processes; preserve run artifacts
  status [--config <path>] [--url <url>]
                                      Check health of managed backend, frontend, and proxy cluster
  logs [--config <path>] [--errors]   Inspect backend logs, faults.jsonl, and chaos.jsonl
  faults <preset|fail-next|seed|status|clear-rules>
                                      Live-switch HTTP fault profiles on fault-injected proxy slots
  chaos <start|once|status|stop>      Seeded process-level chaos (freeze, kill, restart) scoped to owned PIDs

Run "ptal <command> --help" for flags.
`;

const [cmd = 'help', ...rest] = process.argv.slice(2);

try {
  switch (cmd) {
    case 'init':
      await cmdInit(rest);
      break;
    case 'skills':
      await cmdSkills(rest);
      break;
    case 'start':
      await cmdStart(rest);
      break;
    case 'stop':
      await cmdStop(rest);
      break;
    case 'status':
      await cmdStatus(rest);
      break;
    case 'logs':
      await cmdLogs(rest);
      break;
    case 'faults':
      await cmdFaults(rest);
      break;
    case 'chaos':
      await cmdChaos(rest);
      break;
    case 'report':
      await cmdReport(rest);
      break;
    case 'ui':
      await cmdUi(rest);
      break;
    case 'mind-map':
      await cmdProductMap(rest);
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
      console.error(`[ptal] unknown command "${cmd}"\n`);
      console.log(HELP);
      process.exit(2);
  }
} catch (err) {
  console.error(`[ptal] error: ${err.message}`);
  process.exit(1);
}
