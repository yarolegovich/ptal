#!/usr/bin/env node
/**
 * Example E2E smoke script for the skill-driven PTAL workflow:
 *   ptal start -> direct Playwright across isolated proxy slots ->
 *   ptal faults fail-next -> write report-input.json -> ptal report -> ptal stop.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exampleDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(exampleDir, '../..');
const cli = path.join(repoRoot, 'bin/ptal.mjs');
const configPath = path.join(exampleDir, 'ptal.config.mjs');

function run(command, args) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: repoRoot });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      process.stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function must(command, args) {
  const result = await run(command, args);
  if (result.code !== 0) {
    throw new Error(`${path.basename(command)} ${args.join(' ')} exited ${result.code}`);
  }
  return result;
}

function ptal(args) {
  return must(process.execPath, [cli, ...args]);
}

function readRunInfo() {
  const statePath = path.join(exampleDir, '.ptal', 'runs', 'state.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(state.manifestPath, 'utf8'));
  const byId = new Map(manifest.slots.map((slot) => [slot.id, slot]));
  for (const id of ['user-primary', 'chaos-network', 'iphone-se']) {
    if (!byId.get(id)?.url) throw new Error(`manifest is missing a slot URL for ${id}`);
  }
  return { runDir: state.runDir, slots: byId };
}

async function main() {
  let playwright;
  try {
    playwright = await import('playwright');
  } catch {
    throw new Error('playwright is required to run examples/buggy-shop/run-ci.mjs');
  }

  await ptal(['stop', '--config', configPath]).catch(() => {});
  let started = false;
  let browser;
  try {
    console.log('\n=== ptal start ===\n');
    await ptal(['start', '--config', configPath, '--fault-preset', 'off', '--skip-seed']);
    started = true;

    const { runDir, slots } = readRunInfo();
    const shotPath = (slotId, name) => {
      const file = path.join(runDir, 'shots', slotId, `${name}.png`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      return file;
    };

    browser = await playwright.chromium.launch();

    console.log('\n=== drive user-primary (Playwright) ===\n');
    const primaryCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const primaryPage = await primaryCtx.newPage();
    await primaryPage.goto(slots.get('user-primary').url, { waitUntil: 'networkidle' });
    await primaryPage.getByText('Trail Mug').waitFor();
    const shot01 = shotPath('user-primary', '01-catalog');
    await primaryPage.screenshot({ path: shot01 });
    await primaryPage.getByRole('button', { name: 'Add to cart' }).click();
    await primaryPage.getByText('Added Trail Mug').waitFor();
    const cartText = (await primaryPage.locator('#cart-line').textContent())?.trim() || '';
    const shot02 = shotPath('user-primary', '02-stale-count');
    await primaryPage.screenshot({ path: shot02 });
    await primaryCtx.close();
    if (!/0/.test(cartText)) {
      throw new Error(`expected planted stale cart count bug, got "${cartText}"`);
    }

    console.log('\n=== ptal faults fail-next POST /api/checkout html-502 ===\n');
    await ptal(['faults', '--config', configPath, 'fail-next', 'POST', '/api/checkout', 'html-502']);

    console.log('\n=== drive chaos-network (Playwright) ===\n');
    const chaosCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const chaosPage = await chaosCtx.newPage();
    await chaosPage.goto(slots.get('chaos-network').url, { waitUntil: 'networkidle' });
    await chaosPage.getByText('Trail Mug').waitFor();
    await chaosPage.getByRole('button', { name: 'Checkout' }).click();
    await chaosPage.getByText('JSON parse crash').waitFor();
    const crashText = (await chaosPage.locator('#crash').textContent())?.trim() || '';
    const shot04 = shotPath('chaos-network', '04-html-502');
    await chaosPage.screenshot({ path: shot04 });
    await chaosCtx.close();

    console.log('\n=== drive iphone-se (Playwright) ===\n');
    const seCtx = await browser.newContext({ viewport: { width: 375, height: 667 } });
    const sePage = await seCtx.newPage();
    await sePage.goto(`${slots.get('iphone-se').url}/?fix=lift-cta`, { waitUntil: 'networkidle' });
    await sePage.getByText('Trail Mug').waitFor();
    const overflowPx = await sePage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    const shot06 = shotPath('iphone-se', '06-fix-iphone-se');
    await sePage.screenshot({ path: shot06 });
    await seCtx.close();
    if (overflowPx <= 0) {
      throw new Error(`expected horizontal overflow on iphone-se for ?fix=lift-cta, got ${overflowPx}px`);
    }

    const reportInputPath = path.join(runDir, 'report-input.json');
    const reportOutPath = path.join(runDir, 'report.html');
    fs.writeFileSync(
      reportInputPath,
      JSON.stringify(
        {
          title: 'Buggy Shop QA',
          cujs: [
            { id: 'add-to-cart', title: 'Add to cart updates badge', slot: 'user-primary', status: 'issue', notes: cartText },
            { id: 'checkout-502', title: 'Checkout handles HTML 502 gracefully', slot: 'chaos-network', status: 'issue', notes: crashText },
            { id: 'iphone-se-cta', title: 'Lifted CTA fits 375px viewport', slot: 'iphone-se', status: 'issue', notes: `${overflowPx}px overflow` },
          ],
          items: [
            {
              id: 'F-0001',
              severity: 'P1',
              title: 'Cart count stays at 0 after Add to cart succeeds',
              what: `POST /api/cart returned 200 and showed "Added Trail Mug", but #cart-line stayed "${cartText}".`,
              why: 'Shoppers see an empty cart after adding an item and retry or abandon checkout.',
              fix: 'Render `data.count` from the POST /api/cart response in `public/app.js:40`.',
              risks: 'Verify rapid double-clicks serialize or use latest server count.',
              decision: 'fix',
              evidence: ['shots/user-primary/01-catalog.png', 'shots/user-primary/02-stale-count.png', 'public/app.js:30-42'],
            },
            {
              id: 'F-0002',
              severity: 'P0',
              title: 'Checkout crashes with raw JSON parse error on HTML 502',
              what: `Under injected html-502 on POST /api/checkout, the UI printed "${crashText}" and threw an unhandled rejection.`,
              why: 'Upstream gateway outages expose raw parser errors instead of a retryable checkout failure message.',
              fix: 'Check `res.ok` and response `Content-Type` before calling `res.json()` in `public/app.js:44-56`.',
              risks: 'Keep valid 200 JSON responses unchanged.',
              decision: 'fix',
              evidence: ['shots/chaos-network/04-html-502.png', 'public/app.js:44-56'],
            },
            {
              id: 'F-0003',
              severity: 'P2',
              title: 'Proposed lift-cta fix overflows 375px viewport',
              what: `Opening /?fix=lift-cta on 375×667 overflows horizontally by ${overflowPx}px.`,
              why: 'A fix sized for 390px breaks narrow mobile screens.',
              fix: 'Use responsive width (`max-width: 100%`) instead of a fixed 384px sheet.',
              risks: 'Re-verify spacing on 375px and 390px viewports.',
              decision: 'fix',
              evidence: ['shots/iphone-se/06-fix-iphone-se.png', 'public/app.js:9-14'],
            },
          ],
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    console.log('\n=== ptal report ===\n');
    await ptal([
      'report',
      '--input',
      reportInputPath,
      '--run-dir',
      runDir,
      '--title',
      'Buggy Shop QA',
      '--out',
      reportOutPath,
      '--no-serve',
    ]);

    const html = fs.readFileSync(reportOutPath, 'utf8');
    if (!html.includes('F-0001') || !html.includes('F-0002') || !html.includes('data:image/png;base64,')) {
      throw new Error(`generated report at ${reportOutPath} is missing expected findings or screenshots`);
    }
    console.log(`\n[example] smoke run passed; report written to ${reportOutPath}\n`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (started) {
      console.log('\n=== ptal stop ===\n');
      await ptal(['stop', '--config', configPath]).catch((err) => {
        console.error(err.message);
      });
    }
  }
}

main().catch((err) => {
  console.error(`\n[example] ${err.message}`);
  process.exit(1);
});
