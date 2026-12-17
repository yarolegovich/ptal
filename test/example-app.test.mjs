import assert from 'node:assert/strict';
import test from 'node:test';

import { chromium } from 'playwright';

import { startShopServer } from '../examples/buggy-shop/server.mjs';
import { browserAuditLayout, resolveViewport } from '../src/driver.mjs';

function warnings(result, rule) {
  return result.warnings.filter((warning) => warning.rule === rule);
}

async function openViewport(browser, name) {
  const viewport = resolveViewport(name);
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: viewport.deviceScaleFactor,
    isMobile: viewport.isMobile,
    hasTouch: viewport.hasTouch,
  });
  const page = await context.newPage();
  return { context, page };
}

test('the demo app plants the layout bugs, the stale count, the JSON crash, and the iphone-se regression', async (t) => {
  const shop = await startShopServer();
  const browser = await chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close();
    await shop.close();
  });

  const phone = await openViewport(browser, 'iphone-15');
  t.after(() => phone.context.close());
  await phone.page.goto(shop.url, { waitUntil: 'networkidle' });

  const catalog = await phone.page.evaluate(browserAuditLayout, true);
  assert.equal(warnings(catalog, 'mid-word-wrap').some((warning) => String(warning.element).includes('BESTSELLER')), true, JSON.stringify(catalog.warnings));
  assert.equal(warnings(catalog, 'fixed-bar-occlusion').some((warning) => String(warning.element).includes('Place order')), true, JSON.stringify(catalog.warnings));
  assert.equal(warnings(catalog, 'horizontal-overflow').length, 0, JSON.stringify(catalog.warnings));

  await phone.page.getByRole('button', { name: 'Add to cart' }).click();
  await phone.page.getByText('Added Trail Mug').waitFor();
  assert.match(await phone.page.locator('#cart-line').innerText(), /^Cart count:\s*0$/);
  const cart = await phone.page.evaluate(async () => {
    const res = await fetch('/api/cart');
    return res.json();
  });
  assert.equal(cart.count, 1);

  await phone.page.route('**/api/checkout', (route) => {
    route.fulfill({
      status: 502,
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html><body><h1>502 Bad Gateway</h1></body></html>',
    });
  });
  await phone.page.getByRole('button', { name: 'Checkout' }).click();
  await phone.page.getByText(/JSON parse crash:/).waitFor();
  assert.match(await phone.page.locator('#crash').innerText(), /not valid JSON|Unexpected token|SyntaxError/);

  await phone.page.goto(`${shop.url}/?fix=lift-cta`, { waitUntil: 'networkidle' });
  const fixedPhone = await phone.page.evaluate(browserAuditLayout, true);
  assert.equal(warnings(fixedPhone, 'horizontal-overflow').length, 0, JSON.stringify(fixedPhone.warnings));
  assert.equal(
    warnings(fixedPhone, 'fixed-bar-occlusion').some((warning) => String(warning.element).includes('Place order')),
    false,
    JSON.stringify(fixedPhone.warnings),
  );

  const narrow = await openViewport(browser, 'iphone-se');
  t.after(() => narrow.context.close());
  await narrow.page.goto(shop.url, { waitUntil: 'networkidle' });
  const baseline = await narrow.page.evaluate(browserAuditLayout, true);
  assert.equal(warnings(baseline, 'fixed-bar-occlusion').length > 0, true, JSON.stringify(baseline.warnings));
  assert.equal(warnings(baseline, 'horizontal-overflow').length, 0, JSON.stringify(baseline.warnings));

  await narrow.page.goto(`${shop.url}/?fix=lift-cta`, { waitUntil: 'networkidle' });
  const regressed = await narrow.page.evaluate(browserAuditLayout, true);
  assert.equal(warnings(regressed, 'horizontal-overflow').length > 0, true, JSON.stringify(regressed.warnings));
});
