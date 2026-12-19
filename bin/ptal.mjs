#!/usr/bin/env node
/**
 * PTAL internal utility CLI (invoked by PTAL skills).
 * End users run `/ptal` (QA), `/ptal-design`, `/ptal-redesign`, or `/ptal-mind-map`.
 */

import fs from 'node:fs';

import { cmdCapture } from '../src/capture.mjs';
import { cmdChaos } from '../src/chaos.mjs';
import { cmdDoctor } from '../src/doctor.mjs';
import {
  cmdFaults,
  cmdInit,
  cmdLogs,
  cmdStart,
  cmdStatus,
  cmdStop,
} from '../src/harness.mjs';
import { cmdProductMap } from '../src/product-map.mjs';
import { cmdRecheck } from '../src/recheck.mjs';
import { cmdReport } from '../src/report.mjs';
import { cmdRounds } from '../src/rounds.mjs';
import { cmdSkills } from '../src/skills.mjs';

const HELP = `ptal — internal utilities for PTAL skills.
End users run /ptal (QA), /ptal-design, /ptal-redesign, or /ptal-mind-map.

Usage:
  ptal <command> [options]

Setup:
  init [--kind web|api|cli] [--dir <path>] [--force]
                                      Scaffold ptal.config.mjs, .ptal/*, rejections.md, and rounds.md
  doctor [--config <path>]            Preflight Node, target prerequisites, ports, and config
  skills install [--target ...]       Install bundled PTAL skills into .claude/ and .agents/

Harness:
  start [--config <path>] [--url <url>] [--kind web|api|cli] [--wall-clock <Ns|Nm>] [--fault-seed <n>] [--recheck] [options]
                                      Start harness and per-slot drivers (web, api, or cli)
  stop [--config <path>] [--url <url>] [--clean]
                                      Stop running PTAL processes; preserve run artifacts
  status [--config <path>] [--url <url>] Check health of backend, proxy, fault engine, and drivers
  logs [--config <path>] [--errors]   Inspect backend logs, faults.jsonl, and chaos.jsonl
  faults <preset|fail-next|seed|...>  Live-switch HTTP fault profiles (--seed, --verbose/--json)
  chaos <start|once|status|stop>      Seeded process-level chaos (freeze, kill, restart)

Utilities:
  rounds <list|plan|record>           Cross-round history, behavioral personas, and wildcard context
  recheck list [--run-dir <dir>]      Optional open-issue discovery for regression rechecking
  capture [--from-shots] [options]    GET-only sweep (or --from-shots dedup + nav-graph.json)
  report [--input <file>] [--stop]    Render interactive HTML report to <tmpdir>/ptal-reports & serve
  mind-map [build|summary]            Build/print .ptal/product-map.* (on-demand only)

Run "ptal <command> --help" for flags.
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
    case 'rounds':
      await cmdRounds(rest);
      break;
    case 'recheck':
      await cmdRecheck(rest);
      break;
    case 'capture':
      await cmdCapture(rest);
      break;
    case 'report':
      await cmdReport(rest);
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
