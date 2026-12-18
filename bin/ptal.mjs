#!/usr/bin/env node
/**
 * PTAL internal utility CLI (invoked by PTAL skills).
 * End users run `/ptal qa`, `/ptal design`, `/ptal redesign`, or `/ptal mind-map`.
 */

import fs from 'node:fs';

import { cmdCapture } from '../src/capture.mjs';
import { cmdDecisions } from '../src/decisions.mjs';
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
import { cmdReport } from '../src/report.mjs';
import { cmdSkills } from '../src/skills.mjs';
import { cmdTimeline } from '../src/timeline.mjs';

const HELP = `ptal — internal utilities for PTAL skills.
End users run /ptal qa | design | redesign | mind-map from their agent harness.

Usage:
  ptal <command> [options]

Setup:
  init [--dir <path>] [--force]       Scaffold ptal.config.mjs, .ptal/*, and decisions.jsonl
  doctor [--config <path>]            Preflight Node, Playwright Chromium, ports, and config
  skills install [--target ...]       Install bundled PTAL skills into .claude/ and .agents/

Harness:
  start [--config <path>] [options]   Start proxy cluster (or direct mode) and slot browsers
  stop [--config <path>]              Stop running PTAL processes; preserve run artifacts
  status [--config <path>]            Check health of backend, proxy, fault engine, and drivers
  logs [--config <path>] [--errors]   Inspect backend logs and injected faults.jsonl
  faults <preset|fail-next|...>       Live-switch fault profiles on fault-injected slots

Utilities:
  capture [--from-shots] [options]    GET-only sweep (or --from-shots dedup + nav-graph.json)
  timeline [--run-dir <path>]         Merge traces, netlog, console, logs, and faults
  decisions <list|show|override|...>  Inspect or override append-only .ptal/decisions.jsonl
  report [--design] [--review]        Render offline report.html (or --design HTML/captures)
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
    case 'capture':
      await cmdCapture(rest);
      break;
    case 'timeline':
      await cmdTimeline(rest);
      break;
    case 'decisions':
      await cmdDecisions(rest);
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
