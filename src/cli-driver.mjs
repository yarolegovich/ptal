#!/usr/bin/env node
/**
 * Per-slot isolated CLI & daemon driver for `target.kind === 'cli'`.
 *
 * Gives every slot its own HOME, XDG_*, TMPDIR, work directory, stubbed
 * browser opener, and optional sourceable `env.sh`. Captures structured
 * `.transcript.json` artifacts (command, exit code, stdout/stderr, duration)
 * with automatic secret scrubbing, tracks spawned background daemons in
 * `<slotDir>/bg.json` for clean teardown and chaos targeting, and supports
 * interactive PTY runs, filesystem diffs, concurrent races, and cross-slot sync.
 */

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { appendFinding } from './findings.mjs';
import { collectSecretValues, getArg, hasFlag, scrubSecrets } from './utils.mjs';

const MAX_OUTPUT_CAPTURE = 65_536;
const MAX_DISPLAY_OUTPUT = 2_000;
const MAX_SNAPSHOT_FILES = 5_000;

export const CLI_DRIVE_HELP = `ptal cli drive — isolated per-slot CLI & daemon runner

Commands:
  run [--cwd <dir>] [--stdin <text>] [--timeout <ms>] [--save <name>] [--env K=V] -- <cmd...>
  pty [--cwd <dir>] [--timeout <ms>] [--send <text>] [--sigint-after <ms>] [--save <name>] -- <cmd...>
  bg start <id> [--cwd <dir>] -- <cmd...> | bg list | bg logs <id> [--tail <n>] | bg signal <id> <SIG> | bg stop <id>
  fs-snapshot <label> | fs-diff <labelA> [labelB]
  race <count> [--cwd <dir>] [--gap-ms <n>] [--save <name>] -- <cmd...>
  env
  sync signal <name> | sync wait <name> [--timeout <ms>]
  note [--json <object> | <text>]
  help
`;

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function slugify(value, fallback = 'cmd') {
  return (
    String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || fallback
  );
}

function capText(text, limit = MAX_OUTPUT_CAPTURE) {
  const str = String(text ?? '');
  if (str.length <= limit) return { text: str, truncated: false };
  return { text: str.slice(0, limit), truncated: true };
}

function loadMeta(metaPath) {
  if (!fs.existsSync(metaPath)) return { seq: 0 };
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    return { seq: Number(raw.seq) || 0 };
  } catch {
    return { seq: 0 };
  }
}

function saveMeta(metaPath, meta) {
  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
}

export function loadBgRegistry(slotDir) {
  const file = path.join(slotDir, 'bg.json');
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveBgRegistry(slotDir, entries) {
  const file = path.join(slotDir, 'bg.json');
  fs.mkdirSync(slotDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(entries, null, 2) + '\n', 'utf8');
}

function isAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function signalProcessGroup(pid, sig) {
  if (!pid || pid <= 1) return false;
  let ok = false;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, sig);
      ok = true;
    } catch {
      // fall through to direct pid
    }
  }
  try {
    process.kill(pid, sig);
    ok = true;
  } catch {
    // already exited
  }
  return ok;
}

function checkDeadline(deadline) {
  if (!deadline) return;
  const ms = Date.parse(deadline);
  if (Number.isFinite(ms) && Date.now() > ms) {
    throw new Error(`wall-clock deadline (${deadline}) has passed`);
  }
}

export function buildSlotEnv(slotDir, { slot, runDir, repoDir = '', binDir = '', proxyUrl = '', extraEnv = {} }) {
  const homeDir = path.join(slotDir, 'home');
  const tmpDir = path.join(slotDir, 'tmp');
  const binStubDir = path.join(slotDir, 'bin');
  const pathParts = [binStubDir];
  if (binDir) pathParts.push(binDir);
  if (process.env.PATH) pathParts.push(process.env.PATH);

  const env = {
    ...process.env,
    ...extraEnv,
    HOME: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
    XDG_STATE_HOME: path.join(homeDir, '.local', 'state'),
    XDG_CACHE_HOME: path.join(homeDir, '.cache'),
    TMPDIR: tmpDir,
    PATH: pathParts.join(path.delimiter),
    PTAL_SLOT: slot,
    PTAL_RUN_DIR: runDir,
    PTAL_SLOT_DIR: slotDir,
  };
  if (repoDir) env.PTAL_REPO_DIR = repoDir;
  if (proxyUrl) {
    env.HTTP_PROXY = proxyUrl;
    env.http_proxy = proxyUrl;
    env.PTAL_UPSTREAM_URL = proxyUrl;
  }
  return env;
}

function writeTranscript(transcriptsDir, runDir, seq, label, payload) {
  fs.mkdirSync(transcriptsDir, { recursive: true });
  const filename = `${String(seq).padStart(3, '0')}-${slugify(label, 'cmd')}.transcript.json`;
  const abs = path.join(transcriptsDir, filename);
  fs.writeFileSync(abs, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return runDir ? path.relative(runDir, abs) : abs;
}

function splitCommandArgs(args) {
  const sep = args.indexOf('--');
  if (sep >= 0) {
    return { flagArgs: args.slice(0, sep), cmd: args.slice(sep + 1) };
  }
  const flagArgs = [];
  let i = 0;
  while (i < args.length && args[i].startsWith('--')) {
    const flag = args[i];
    flagArgs.push(flag);
    if (['--cwd', '--stdin', '--timeout', '--save', '--env', '--send', '--sigint-after', '--gap-ms'].includes(flag) && args[i + 1] !== undefined) {
      flagArgs.push(args[++i]);
    }
    i++;
  }
  return { flagArgs, cmd: args.slice(i) };
}

function parseExtraEnv(flagArgs) {
  const env = {};
  for (let i = 0; i < flagArgs.length; i++) {
    if (flagArgs[i] === '--env' && flagArgs[i + 1]) {
      const pair = flagArgs[++i];
      const eq = pair.indexOf('=');
      if (eq > 0) env[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
  }
  return env;
}

function execOneCommand(cmd, { cwd, env, stdinText = '', timeoutMs = 30_000, secretValues = [] }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(cmd[0], cmd.slice(1), {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      signalProcessGroup(child.pid, 'SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (chunk) => outChunks.push(chunk));
    child.stderr.on('data', (chunk) => errChunks.push(chunk));
    if (stdinText) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: 127,
        signal: null,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: scrubSecrets(err.message, secretValues),
        stdoutTruncated: false,
        stderrTruncated: false,
      });
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const outRaw = scrubSecrets(Buffer.concat(outChunks).toString('utf8'), secretValues);
      const errRaw = scrubSecrets(Buffer.concat(errChunks).toString('utf8'), secretValues);
      const outCap = capText(outRaw);
      const errCap = capText(errRaw);
      resolve({
        exitCode: code === null ? (timedOut ? 124 : 1) : code,
        signal: signal || null,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: outCap.text,
        stderr: errCap.text,
        stdoutTruncated: outCap.truncated,
        stderrTruncated: errCap.truncated,
      });
    });
  });
}

function hasPython3() {
  if (process.platform === 'win32') return false;
  const r = spawnSync('which', ['python3'], { encoding: 'utf8' });
  return r.status === 0 && Boolean(r.stdout.trim());
}

const PYTHON_PTY_HELPER = `
import os, pty, select, signal, subprocess, sys, time
argv = sys.argv[1:]
master, slave = pty.openpty()
proc = subprocess.Popen(argv, stdin=slave, stdout=slave, stderr=slave, close_fds=True, start_new_session=True)
os.close(slave)
def forward_sig(signum, _frame):
    try:
        os.killpg(proc.pid, signum)
    except OSError:
        pass
signal.signal(signal.SIGINT, forward_sig)
signal.signal(signal.SIGTERM, forward_sig)
stdin_fd = sys.stdin.fileno()
stdin_open = True
while True:
    rlist = [master] + ([stdin_fd] if stdin_open else [])
    try:
        ready, _, _ = select.select(rlist, [], [], 0.05)
    except InterruptedError:
        continue
    if master in ready:
        try:
            data = os.read(master, 4096)
            if not data:
                break
            os.write(sys.stdout.fileno(), data)
        except OSError:
            break
    if stdin_open and stdin_fd in ready:
        try:
            inp = os.read(stdin_fd, 4096)
            if not inp:
                stdin_open = False
            else:
                os.write(master, inp)
        except OSError:
            stdin_open = False
    if proc.poll() is not None:
        # Drain remaining buffered PTY output
        while True:
            r, _, _ = select.select([master], [], [], 0.05)
            if not r:
                break
            try:
                data = os.read(master, 4096)
                if not data:
                    break
                os.write(sys.stdout.fileno(), data)
            except OSError:
                break
        break
os.close(master)
code = proc.wait()
sys.exit(code if code >= 0 else 128 + (-code))
`;

function execPtyCommand(cmd, { cwd, env, sendText = '', sigintAfterMs = 0, timeoutMs = 30_000, secretValues = [] }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const usePyPty = hasPython3();
    const spawnBin = usePyPty ? 'python3' : cmd[0];
    const spawnArgs = usePyPty ? ['-c', PYTHON_PTY_HELPER, ...cmd] : cmd.slice(1);

    const child = spawn(spawnBin, spawnArgs, {
      cwd,
      env: { ...env, TERM: env.TERM || 'xterm-256color' },
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      signalProcessGroup(child.pid, 'SIGKILL');
    }, timeoutMs);

    let sigintTimer = null;
    if (sigintAfterMs > 0) {
      sigintTimer = setTimeout(() => {
        signalProcessGroup(child.pid, 'SIGINT');
      }, sigintAfterMs);
    }

    child.stdout.on('data', (chunk) => outChunks.push(chunk));
    child.stderr.on('data', (chunk) => errChunks.push(chunk));

    if (sendText) {
      setTimeout(() => {
        try {
          child.stdin.write(sendText);
          if (!sigintAfterMs) child.stdin.end();
        } catch {
          // ignore if process already exited
        }
      }, 150);
    } else if (!sigintAfterMs) {
      child.stdin.end();
    }

    child.on('error', (err) => {
      clearTimeout(timer);
      if (sigintTimer) clearTimeout(sigintTimer);
      resolve({
        exitCode: 127,
        signal: null,
        timedOut,
        ptyBackend: usePyPty ? 'python-pty' : 'pipe',
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: scrubSecrets(err.message, secretValues),
      });
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (sigintTimer) clearTimeout(sigintTimer);
      const outCap = capText(scrubSecrets(Buffer.concat(outChunks).toString('utf8'), secretValues));
      const errCap = capText(scrubSecrets(Buffer.concat(errChunks).toString('utf8'), secretValues));
      resolve({
        exitCode: code === null ? (timedOut ? 124 : 1) : code,
        signal: signal || null,
        timedOut,
        ptyBackend: usePyPty ? 'python-pty' : 'pipe',
        durationMs: Date.now() - startedAt,
        stdout: outCap.text,
        stderr: errCap.text,
        stdoutTruncated: outCap.truncated,
        stderrTruncated: errCap.truncated,
      });
    });
  });
}

function walkFiles(roots) {
  const entries = {};
  let count = 0;
  function walk(root, prefix) {
    if (!fs.existsSync(root)) return;
    const stack = [root];
    while (stack.length && count < MAX_SNAPSHOT_FILES) {
      const dir = stack.pop();
      let items;
      try {
        items = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const item of items) {
        if (count >= MAX_SNAPSHOT_FILES) break;
        if (item.name === '.git' || item.name === 'node_modules') continue;
        const abs = path.join(dir, item.name);
        const rel = `${prefix}/${path.relative(root, abs)}`;
        if (item.isDirectory()) {
          stack.push(abs);
        } else if (item.isFile()) {
          count++;
          const stat = fs.statSync(abs);
          const hash = crypto
            .createHash('sha256')
            .update(fs.readFileSync(abs))
            .digest('hex')
            .slice(0, 16);
          entries[rel] = { size: stat.size, sha256: hash };
        }
      }
    }
  }
  for (const [prefix, dir] of roots) walk(dir, prefix);
  return { entries, truncated: count >= MAX_SNAPSHOT_FILES };
}

function diffSnapshots(a, b) {
  const added = [];
  const modified = [];
  const deleted = [];
  for (const [file, info] of Object.entries(b)) {
    if (!a[file]) added.push(file);
    else if (a[file].sha256 !== info.sha256 || a[file].size !== info.size) modified.push(file);
  }
  for (const file of Object.keys(a)) {
    if (!b[file]) deleted.push(file);
  }
  return { added: added.sort(), modified: modified.sort(), deleted: deleted.sort() };
}

async function handleSync(controlUrl, slot, args) {
  if (!controlUrl) throw new Error('drive sync requires --control-url');
  const action = args[0];
  const name = args[1];
  if (action !== 'signal' && action !== 'wait') {
    throw new Error('usage: sync signal <name> | sync wait <name> [--timeout <ms>]');
  }
  if (!name) throw new Error(`sync ${action} requires a signal name`);
  const payload = { slot, name };
  if (action === 'wait') {
    const t = getArg(args, '--timeout', '');
    if (t) payload.timeoutMs = Number(t);
  }
  const res = await fetch(`${controlUrl.replace(/\/+$/, '')}/_ptal/sync/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(text || `sync ${action} failed (${res.status})`);
  return text.trim() || `sync ${action} ${name} ok`;
}

export async function runCliCommand(opts, cmdArgs) {
  const {
    slot,
    slotDir,
    transcriptsDir,
    runDir,
    repoDir = '',
    binDir = '',
    proxyUrl = '',
    controlUrl = '',
    deadline = '',
    secretNames = [],
    baseEnv = {},
  } = opts;
  const workDir = path.join(slotDir, 'work');
  const homeDir = path.join(slotDir, 'home');
  const metaPath = path.join(slotDir, 'cli-meta.json');
  const [cmd = 'help', ...rest] = cmdArgs;

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    return { output: CLI_DRIVE_HELP };
  }

  if (cmd === 'env') {
    return {
      output: JSON.stringify(
        {
          slot,
          slotDir,
          homeDir,
          workDir,
          tmpDir: path.join(slotDir, 'tmp'),
          envScript: path.join(slotDir, 'env.sh'),
          transcriptsDir,
          proxyUrl: proxyUrl || null,
        },
        null,
        2,
      ),
    };
  }

  if (cmd === 'run') {
    checkDeadline(deadline);
    const { flagArgs, cmd: argv } = splitCommandArgs(rest);
    if (!argv.length) throw new Error('usage: run [options] -- <cmd...>');
    const cwdArg = getArg(flagArgs, '--cwd', '');
    const cwd = cwdArg ? path.resolve(workDir, cwdArg) : workDir;
    const stdinText = getArg(flagArgs, '--stdin', '');
    const timeoutMs = Number(getArg(flagArgs, '--timeout', '30000')) || 30_000;
    const saveName = getArg(flagArgs, '--save', '');
    const extraEnv = { ...baseEnv, ...parseExtraEnv(flagArgs) };
    const env = buildSlotEnv(slotDir, { slot, runDir, repoDir, binDir, proxyUrl, extraEnv });
    const secretValues = collectSecretValues(env, secretNames);

    const res = await execOneCommand(argv, { cwd, env, stdinText, timeoutMs, secretValues });
    const meta = loadMeta(metaPath);
    const seq = ++meta.seq;
    saveMeta(metaPath, meta);

    const saved = writeTranscript(transcriptsDir, runDir, seq, saveName || argv.slice(0, 2).join('-'), {
      kind: 'cli',
      slot,
      ts: new Date().toISOString(),
      command: argv.map((a) => scrubSecrets(a, secretValues)),
      cwd,
      ...res,
    });

    const lines = [
      `exit=${res.exitCode}${res.signal ? ` signal=${res.signal}` : ''}${res.timedOut ? ' (timeout)' : ''} (${res.durationMs}ms) [transcript: ${saved}]`,
    ];
    if (res.stdout) lines.push(res.stdout.slice(0, MAX_DISPLAY_OUTPUT));
    if (res.stderr) lines.push(`[stderr]\n${res.stderr.slice(0, MAX_DISPLAY_OUTPUT)}`);
    return { output: lines.join('\n'), result: { ...res, transcript: saved } };
  }

  if (cmd === 'pty') {
    checkDeadline(deadline);
    const { flagArgs, cmd: argv } = splitCommandArgs(rest);
    if (!argv.length) throw new Error('usage: pty [options] -- <cmd...>');
    const cwdArg = getArg(flagArgs, '--cwd', '');
    const cwd = cwdArg ? path.resolve(workDir, cwdArg) : workDir;
    const sendText = getArg(flagArgs, '--send', '').replace(/\\n/g, '\n').replace(/\\r/g, '\r');
    const sigintAfterMs = Number(getArg(flagArgs, '--sigint-after', '0')) || 0;
    const timeoutMs = Number(getArg(flagArgs, '--timeout', '30000')) || 30_000;
    const saveName = getArg(flagArgs, '--save', '');
    const extraEnv = { ...baseEnv, ...parseExtraEnv(flagArgs) };
    const env = buildSlotEnv(slotDir, { slot, runDir, repoDir, binDir, proxyUrl, extraEnv });
    const secretValues = collectSecretValues(env, secretNames);

    const res = await execPtyCommand(argv, { cwd, env, sendText, sigintAfterMs, timeoutMs, secretValues });
    const meta = loadMeta(metaPath);
    const seq = ++meta.seq;
    saveMeta(metaPath, meta);

    const saved = writeTranscript(transcriptsDir, runDir, seq, saveName || `pty-${argv[0]}`, {
      kind: 'pty',
      slot,
      ts: new Date().toISOString(),
      command: argv.map((a) => scrubSecrets(a, secretValues)),
      cwd,
      ...res,
    });
    const lines = [
      `pty(${res.ptyBackend}) exit=${res.exitCode}${res.signal ? ` signal=${res.signal}` : ''} (${res.durationMs}ms) [transcript: ${saved}]`,
    ];
    if (res.stdout) lines.push(res.stdout.slice(0, MAX_DISPLAY_OUTPUT));
    if (res.stderr) lines.push(`[stderr]\n${res.stderr.slice(0, MAX_DISPLAY_OUTPUT)}`);
    return { output: lines.join('\n'), result: { ...res, transcript: saved } };
  }

  if (cmd === 'race') {
    checkDeadline(deadline);
    const count = Math.min(32, Math.max(2, Number(rest[0]) || 2));
    const { flagArgs, cmd: argv } = splitCommandArgs(rest.slice(1));
    if (!argv.length) throw new Error('usage: race <count> [options] -- <cmd...>');
    const cwdArg = getArg(flagArgs, '--cwd', '');
    const cwd = cwdArg ? path.resolve(workDir, cwdArg) : workDir;
    const gapMs = Math.max(0, Number(getArg(flagArgs, '--gap-ms', '0')) || 0);
    const timeoutMs = Number(getArg(flagArgs, '--timeout', '30000')) || 30_000;
    const saveName = getArg(flagArgs, '--save', '');
    const extraEnv = { ...baseEnv, ...parseExtraEnv(flagArgs) };
    const env = buildSlotEnv(slotDir, { slot, runDir, repoDir, binDir, proxyUrl, extraEnv });
    const secretValues = collectSecretValues(env, secretNames);

    const tasks = [];
    for (let i = 0; i < count; i++) {
      if (gapMs > 0 && i > 0) await new Promise((r) => setTimeout(r, gapMs));
      tasks.push(execOneCommand(argv, { cwd, env, timeoutMs, secretValues }));
    }
    const results = await Promise.all(tasks);
    const meta = loadMeta(metaPath);
    const seq = ++meta.seq;
    saveMeta(metaPath, meta);
    const saved = writeTranscript(transcriptsDir, runDir, seq, saveName || `race-${count}-${argv[0]}`, {
      kind: 'cli-race',
      slot,
      ts: new Date().toISOString(),
      count,
      gapMs,
      command: argv.map((a) => scrubSecrets(a, secretValues)),
      cwd,
      results,
    });
    const byExit = {};
    for (const r of results) {
      byExit[r.exitCode] = (byExit[r.exitCode] || 0) + 1;
    }
    const summary = Object.entries(byExit)
      .map(([k, v]) => `exit(${k})x${v}`)
      .join(', ');
    return { output: `race ${count}x ${argv[0]}: ${summary} [transcript: ${saved}]`, result: { byExit, transcript: saved, results } };
  }

  if (cmd === 'bg') {
    const sub = rest[0] || 'list';
    const entries = loadBgRegistry(slotDir);
    if (sub === 'list') {
      const live = entries.map((e) => ({ id: e.id, pid: e.pid, alive: isAlive(e.pid), logPath: e.logPath, cmd: e.cmd }));
      return { output: JSON.stringify(live, null, 2) };
    }
    if (sub === 'start') {
      checkDeadline(deadline);
      const id = rest[1];
      if (!id || id.startsWith('--')) throw new Error('usage: bg start <id> [--cwd <dir>] -- <cmd...>');
      const { flagArgs, cmd: argv } = splitCommandArgs(rest.slice(2));
      if (!argv.length) throw new Error('usage: bg start <id> [--cwd <dir>] -- <cmd...>');
      const cwdArg = getArg(flagArgs, '--cwd', '');
      const cwd = cwdArg ? path.resolve(workDir, cwdArg) : workDir;
      const extraEnv = { ...baseEnv, ...parseExtraEnv(flagArgs) };
      const env = buildSlotEnv(slotDir, { slot, runDir, repoDir, binDir, proxyUrl, extraEnv });
      const logPath = path.join(slotDir, `bg-${slugify(id, 'daemon')}.log`);
      const fd = fs.openSync(logPath, 'a');
      const child = spawn(argv[0], argv.slice(1), {
        cwd,
        env,
        detached: true,
        stdio: ['ignore', fd, fd],
      });
      child.unref();
      fs.closeSync(fd);

      const next = entries.filter((e) => e.id !== id);
      next.push({
        id,
        pid: child.pid,
        groupPids: [child.pid],
        cmd: argv,
        cwd,
        logPath,
        startedAt: new Date().toISOString(),
      });
      saveBgRegistry(slotDir, next);
      return { output: `bg started ${id} (pid ${child.pid}, log ${logPath})` };
    }
    if (sub === 'logs') {
      const id = rest[1];
      const entry = entries.find((e) => e.id === id);
      if (!entry) throw new Error(`unknown bg id "${id}"`);
      const tail = Number(getArg(rest, '--tail', '80')) || 80;
      const raw = fs.existsSync(entry.logPath) ? fs.readFileSync(entry.logPath, 'utf8') : '';
      const secretValues = collectSecretValues(process.env, secretNames);
      const lines = scrubSecrets(raw, secretValues).trim().split('\n').filter(Boolean);
      return { output: lines.slice(-tail).join('\n') || '(empty log)' };
    }
    if (sub === 'signal') {
      const id = rest[1];
      const sig = rest[2] || 'SIGTERM';
      const entry = entries.find((e) => e.id === id);
      if (!entry) throw new Error(`unknown bg id "${id}"`);
      const ok = signalProcessGroup(entry.pid, sig);
      return { output: ok ? `sent ${sig} to ${id} (pid ${entry.pid})` : `${id} (pid ${entry.pid}) not running` };
    }
    if (sub === 'stop') {
      const id = rest[1];
      const entry = entries.find((e) => e.id === id);
      if (!entry) throw new Error(`unknown bg id "${id}"`);
      signalProcessGroup(entry.pid, 'SIGTERM');
      const deadlineMs = Date.now() + 3000;
      while (Date.now() < deadlineMs && isAlive(entry.pid)) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
      if (isAlive(entry.pid)) signalProcessGroup(entry.pid, 'SIGKILL');
      saveBgRegistry(slotDir, entries.filter((e) => e.id !== id));
      return { output: `bg stopped ${id}` };
    }
    throw new Error(`unknown bg subcommand "${sub}"`);
  }

  if (cmd === 'fs-snapshot') {
    const label = slugify(rest[0] || 'snap', 'snap');
    const snapDir = path.join(slotDir, 'snapshots');
    fs.mkdirSync(snapDir, { recursive: true });
    const data = walkFiles([
      ['work', workDir],
      ['home', homeDir],
    ]);
    const dest = path.join(snapDir, `${label}.json`);
    fs.writeFileSync(dest, JSON.stringify({ label, ts: new Date().toISOString(), ...data }, null, 2) + '\n', 'utf8');
    return { output: `snapshot "${label}" saved (${Object.keys(data.entries).length} files)` };
  }

  if (cmd === 'fs-diff') {
    const labelA = slugify(rest[0] || '', '');
    if (!labelA) throw new Error('usage: fs-diff <labelA> [labelB]');
    const snapDir = path.join(slotDir, 'snapshots');
    const fileA = path.join(snapDir, `${labelA}.json`);
    if (!fs.existsSync(fileA)) throw new Error(`snapshot "${labelA}" not found`);
    const snapA = JSON.parse(fs.readFileSync(fileA, 'utf8')).entries;
    let snapB;
    if (rest[1]) {
      const fileB = path.join(snapDir, `${slugify(rest[1], '')}.json`);
      if (!fs.existsSync(fileB)) throw new Error(`snapshot "${rest[1]}" not found`);
      snapB = JSON.parse(fs.readFileSync(fileB, 'utf8')).entries;
    } else {
      snapB = walkFiles([
        ['work', workDir],
        ['home', homeDir],
      ]).entries;
    }
    const diff = diffSnapshots(snapA, snapB);
    return { output: JSON.stringify(diff, null, 2), result: diff };
  }

  if (cmd === 'sync') {
    return { output: await handleSync(controlUrl, slot, rest) };
  }

  if (cmd === 'note') {
    const jsonVal = getArg(rest, '--json', '');
    let record;
    if (jsonVal) {
      record = JSON.parse(jsonVal);
    } else {
      const text = rest.join(' ').trim();
      if (!text) throw new Error('note requires text or --json <object>');
      record = { note: text };
    }
    const saved = appendFinding(runDir, record, { slot });
    return { output: `recorded finding ${saved.id} in ${path.join(runDir, 'findings.jsonl')}` };
  }

  throw new Error(`Unknown cli drive command "${cmd}". Run "drive help" for usage.`);
}

/** Initialize the isolated sandbox, `env.sh`, browser stubs, and `drive` wrapper for a CLI slot. */
export function initCliSlotSandbox(slot, { runDir, config, controlUrl = '', proxyUrl = '', deadline = '' }) {
  const slotDir = path.join(runDir, 'slots', slot.id);
  const homeDir = path.join(slotDir, 'home');
  const tmpDir = path.join(slotDir, 'tmp');
  const workDir = path.join(slotDir, 'work');
  const binStubDir = path.join(slotDir, 'bin');
  const transcriptsDir = path.join(runDir, 'transcripts', slot.id);

  for (const dir of [slotDir, homeDir, tmpDir, workDir, binStubDir, transcriptsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  try {
    fs.chmodSync(slotDir, 0o700);
  } catch {
    // ignore on platforms without POSIX chmod
  }

  const target = config?.target || {};
  if (target.stubBrowser !== false) {
    const logFile = path.join(slotDir, 'browser-opens.log');
    const stub = [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> ${shellQuote(logFile)}`,
      'echo "ptal stub browser: skipped opening $*" >&2',
      'exit 1',
      '',
    ].join('\n');
    for (const name of ['xdg-open', 'open']) {
      fs.writeFileSync(path.join(binStubDir, name), stub, { mode: 0o700 });
    }
  }

  const pathPrefix = [binStubDir, target.binDir || ''].filter(Boolean).join(path.delimiter);
  const envLines = [
    `# Sourceable isolated environment for PTAL CLI slot "${slot.id}"`,
    `export PTAL_SLOT=${shellQuote(slot.id)}`,
    `export PTAL_RUN_DIR=${shellQuote(runDir)}`,
    `export PTAL_SLOT_DIR=${shellQuote(slotDir)}`,
    `export PTAL_REPO_DIR=${shellQuote(target.cwd || config?.baseDir || process.cwd())}`,
    `export HOME=${shellQuote(homeDir)}`,
    `export XDG_CONFIG_HOME=${shellQuote(path.join(homeDir, '.config'))}`,
    `export XDG_DATA_HOME=${shellQuote(path.join(homeDir, '.local', 'share'))}`,
    `export XDG_STATE_HOME=${shellQuote(path.join(homeDir, '.local', 'state'))}`,
    `export XDG_CACHE_HOME=${shellQuote(path.join(homeDir, '.cache'))}`,
    `export TMPDIR=${shellQuote(tmpDir)}`,
    `export PATH=${shellQuote(pathPrefix)}:"$PATH"`,
  ];
  if (proxyUrl) {
    envLines.push(`export HTTP_PROXY=${shellQuote(proxyUrl)}`);
    envLines.push(`export http_proxy=${shellQuote(proxyUrl)}`);
    envLines.push(`export PTAL_UPSTREAM_URL=${shellQuote(proxyUrl)}`);
  }
  for (const [k, v] of Object.entries(target.env || {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      envLines.push(`export ${k}=${shellQuote(String(v))}`);
    }
  }
  const envScript = path.join(slotDir, 'env.sh');
  fs.writeFileSync(envScript, envLines.join('\n') + '\n', { mode: 0o600 });
  if (target.env && Object.keys(target.env).length) {
    fs.writeFileSync(path.join(slotDir, 'slot-env.json'), JSON.stringify(target.env, null, 2) + '\n', { mode: 0o600 });
  }

  const driverFile = path.resolve(new URL(import.meta.url).pathname);
  const args = [
    '--slot', slot.id,
    '--slot-dir', slotDir,
    '--transcripts-dir', transcriptsDir,
    '--run-dir', runDir,
    '--repo-dir', target.cwd || config?.baseDir || process.cwd(),
  ];
  if (target.binDir) args.push('--bin-dir', target.binDir);
  if (proxyUrl) args.push('--proxy-url', proxyUrl);
  if (controlUrl) args.push('--control-url', controlUrl);
  if (deadline) args.push('--deadline', deadline);
  if (Array.isArray(config?.secrets) && config.secrets.length) {
    args.push('--secrets', config.secrets.join(','));
  }

  const script = path.join(slotDir, 'drive');
  fs.writeFileSync(
    script,
    [
      '#!/bin/sh',
      `# Drives the isolated CLI slot "${slot.id}" (HOME=${homeDir}).`,
      `# Transcripts go to ${transcriptsDir}. Sourceable env: ${envScript}`,
      `exec ${shellQuote(process.execPath)} ${shellQuote(driverFile)} ${args.map(shellQuote).join(' ')} -- "$@"`,
      '',
    ].join('\n'),
    { mode: 0o700 },
  );

  return {
    id: slot.id,
    script,
    envScript,
    slotDir,
    homeDir,
    workDir,
    tmpDir,
    transcriptsDir,
  };
}

async function main() {
  const raw = process.argv.slice(2);
  const sep = raw.indexOf('--');
  const flagArgs = sep >= 0 ? raw.slice(0, sep) : raw;
  const cmdArgs = sep >= 0 ? raw.slice(sep + 1) : [];

  let baseEnv = {};
  const slotEnvFile = path.join(getArg(flagArgs, '--slot-dir', process.cwd()), 'slot-env.json');
  if (fs.existsSync(slotEnvFile)) {
    try {
      baseEnv = JSON.parse(fs.readFileSync(slotEnvFile, 'utf8')) || {};
    } catch {
      baseEnv = {};
    }
  }
  const opts = {
    slot: getArg(flagArgs, '--slot', 'cli'),
    slotDir: getArg(flagArgs, '--slot-dir', process.cwd()),
    transcriptsDir: getArg(flagArgs, '--transcripts-dir', path.join(process.cwd(), 'transcripts')),
    runDir: getArg(flagArgs, '--run-dir', process.cwd()),
    repoDir: getArg(flagArgs, '--repo-dir', ''),
    binDir: getArg(flagArgs, '--bin-dir', ''),
    proxyUrl: getArg(flagArgs, '--proxy-url', ''),
    controlUrl: getArg(flagArgs, '--control-url', ''),
    deadline: getArg(flagArgs, '--deadline', ''),
    baseEnv,
    secretNames: getArg(flagArgs, '--secrets', '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };

  try {
    const res = await runCliCommand(opts, cmdArgs);
    if (res?.output) console.log(res.output);
  } catch (err) {
    console.error(`[ptal cli-driver] ${err.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
