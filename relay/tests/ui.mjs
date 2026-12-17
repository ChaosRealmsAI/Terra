// QA uses a disposable local TLS certificate and a fresh browser profile.
// This file never contacts a configured or public relay.
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { startRelay } from '../server/node.js';
import { waitFor } from './pair.js';
import { checkPhoneUI } from './product-phone.mjs';
import { checkMessages } from './markdown-ui.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { chromium } = createRequire(join(root, 'mobile/package.json'))('playwright-core');
const output = process.env.TERRA_RELAY_SHOTS;
if (output) mkdirSync(output, { recursive: true });
const temp = mkdtempSync(join(tmpdir(), 'terra-web-'));
const key = randomBytes(24).toString('base64url');
const errors = [];
let browser, relay, mobileCode;
const site = createServer((req, res) => {
  const p = String(req.url);
  if (p === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (!/^\/(mobile|desktop)\/[a-zA-Z0-9_.-]+$/.test(p)) {
    res.writeHead(404);
    res.end();
    return;
  }
  const [, type, name] = p.split('/');
  const file = join(root, type === 'desktop' ? 'dist' : 'mobile/build/web', name);
  const mime = {
    '.css': 'text/css',
    '.html': 'text/html',
    '.js': 'application/javascript',
    '.webp': 'image/webp',
  }[extname(name)];
  if (!mime || !existsSync(file)) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200, { 'content-type': mime });
  res.end(p === '/mobile/app.js' ? mobileCode : readFileSync(file));
});
const shot = async (page, name) => {
  if (output) await page.screenshot({ path: join(output, name + '.png') });
};
try {
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-subj',
      '/CN=localhost',
      '-days',
      '1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      'test.key',
      '-out',
      'test.crt',
    ],
    { cwd: temp, stdio: 'ignore' },
  );
  const tls = { cert: readFileSync(join(temp, 'test.crt')), key: readFileSync(join(temp, 'test.key')) };
  const pin = createHash('sha256')
    .update(new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64');
  await new Promise((ok) => site.listen(0, '127.0.0.1', ok));
  const origin = 'http://127.0.0.1:' + site.address().port;
  relay = await startRelay({ key, tls, origins: origin, path: '/my-relay', phoneCode: true });
  const url = 'wss://127.0.0.1:' + relay.port + '/my-relay';
  mobileCode = (
    await build({
      entryPoints: [join(root, 'mobile/src/main.jsx')],
      write: false,
      bundle: true,
      minify: true,
      jsx: 'automatic',
      target: 'chrome96',
      define: { __TERRA_PAIRING__: JSON.stringify(url), 'process.env.NODE_ENV': '"production"' },
    })
  ).outputFiles[0].contents;
  browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--disable-crashpad-for-testing', '--ignore-certificate-errors-spki-list=' + pin],
  });
  const desk = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1220, height: 800 } });
  const phone = await browser.newPage({
    locale: 'zh-CN',
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    viewport: { width: 360, height: 720 },
  });
  for (const page of [desk, phone]) {
    page.setDefaultTimeout(5500);
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('request', (req) => {
      if (
        !req.url().startsWith(origin) &&
        !req.url().startsWith('data:') &&
        !req.url().startsWith('blob:' + origin + '/')
      )
        errors.push('unexpected resource');
    });
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text().slice(0, 190));
    });
  }
  // Typed IPC fixture only; the separate Tauri + APK test covers SQLite and AI.
  await desk.addInitScript(() => {
    const rooms = ['山谷地图', '材质整理'].map((title, i) => ({
      id: 'r' + i,
      title,
      preview: '来自电脑',
      source: 'codex',
      state: 'done',
      at: 1700000000000,
    }));
    const history = [{ id: 'm1', role: 'ai', text: '从电脑读取的消息', at: 1700000000000 }];
    const defaults = { model: 'atlas', effort: 'medium', fast: false };
    const controls = {
      models: [
        { id: 'atlas', effort: 'medium', efforts: ['low', 'medium', 'high'], fast: false, default: true },
        { id: 'atlas-pro', effort: 'high', efforts: ['low', 'high', 'xhigh'], fast: true },
      ],
      source: 'codex',
      settings: {},
      defaults,
      version: 'v1',
      workspace: 'home',
      folder: 'Terra',
    };
    const question = { id: crypto.randomUUID(), title: '山谷地图', input: true };
    const aiTask = { id: crypto.randomUUID(), key: 'ai', kind: 'AI', state: 'done' };
    const task = {
      key: 'timer',
      kind: '定时任务',
      title: '每周检查',
      id: crypto.randomUUID(),
      state: 'scheduled',
    };
    const retry = { id: crypto.randomUUID(), stage: 'uncertain', title: '重新核对' };
    const sync = (window.syncFixture = {
      history,
      rooms,
      controls,
      questions: [],
      answer: null,
      retry: [],
      retries: 0,
      version: 3,
      refreshes: 0,
      creates: 0,
      work: crypto.randomUUID(),
      accounts: [
        { source: 'codex', state: 'ready', used: 24, resetsAt: 1800208800 },
        { source: 'wcodex', state: 'ready', used: 61, resetsAt: 1800520200 },
      ],
    });
    const media = new Map();
    let changed;
    sync.emit = () => changed();
    sync.ask = () => {
      sync.questions = [question];
      changed();
    };
    sync.fail = () => {
      sync.retry = [retry];
      changed();
    };
    window.__TAURI__ = {
      event: {
        listen: (name, fn) => {
          changed = fn;
          return new Promise(() => {});
        },
      },
      core: {
        invoke: async (cmd, { action: a } = {}) => {
          if (cmd !== 'dispatch') return null;
          if (a.type !== 'phone') throw Error('Wrong IPC');
          if (a.op === 'list') return { rooms, total: rooms.length, sync: sync.version, canDelete: true };
          if (a.op === 'rename' && a.manage) {
            rooms.find((r) => r.id === a.room).title = a.title;
            changed();
            return { ok: true };
          }
          if (a.op === 'delete' && a.manage && a.confirmed) {
            const i = rooms.findIndex((r) => r.id === a.room && r.at === a.at && r.title === a.title);
            if (i < 0) throw Error('stale');
            rooms.splice(i, 1);
            changed();
            return { ok: true };
          }
          if (a.op === 'quota') {
            if (a.refresh) sync.refreshes++;
            return { accounts: sync.accounts };
          }
          if (a.op === 'create') {
            sync.newSession = a.setup;
            sync.creates++;
            const id = crypto.randomUUID();
            rooms.unshift({ id, title: '新会话', source: a.setup.source, at: Date.now(), state: 'idle' });
            sync.newRoom = id;
            sync.newHistory = [];
            sync.newControls = {
              ...controls,
              ...a.setup,
              folder: a.setup.workspace === sync.work ? 'Terra' : '个人目录',
            };
            changed();
            return { room: id };
          }
          if (a.op === 'setup')
            return {
              sources: sync.accounts.map((ac) => ac.source),
              ...(sync.version >= 3 ? { accounts: sync.accounts } : {}),
              workspaces: [
                { id: 'home', name: '个人目录' },
                { id: sync.work, name: 'Terra' },
              ],
              controls: {
                ...controls,
                source: a.source || 'codex',
                workspace: a.workspace || 'home',
                folder: a.workspace === sync.work ? 'Terra' : '个人目录',
                settings: {},
              },
            };
          if (a.op === 'read')
            return {
              room: rooms.find((r) => r.id === a.room),
              messages: a.room === sync.newRoom ? sync.newHistory : history,
              sync: sync.version,
              ...(a.manage
                ? {
                    controls: a.room === sync.newRoom ? sync.newControls : controls,
                    questions: sync.questions,
                    retry: sync.retry,
                  }
                : {}),
              older: 0,
              tasks: sync.demoTasks || [
                { ...aiTask, title: a.room === 'r0' ? '生成山谷' : '检查材质' },
                task,
              ],
              taskCount: sync.demoTasks?.length ?? 2,
            };
          if (a.op === 'stop' && a.turn === controls.turn) {
            controls.turn = '';
            controls.locked = false;
            sync.stopped = true;
            changed();
            return { ok: true };
          }
          if (a.op === 'task' && a.id === aiTask.id)
            return {
              ...aiTask,
              source: 'codex',
              canExpand: true,
              messages: [
                { id: 'question', role: 'me', at: Date.now() - 60000, text: '检查场景资源' },
                {
                  id: 'answer',
                  role: 'ai',
                  at: Date.now(),
                  short: true,
                  text: '## 场景检查\n\n**资源齐全**，…',
                },
              ],
            };
          if (a.op === 'taskMessage' && a.task === aiTask.id && a.id === 'answer')
            return {
              text: '## 场景检查\n\n**资源齐全**，可继续预览。\n\n- [x] 检查模型\n- [x] 检查材质',
              next: 0,
            };
          if (a.op === 'task' && a.id === task.id) return { ...task, prompt: '检查最新构建' };
          if (a.op === 'taskAction' && a.id === task.id && a.action === 'pause') {
            task.state = 'paused';
            changed();
            return { ok: true };
          }
          if (a.op === 'question' && a.id === question.id)
            return {
              ...question,
              questions: [
                {
                  id: 'pick',
                  header: '地图选择',
                  question: '选择地点',
                  options: [{ label: '山顶' }, { label: '河谷' }],
                },
              ],
            };
          if (a.op === 'respond' && a.id === question.id) {
            sync.answer = a.answers.pick;
            sync.questions = [];
            changed();
            return { ok: true };
          }
          if (a.op === 'retry' && a.id === retry.id) {
            ++sync.retries;
            sync.retry = [];
            changed();
            return { ok: true };
          }
          if (a.op === 'settings') {
            if (a.expected !== controls.version || controls.locked) throw Error('stale');
            controls.settings = a.settings;
            controls.version = crypto.randomUUID();
            changed();
            return { controls };
          }
          if (a.op === 'message' && a.id === 'm-reply') {
            const split = sync.full.indexOf('~~~');
            return {
              text: a.offset ? sync.full.slice(split) : sync.full.slice(0, split),
              next: a.offset ? 0 : split,
            };
          }
          if (a.op === 'media') {
            const raw = media.get(a.id);
            return {
              id: a.id,
              offset: a.offset,
              total: raw.length,
              chunk: btoa(raw.slice(a.offset, a.offset + 60 * 1024)),
            };
          }
          if (a.op === 'send' && sync.demoTasks) {
            history.push({ id: a.request, role: 'me', text: a.text, at: Date.now(), status: 'read' });
            changed();
            return { room: a.room };
          }
          if (a.op === 'send') {
            if (a.setup) sync.newSession = a.setup;
            if (a.room === sync.newRoom) {
              sync.newHistory.push({ id: a.request, role: 'me', text: a.text, at: Date.now() });
              changed();
              return { room: a.room };
            }
            if (a.uploads) {
              for (const item of a.uploads) {
                const id = crypto.randomUUID(),
                  text = atob(item.data);
                media.set(id, text);
                history.push({
                  id,
                  role: 'me',
                  at: Date.now(),
                  file: { id, kind: 'html', name: item.name, size: text.length, mime: 'text/html' },
                });
              }
              changed();
              return { room: a.room, delivery: a.request };
            }
            if (a.new) return { room: 'r0', delivery: a.request };
            history.push({ id: a.request, role: 'me', text: a.text, at: Date.now() });
            setTimeout(() => {
              history.push({ id: 'answer', role: 'ai', text: '已收到更新', at: Date.now() });
              changed();
            }, 150);
            return { room: a.room };
          }
          throw Error('unknown');
        },
      },
    };
  });
  await desk.goto(origin + '/desktop/index.html');
  await phone.goto(origin + '/mobile/index.html');
  const d = (x) => desk.locator('#relay-' + x);
  const p = (x) => phone.getByRole('button', { name: x, exact: true });
  const tab = (name) => phone.getByRole('tab', { name, exact: true });
  assert.equal(await d('inbox').count(), 0);
  const verifySizes = async (selector, bottom, prefix) => {
    const original = phone.viewportSize();
    for (const [width, height] of [
      [320, 568],
      [390, 844],
      [430, 932],
      [844, 390],
    ]) {
      await phone.setViewportSize({ width, height });
      await phone.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
      const sizes = await phone
        .locator(selector)
        .evaluate((el) => ({ inside: el.clientWidth, full: el.scrollWidth }));
      assert.ok(sizes.full <= sizes.inside + 1);
      const boundary = await phone.locator(bottom).boundingBox();
      assert.ok(boundary && boundary.y > 0 && boundary.y + boundary.height <= height + 1);
      if (width === 320 || width === 390) await shot(phone, prefix + '-' + width);
    }
    await phone.setViewportSize(original);
  };
  // Settings stays outside the scrollable lists on both sidebar tabs.
  assert.equal(await desk.locator('#library > footer #relay-open').count(), 1);
  assert.equal(await desk.locator('.room-header #relay-open').count(), 0);
  const bottomLeft = async () => {
    const box = await d('open').boundingBox();
    const { height } = desk.viewportSize();
    assert.ok(box && box.x <= 25 && box.width >= 170);
    assert.ok(box.y + box.height <= height && height - box.y - box.height < 18);
  };
  await bottomLeft();
  await desk.setViewportSize({ width: 940, height: 520 });
  await desk.evaluate(() => {
    for (const id of ['conversations', 'quotaPane']) {
      const filler = document.createElement('div');
      filler.className = 'test-overflow';
      filler.style.height = '2000px';
      document.getElementById(id).append(filler);
    }
    document.getElementById('conversations').scrollTop = 1200;
  });
  await bottomLeft();
  await desk.evaluate(() => {
    document.getElementById('chatPane').hidden = true;
    document.getElementById('quotaPane').hidden = false;
    document.getElementById('quotaPane').scrollTop = 1200;
  });
  await bottomLeft();
  await desk.evaluate(() => {
    document.querySelectorAll('.test-overflow').forEach((el) => el.remove());
    document.getElementById('chatPane').hidden = false;
    document.getElementById('quotaPane').hidden = true;
    document.getElementById('app').classList.add('left-closed');
  });
  await desk.keyboard.press('Meta+Comma');
  await d('panel').waitFor();
  await d('close').click();
  await desk.setViewportSize({ width: 720, height: 520 });
  // The resize handler closes open drawers. Wait for it before opening one.
  await desk.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  await desk.evaluate(() => {
    document.getElementById('app').classList.remove('left-closed');
    document.getElementById('app').classList.add('left-drawer');
  });
  await bottomLeft();
  await desk.evaluate(() => document.getElementById('app').classList.remove('left-drawer'));
  await desk.setViewportSize({ width: 1220, height: 800 });
  await bottomLeft();
  await shot(desk, 'desktop-sidebar');
  await d('open').click();
  await phone.getByText('输入配对码').waitFor();
  assert.equal(await phone.locator('input').count(), 1);
  assert.equal(await phone.locator('.roomline,.nav').count(), 0);
  await shot(desk, 'desktop-form');
  await shot(phone, 'phone-form');
  assert.equal(relay.hub.sessions.size, 0);
  await d('url').fill(url);
  await d('save').click();
  await desk.getByText(/地址已保存/).waitFor();
  assert.equal(relay.hub.sessions.size, 0);
  await d('key').fill(key);
  await d('test').click();
  await d('tip').filter({ hasText: '中继可用' }).waitFor();
  await d('create').click();
  await desk.locator('#relay-code[data-big=true]').waitFor();
  const code = (await d('code').textContent()).replace(/\D/g, '');
  assert.equal(code.length, 6);
  const pinField = phone.getByLabel('6 位配对码');
  await pinField.fill(code);
  await p('配对').tap();
  await d('check').waitFor();
  await phone.locator('.relay-fingerprint').waitFor();
  assert.equal(await phone.locator('.relay-fingerprint').innerText(), await d('code').innerText());
  assert.equal(await phone.locator('.roomline').count(), 0);
  await d('check').click();
  await p('新建会话').waitFor();
  await d('probe').waitFor();
  await checkPhoneUI(desk, phone);
  await shot(desk, 'desktop-online');
  await shot(phone, 'phone-online');
  await verifySizes('.real-list', '.bottom-tabs', 'tabs');
  assert.equal(await d('inbox').count(), 0);
  assert.deepEqual(await phone.getByRole('tab').allTextContents(), ['对话', '设置']);
  assert.equal(
    await phone
      .locator('input[type=search],.direct-link,[aria-label="搜索会话"],[aria-label="电脑消息"]')
      .count(),
    0,
  );
  assert.equal(await tab('对话').getAttribute('aria-selected'), 'true');
  await tab('设置').tap();
  await phone.getByText('76%', { exact: true }).waitFor();
  assert.equal(await phone.getByRole('meter').count(), 2);
  assert.equal(
    await phone.getByRole('meter', { name: 'wCodex 本周已用' }).getAttribute('aria-valuenow'),
    '61',
  );
  assert.equal(await phone.locator('input').count(), 0);
  await shot(phone, 'phone-settings');
  await verifySizes('.preferences', '.bottom-tabs', 'settings');
  await desk.evaluate(() => {
    window.syncFixture.accounts[0].used = 32;
    window.syncFixture.emit();
  });
  await phone.getByText('68%', { exact: true }).waitFor();
  assert.equal(await desk.evaluate(() => window.syncFixture.refreshes), 1);
  await p('刷新额度').tap();
  await desk.waitForFunction(() => window.syncFixture.refreshes === 2);
  await desk.evaluate(() => {
    window.syncFixture.accounts[1] = { source: 'wcodex', state: 'login' };
    window.syncFixture.emit();
  });
  await phone.getByText('请在电脑登录').waitFor();
  assert.equal(await phone.getByRole('meter').count(), 1);
  await tab('对话').tap();
  await p('新建会话').tap();
  await p('wCodex').tap();
  await phone.getByText(/请在电脑登录 wCodex/).waitFor();
  assert.equal(await p('创建会话').isDisabled(), true);
  await phone.keyboard.press('Escape');
  await p('新建会话').waitFor();
  assert.equal(await desk.evaluate(() => window.syncFixture.creates), 0);
  await desk.evaluate(() => {
    window.syncFixture.accounts[1] = { source: 'wcodex', state: 'ready', used: 0 };
  });
  for (const page of [desk, phone]) {
    const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
    assert.ok(!stored.includes(key));
    assert.equal(stored.includes(url), page === desk);
  }
  await phone.getByText('山谷地图', { exact: true }).tap();
  await phone.getByText('从电脑读取的消息').waitFor();
  await checkMessages({ desk, phone, shot, p, d });
  const quickFast = phone.locator('.composer-tools').getByRole('switch', { name: 'Fast' });
  const fastState = (on) =>
    phone.locator(`.composer-tools .fast-toggle[aria-checked="${on}"]:enabled`).waitFor();
  assert.equal(await quickFast.isEnabled(), false);
  await phone.getByLabel('发送给 AI').fill('来自安卓的输入');
  await p('发送消息').tap();
  await phone.getByText('已收到更新').waitFor();
  assert.equal(await phone.getByText('来自安卓的输入').count(), 1);
  await p('会话参数').tap();
  await shot(phone, 'model-choice');
  const fast = phone.locator('.param-scroll').getByRole('switch', { name: 'Fast' });
  assert.equal(await fast.isEnabled(), false);
  await p('atlas-pro').tap();
  await p('超高').tap();
  await fast.tap();
  await p('同步到电脑').tap();
  await phone.locator('.param-line').filter({ hasText: 'atlas-pro' }).waitFor();
  assert.deepEqual(await desk.evaluate(() => window.syncFixture.controls.settings), {
    model: 'atlas-pro',
    effort: 'xhigh',
    fast: true,
  });
  await phone.getByLabel('发送给 AI').fill('先留在草稿里');
  await fastState(true);
  if (output) {
    await phone.locator('.toast').waitFor({ state: 'hidden' });
    await phone
      .locator('.composer-tools')
      .evaluate((el) =>
        Promise.allSettled(el.getAnimations({ subtree: true }).map((animation) => animation.finished)),
      );
  }
  for (const width of [320, 360, 390, 430, 844]) {
    await phone.setViewportSize({ width, height: width > 500 ? 390 : 720 });
    const layout = await phone.locator('.composer-tools').evaluate((el) => {
      const boxes = [...el.querySelectorAll('button')].map((b) => b.getBoundingClientRect());
      return (
        el.scrollWidth <= el.clientWidth &&
        boxes.length === 4 &&
        boxes.every((b, i) => b.width >= 35 && b.height >= 35 && (!i || b.left >= boxes[i - 1].right))
      );
    });
    assert.ok(layout, 'model, Fast and send must fit at ' + width);
    if (width === 390 || width === 320) await shot(phone, 'fast-' + width);
  }
  await phone.setViewportSize({ width: 360, height: 720 });
  await quickFast.tap();
  await fastState(false);
  assert.deepEqual(await desk.evaluate(() => window.syncFixture.controls.settings), {
    model: 'atlas-pro',
    effort: 'xhigh',
    fast: false,
  });
  await p('会话参数').tap();
  assert.equal(await fast.isChecked(), false);
  await p('关闭').tap();
  await desk.evaluate(() => {
    const s = window.syncFixture;
    s.controls.settings.fast = true;
    s.controls.version = 'mac-fast';
    s.emit();
  });
  await fastState(true);
  assert.equal(await phone.getByLabel('发送给 AI').inputValue(), '先留在草稿里');
  await desk.evaluate(() => {
    const s = window.syncFixture;
    Object.assign(s.controls, {
      version: 'mac',
      settings: { model: 'atlas', effort: 'low', fast: false },
      effective: { model: 'atlas-pro', effort: 'low', fast: true },
      turn: 't1',
      locked: true,
    });
    s.emit();
  });
  await phone.locator('.param-line').filter({ hasText: '低' }).waitFor();
  assert.equal(await quickFast.isEnabled(), false);
  assert.equal(await quickFast.isChecked(), true);
  assert.equal(await phone.getByLabel('发送给 AI').inputValue(), '先留在草稿里');
  await phone.getByLabel('发送给 AI').fill('');
  await p('会话参数').tap();
  assert.equal(await p('同步到电脑').isEnabled(), false);
  await p('关闭').tap();
  await p('停止本轮').tap();
  await desk.waitForFunction(() => window.syncFixture.stopped === true);
  await phone.locator('.composer-tools .fast-toggle[aria-checked="false"]:disabled').waitFor();
  await desk.evaluate(() => window.syncFixture.ask());
  await phone.getByRole('button', { name: /等待回复/ }).tap();
  await p('河谷').tap();
  await shot(phone, 'reply');
  await p('提交回复').tap();
  await desk.waitForFunction(() => window.syncFixture.answer === '河谷');
  await desk.evaluate(() => window.syncFixture.fail());
  await phone.getByRole('button', { name: /核对发送/ }).tap();
  await p('重新发送').tap();
  await desk.waitForFunction(() => window.syncFixture.retries === 1);
  await phone.locator('input[type=file]').setInputFiles({
    name: 'preview.html',
    mimeType: 'text/html',
    buffer: Buffer.from(
      '<b>safe-text</b><script>window.top.fixtureFail=true</script><a href="https://example.invalid/">test</a><!--' +
        'X'.repeat(130000) +
        '-->',
    ),
  });
  await p('移除 preview.html').waitFor();
  await p('发送消息').tap();
  await p('查看 preview.html').tap();
  await phone.frameLocator('iframe').getByText('safe-text').waitFor();
  assert.equal(await phone.frameLocator('iframe').locator('script,a[href]').count(), 0);
  await p('关闭预览').tap();
  await p('会话任务').tap();
  await phone.getByText('生成山谷').tap();
  const childAnswer = phone.locator('.task-chat .assistant-bubble');
  await childAnswer.locator('h2').waitFor();
  assert.equal(await childAnswer.locator('strong').textContent(), '资源齐全');
  await phone.getByText('检查场景资源', { exact: true }).waitFor();
  await p('展开长消息').tap();
  await childAnswer.locator('.md-check.checked').last().waitFor();
  assert.equal(await childAnswer.locator('.md-check.checked').count(), 2);
  if (output) await phone.locator('.toast').waitFor({ state: 'hidden' });
  await shot(phone, 'phone-task-markdown');
  await p('全部任务').tap();
  await phone.getByText('每周检查').tap();
  await phone.getByText('检查最新构建').waitFor();
  await p('暂停任务').tap();
  await p('恢复任务').waitFor();
  await p('全部任务').tap();
  await phone.locator('.task-selector').tap();
  await phone.locator('.room-picks').getByText('材质整理').tap();
  await phone.getByText('检查材质').waitFor();
  await p('关闭').tap();
  await p('返回').tap();
  await p('新建会话').tap();
  assert.equal(await phone.getByRole('tab').count(), 0);
  await p('Codex').waitFor();
  assert.equal(await p('Codex').getAttribute('aria-pressed'), 'true');
  await p('新会话模型').tap();
  await p('atlas-pro').tap();
  await p('wCodex').tap();
  await p('新会话模型').filter({ hasText: 'atlas' }).waitFor();
  await p('工作目录').tap();
  await p('Terra').tap();
  await p('工作目录').filter({ hasText: 'Terra' }).waitFor();
  await p('新会话模型').tap();
  await p('atlas-pro').tap();
  await p('高').tap();
  await phone.getByRole('switch', { name: 'Fast' }).tap();
  await phone.locator('.create-options .fast-toggle[aria-checked="true"]').waitFor();
  await phone
    .locator('.create-options')
    .evaluate((el) => Promise.allSettled(el.getAnimations({ subtree: true }).map((x) => x.finished)));
  await shot(phone, 'phone-create');
  await verifySizes('.create-options', '.create-actions', 'create');
  await p('创建会话').tap();
  await phone.locator('.param-line').filter({ hasText: 'atlas-pro' }).waitFor();
  await fastState(true);
  await shot(phone, 'fast-new');
  assert.equal(await desk.evaluate(() => window.syncFixture.creates), 1);
  assert.equal(await desk.evaluate(() => window.syncFixture.newHistory.length), 0);
  assert.deepEqual(await desk.evaluate(() => window.syncFixture.newSession), {
    source: 'wcodex',
    workspace: await desk.evaluate(() => window.syncFixture.work),
    settings: { model: 'atlas-pro', effort: 'high', fast: true },
  });
  await phone.getByLabel('发送给 AI').fill('新会话内容');
  await p('发送消息').tap();
  await phone.getByText('新会话内容', { exact: true }).waitFor();
  await p('会话任务').waitFor();
  // Previous hosts have setup but no pre-create or quota commands.
  await desk.evaluate(() => {
    window.syncFixture.version = 2;
  });
  await p('返回').tap();
  await phone.getByText('新会话', { exact: true }).waitFor();
  await tab('设置').tap();
  await phone.getByText('更新电脑端后可查看周额度').waitFor();
  await tab('对话').tap();
  await p('新建会话').tap();
  await p('wCodex').tap();
  await p('新会话模型').tap();
  await p('atlas-pro').tap();
  await p('创建会话').tap();
  await phone.locator('.param-line').filter({ hasText: 'atlas-pro' }).waitFor();
  await phone.getByLabel('发送给 AI').fill('兼容旧版测试');
  await p('发送消息').tap();
  await desk.waitForFunction(() => window.syncFixture.newSession.workspace === 'home');
  assert.equal(await desk.evaluate(() => window.syncFixture.creates), 1);
  await phone.getByText('山谷地图', { exact: true }).waitFor();
  await desk.evaluate(() => {
    window.syncFixture.version = 3;
  });
  await p('返回').tap();
  await tab('设置').tap();
  await phone.getByText('100%', { exact: true }).waitFor();
  await p('电脑消息').tap();
  await phone.getByLabel('发消息给电脑').fill('从手机发送 🌊 <a href="bad">原样显示</a>');
  await p('发送到电脑').tap();
  await phone.locator('.peer-item.peer-mine small').filter({ hasText: '已送达' }).waitFor();
  await d('view').click();
  await d('history')
    .getByText(/从手机发送/)
    .waitFor();
  assert.equal(await d('history').locator('a').count(), 0);
  await d('input').fill('电脑收到，回复给手机。');
  await d('send').click();
  await d('history').locator('.mine small').filter({ hasText: '已送达' }).waitFor();
  await phone.locator('.peer-item.peer-theirs p').filter({ hasText: '电脑收到，回复给手机。' }).waitFor();
  await shot(desk, 'desktop-messages');
  await shot(phone, 'phone-messages');
  const connected = [...relay.hub.sessions].find(([, info]) => info.role === 'phone');
  connected[0].terminate();
  await waitFor(
    () => [...relay.hub.sessions.values()].filter((s) => s.phase === 'linked').length === 2,
    'reconnect',
  );
  await p('返回').tap();
  await d('input').fill('重连后来自电脑');
  await d('send').click();
  await phone.locator('.computer-link b').waitFor();
  await tab('对话').tap();
  await phone.locator('.bottom-tabs i').waitFor();
  await tab('设置').tap();
  await p('电脑消息').tap();
  await phone.getByText('重连后来自电脑').waitFor();
  await d('close').click();
  await phone.getByLabel('发消息给电脑').fill('重连后来自手机');
  await p('发送到电脑').tap();
  await d('open').locator('b').waitFor();
  assert.equal(await d('inbox').count(), 0);
  await d('open').click();
  await d('chat-tab').click();
  await d('history').getByText('重连后来自手机').waitFor();
  await p('返回').tap();
  await p('解除配对').tap();
  await phone.getByRole('dialog').getByRole('button', { name: '解除配对' }).tap();
  await desk.getByText(/对方已结束配对|设备授权已到期/).waitFor();
  assert.equal(await d('history').locator('div').count(), 0);
  await waitFor(() => relay.hub.sessions.size === 0, 'no sockets');
  await phone.reload();
  await pinField.waitFor();
  assert.equal(await pinField.inputValue(), '');
  await d('key').fill(key);
  await d('create').click();
  await desk.locator('#relay-code[data-big=true]').waitFor();
  await pinField.fill((await d('code').textContent()).replace(/\D/g, ''));
  await p('配对').tap();
  await d('permission').selectOption('read');
  await d('check').click();
  await phone.getByText('山谷地图', { exact: true }).tap();
  await phone.getByText('只读会话').waitFor();
  await p('返回').tap();
  assert.equal(await p('新建会话').count(), 0);
  await tab('设置').tap();
  await phone.getByText('需要电脑授权同步操作').waitFor();
  assert.equal(await phone.getByRole('meter').count(), 0);
  assert.equal(await p('刷新额度').count(), 0);
  await tab('对话').tap();
  await phone.getByText('山谷地图', { exact: true }).tap();
  await phone.getByText('只读会话').waitFor();
  assert.equal(await quickFast.count(), 0);
  assert.equal(await phone.locator('textarea').count(), 0);
  await d('cancel').click();
  await pinField.waitFor();
  assert.equal(await phone.locator('.roomline,.remote-msg').count(), 0);
  await waitFor(() => !relay.hub.sessions.size, 'closed');
  assert.deepEqual(errors, []);
  console.log(
    'Passed desktop ↔ Android React UI over local TLS, key isolation, sessions, tasks, read-only, reconnect and disconnect',
  );
} catch (e) {
  console.log('UI errors', errors.slice(0, 3));
  if (browser)
    for (const [i, context] of browser.contexts().entries()) await shot(context.pages()[0], 'error' + i);
  throw e;
} finally {
  await relay?.close();
  site.close();
  rmSync(temp, { recursive: true, force: true });
  await browser?.close();
}
