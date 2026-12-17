import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { chromium } from 'playwright-core';

// A clean checkout can run the suite without a production pairing directory.
if (!process.env.TERRA_PAIRING_URL && !existsSync(new URL('../pairing.local', import.meta.url)))
  process.env.TERRA_PAIRING_URL = 'wss://pairing.invalid/';
await import('../build.mjs');
const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const errors = [];
mkdirSync('build/test', { recursive: true });
try {
  const js = readFileSync('build/web/app.js', 'utf8');
  assert.doesNotMatch(
    js,
    /验收会话|调试会话|测试项目 A|测试项目 B|高级设置|测试连接|保存地址|扫码配对|清除设置/,
  );
  assert.deepEqual(readdirSync('build/web').sort(), [
    'NOTICES.txt',
    'app.js',
    'index.html',
    'markdown.js',
    'styles.css',
  ]);
  for (const [width, height] of [
    [320, 568],
    [360, 720],
    [390, 844],
    [430, 930],
    [412, 365],
    [844, 390],
  ]) {
    const page = await browser.newPage({
      viewport: { width, height },
      hasTouch: true,
      isMobile: true,
      locale: 'zh-CN',
    });
    page.setDefaultTimeout(3500);
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('websocket', () => errors.push('unexpected network connection'));
    page.on('request', (r) => {
      if (!/^(file:|blob:|data:)/.test(r.url())) errors.push('unexpected request');
    });
    await page.goto(new URL('../build/web/index.html', import.meta.url).href);
    const input = page.getByLabel('6 位配对码');
    const pair = page.getByRole('button', { name: '配对', exact: true });
    await input.waitFor();
    assert.equal(await page.locator('input,textarea').count(), 1);
    assert.equal(await input.getAttribute('inputmode'), 'numeric');
    assert.equal(await page.locator('button').count(), 1);
    assert.equal(await page.locator('.nav,.roomline,.bar svg,.relay-row').count(), 0);
    assert.equal(await page.locator('.pin-box span').count(), 6);
    assert.equal(await pair.isDisabled(), true);
    const overflow = await page.evaluate(() =>
      [...document.querySelectorAll('main,form,.pin-box,.pin-box span,.btn')].some((n) => {
        const r = n.getBoundingClientRect();
        return r.left < -1 || r.right > innerWidth + 1 || r.width < 1;
      }),
    );
    assert.equal(overflow, false);
    await page.screenshot({ path: 'build/test/pin-' + width + 'x' + height + '.png' });
    await input.fill('非数字12-345');
    assert.equal(await input.inputValue(), '12345');
    assert.ok(await pair.isDisabled());
    await input.fill('0 1 2 3 4 5 6 7');
    assert.equal(await input.inputValue(), '012345');
    assert.ok(await pair.isEnabled());
    await page.reload();
    assert.equal(await input.inputValue(), '');
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
    await page.close();
  }
  assert.deepEqual(errors, []);
  console.log('PASS six Android layouts, single numeric field, no preview content, network or saved PIN');
} finally {
  await browser.close();
}
