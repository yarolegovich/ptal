import assert from 'node:assert/strict';
import test from 'node:test';

import { chromium } from 'playwright';

import { browserAuditLayout, resolveViewport } from '../src/driver.mjs';

const VIEWPORT_META = '<meta name="viewport" content="width=device-width, initial-scale=1">';
const RESET = '<style>html,body{margin:0;padding:0}</style>';

function pageHtml({ wide = false, viewportMeta = true, body = '' } = {}) {
  const content =
    body ||
    (wide
      ? '<div id="wide-box" style="width:600px;height:40px">Wide</div>'
      : '<div id="fit-box" style="width:300px;height:40px">Fits</div>');
  return `<!doctype html><html><head>${viewportMeta ? VIEWPORT_META : ''}${RESET}</head><body>${content}</body></html>`;
}

function overflowWarnings(result) {
  return result.warnings.filter((w) => w.rule === 'horizontal-overflow');
}

test('iphone-15 flags a 600px box as horizontal-overflow and names the widest element', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());

  const iphone = resolveViewport('iphone-15');
  const context = await browser.newContext({
    viewport: { width: iphone.width, height: iphone.height },
    deviceScaleFactor: iphone.deviceScaleFactor,
    isMobile: iphone.isMobile,
    hasTouch: iphone.hasTouch,
  });
  const page = await context.newPage();

  async function audit(html, isMobile = true) {
    await page.setContent(html);
    return page.evaluate(browserAuditLayout, isMobile);
  }

  const fit = await audit(pageHtml());
  assert.deepEqual(overflowWarnings(fit), []);

  // 600px box on a 390px phone. Chromium grows the layout viewport to 600,
  // so scrollWidth > innerWidth is false and the device-width check has to fire.
  const wide = await audit(pageHtml({ wide: true }));
  const wideHits = overflowWarnings(wide);
  assert.equal(wideHits.length, 1, JSON.stringify(wide.warnings));
  assert.equal(wideHits[0].rule, 'horizontal-overflow');
  assert.equal(wideHits[0].element, 'div#wide-box');
  assert.match(wideHits[0].message, /div#wide-box/);
  assert.match(wideHits[0].message, /600px/);
  assert.equal(wideHits[0].rect.width, 600);

  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    clientWidth: document.documentElement.clientWidth,
    scale: window.visualViewport.scale,
  }));
  assert.ok(metrics.scrollWidth >= 600);
  assert.ok(metrics.clientWidth <= iphone.width);
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth + 2,
    `expected the layout viewport to absorb the 600px box, got ${JSON.stringify(metrics)}`,
  );

  // Name the widest offender when more than one element sticks out.
  const both = await audit(
    pageHtml({
      body: [
        '<div id="medium-box" style="width:500px;height:20px">Medium</div>',
        '<div id="wide-box" style="width:600px;height:40px">Wide</div>',
      ].join(''),
    }),
  );
  const bothHits = overflowWarnings(both);
  assert.equal(bothHits.length, 1, JSON.stringify(both.warnings));
  assert.equal(bothHits[0].element, 'div#wide-box');

  // Same width: name the inner element, not the stretched wrapper.
  const nested = await audit(
    pageHtml({
      body: '<div id="outer" style="width:600px"><div id="wide-box" style="width:600px;height:40px">Wide</div></div>',
    }),
  );
  assert.equal(overflowWarnings(nested)[0].element, 'div#wide-box');

  // No viewport meta has to be a fresh document: Chromium keeps a previous
  // width=device-width meta for later setContent calls in the same page.
  const zoomedPage = await context.newPage();
  await zoomedPage.setContent(pageHtml({ wide: true, viewportMeta: false }));
  const zoomed = await zoomedPage.evaluate(browserAuditLayout, true);
  const zoomedHits = overflowWarnings(zoomed);
  assert.equal(zoomedHits.length, 1, JSON.stringify(zoomed.warnings));
  assert.equal(zoomedHits[0].element, 'div#wide-box');
  assert.match(zoomedHits[0].message, /visualViewport scale 0\./);

  // scale < 1 is itself a page-level overflow, even when the box fits the layout viewport.
  const scaledPage = await context.newPage();
  await scaledPage.setContent(pageHtml());
  await scaledPage.evaluate(() => {
    const fake = {
      scale: 0.5,
      width: window.innerWidth,
      height: window.innerHeight,
      offsetLeft: 0,
      offsetTop: 0,
    };
    Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => fake });
  });
  const scaled = await scaledPage.evaluate(browserAuditLayout, true);
  const scaledHits = overflowWarnings(scaled);
  assert.ok(scaledHits.length >= 1, JSON.stringify(scaled.warnings));
  assert.equal(scaledHits[0].rule, 'horizontal-overflow');
  assert.match(scaledHits[0].message, /visualViewport scale 0\.5/);
});

test('desktop viewport still flags content wider than innerWidth', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());

  const desktop = resolveViewport('desktop-1440');
  const context = await browser.newContext({
    viewport: { width: desktop.width, height: desktop.height },
    deviceScaleFactor: desktop.deviceScaleFactor,
    isMobile: desktop.isMobile,
    hasTouch: desktop.hasTouch,
  });
  const page = await context.newPage();

  await page.setContent(pageHtml({ wide: true }));
  const fitting = await page.evaluate(browserAuditLayout, false);
  assert.deepEqual(overflowWarnings(fitting), []);

  await page.setContent(
    pageHtml({ body: '<div id="wide-box" style="width:2000px;height:40px">Wide</div>' }),
  );
  const wide = await page.evaluate(browserAuditLayout, false);
  const hits = overflowWarnings(wide);
  assert.equal(hits.length, 1, JSON.stringify(wide.warnings));
  assert.equal(hits[0].element, 'div#wide-box');
  assert.match(hits[0].message, /2000px/);
});
