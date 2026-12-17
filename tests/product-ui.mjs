// Render the shipping desktop assets over a local, synthetic IPC boundary.
// No Codex process, system clipboard, account, network or customer state.
import { createRequire } from 'node:module';
import { readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const { chromium } = createRequire(new URL('../mobile/package.json', import.meta.url))('playwright-core');
const out = process.env.TERRA_DOC_SHOTS;
if (out) mkdirSync(out, { recursive: true });

function mock() {
  const today = new Date();
  today.setHours(14, 32, 0, 0);
  const now = +today;
  const ago = (n) => now - n * 60000;
  const settings = { model: 'gpt-5.4', effort: 'high', fast: true };
  const models = [
    { id: settings.model, fast: true, default: true, efforts: ['low', 'medium', 'high'], effort: 'high' },
  ];
  const rooms = [
    ['Release readiness', 'I’ll flag any change in the build.'],
    ['Design system', 'The new color tokens are ready.'],
    ['Mobile navigation', 'The drawer now works on small screens.'],
    ['API migration', 'All 24 endpoints are covered.'],
    ['Search performance', 'The index is 18% smaller.'],
    ['Build pipeline', 'The staging build passed.'],
    ['Onboarding copy', 'Two drafts are ready for review.'],
  ].map(([title, preview], i) => ({
    id: 'r' + i,
    title,
    preview,
    source: 'codex',
    parent: '',
    state: 'done',
    sessionKind: 'chat',
    settings,
    effective: settings,
    cwd: '/workspace/orbit',
    turnCount: 3,
    at: ago([0, 24, 54, 88, 192, 1250, 1300][i]),
    pinned: i < 2,
    unread: i === 3,
    active: '',
    activity: '',
    session: '00000000-0000-4000-8000-00000000000' + i,
    thread: 'test-' + i,
  }));
  rooms.push(
    ...['Review API changes', 'Test mobile layouts', 'Check dependencies'].map((title, i) => ({
      ...rooms[0],
      id: 's' + i,
      title,
      parent: 'r0',
      origin: 'terra',
      turnCount: [3, 2, 2][i],
      state: i === 2 ? 'done' : 'running',
      pinned: false,
      at: ago(1 + i),
    })),
  );
  const post = (role, text, m, kind = '', link = '') => ({
    id: crypto.randomUUID(),
    at: ago(m),
    role,
    text,
    status: role === 'me' ? 'read' : 'done',
    kind,
    link,
    detail: '',
  });
  const data = (window.fixture = {
    home: '/workspace',
    debugOpen: false,
    selected: 'r0',
    sources: ['codex'],
    rooms,
    catalog: 1,
    draft: '',
    details: [],
    questions: [],
    retry: [],
    profiles: { codex: { mode: 'ready', models, defaults: settings } },
    messages: [
      post(
        'me',
        'Get the release ready. Split up the checks, watch the build and tell me what needs a decision.',
        9,
      ),
      post('ai', 'I’ll run the checks in parallel and keep this thread open for updates.', 8),
      post('event', '已派发 AI · Review API changes', 8, 'dispatch', 's0'),
      post('event', '已派发 AI · Test mobile layouts', 8, 'dispatch', 's1'),
      post('event', '已派发 AI · Check dependencies', 8, 'dispatch', 's2'),
      post('me', 'Also keep an eye on staging. Only interrupt me if something changes.', 4),
      post('event', '已启动监控 · Staging health', 3, 'monitorStart', 'm0'),
      post(
        'ai',
        '**Dependencies are clear.** The API review and mobile tests are still running.\n\nI’ll check staging every 15 minutes and report back here if the build changes.',
        0,
      ),
    ],
    jobs: [{ id: 'build', room: 'r0', title: 'Production build', state: 'running', started: ago(7) }],
    monitors: [
      {
        id: 'm0',
        room: 'r0',
        title: 'Staging health',
        batches: 1,
        interval: 0,
        events: 3,
        state: 'running',
        started: ago(3),
      },
    ],
    timers: [
      { id: 't0', title: 'Check staging', interval: 900000, next: now + 720000, enabled: true },
      { id: 't1', title: 'Release summary', daily: '17:00', next: now + 8880000, enabled: true },
    ],
  });
  const releaseId = '00000000-0000-4000-8000-000000000001';
  rooms[0].id = data.selected = releaseId;
  for (const r of rooms) if (r.parent) r.parent = releaseId;
  const hooks = new Set();
  window.change = (fn) => {
    fn(data);
    for (const cb of hooks) cb({ payload: { kind: 'changed' } });
  };
  window.__TAURI__ = {
    event: {
      listen: async (name, fn) => {
        if (name === 'terra') hooks.add(fn);
        return () => hooks.delete(fn);
      },
    },
    core: {
      invoke: async (cmd, { action: a } = {}) => {
        if (cmd !== 'dispatch') return null;
        if (a.type === 'boot' || a.type === 'snapshot') return structuredClone(data);
        if (a.type === 'select') data.selected = a.room;
        if (a.type === 'rename') data.rooms.find((r) => r.id === a.room).title = a.title;
        if (a.type === 'delete' && a.confirmed) {
          data.rooms = data.rooms.filter((r) => r.id !== a.room || r.title !== a.title || r.at !== a.at);
          if (a.room === data.selected) data.selected = releaseId;
        }
        return null;
      },
    },
  };
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({
  viewport: { width: 1420, height: 900 },
  locale: 'en-US',
  deviceScaleFactor: 1.5,
});
const errors = [];
page.on('pageerror', (e) => {
  errors.push(e.message);
  console.error(e.message);
});
page.setDefaultTimeout(3500);
await page.addInitScript(mock);
await page.route('**/*', async (route) => {
  const u = new URL(route.request().url());
  if (u.origin !== 'https://terra.test' || !/^\/[a-z0-9_-]+\.(?:css|html|js)$/i.test(u.pathname))
    return route.abort();
  const contentType = u.pathname.endsWith('.css')
    ? 'text/css'
    : u.pathname.endsWith('.js')
      ? 'text/javascript'
      : 'text/html';
  await route.fulfill({
    contentType: contentType + '; charset=utf-8',
    body: readFileSync(new URL('../dist' + u.pathname, import.meta.url)),
  });
});
const shot = async (name) => {
  if (out) await page.screenshot({ path: join(out, name + '.png') });
};
try {
  await page.goto('https://terra.test/index.html');
  await page.locator('#roomTitle:not(:empty)').waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.locator('#roomTitle').click();
  assert.match(await page.locator('#timeline').innerText(), /Monitor started · Staging health/);
  assert.equal(
    await page.evaluate(() => TerraLocale.eventLabel('dispatch', '已派发 AI · 设置 · 原文')),
    'Dispatched · 设置 · 原文',
  );
  assert.equal(
    await page.evaluate(() => TerraLocale.eventLabel('monitor', '设置 · 原文 · 3 条变化')),
    '设置 · 原文 · 3 changes',
  );
  await shot('desktop');
  const row = page.locator('.thread[data-room="r2"] .thread-top b');
  await page.locator('#relay-open').click();
  await page.locator('#ui-language').selectOption('zh-CN');
  await page.locator('#relay-close').click();
  await page.locator('#taskHeading').filter({ hasText: '后台任务' }).waitFor();
  await page.reload();
  await page.locator('#taskHeading').filter({ hasText: '后台任务' }).waitFor();
  await page.locator('#relay-open').click();
  await page.locator('#ui-language').selectOption('en');
  await page.locator('#relay-close').click();
  assert.equal(await page.locator('#roomTitle').innerText(), 'Release readiness');
  await page.evaluate(() =>
    window.change((s) =>
      Object.assign(s.rooms[0], { active: 'test', state: 'running', activity: 'processing' }),
    ),
  );
  await page.locator('.typing').filter({ hasText: 'Working' }).waitFor();
  await page.evaluate(() => window.change((s) => (s.rooms[0].activity = '')));
  await page.locator('#engine').filter({ hasText: 'Awaiting updates' }).waitFor();
  assert.equal(await page.locator('.typing').count(), 0);
  assert(await page.locator('#halt').isVisible());
  await page.evaluate(() => window.change((s) => (s.rooms[0].activity = 'compacting')));
  await page.locator('.typing').filter({ hasText: 'Compacting context' }).waitFor();
  await shot('compact');
  await page.evaluate(() =>
    window.change((s) => Object.assign(s.rooms[0], { activity: '', state: 'done', active: '' })),
  );
  await page.locator('.typing').waitFor({ state: 'hidden' });
  await row.dblclick();
  await page.getByLabel('Chat name').fill('Renamed chat');
  await page.locator('#edit-conversation .primary').click();
  await page.locator('#roomTitle').filter({ hasText: 'Renamed chat' }).waitFor();
  const hold = page.locator('.thread[data-room="r3"] .thread-main');
  await hold.hover();
  await page.mouse.down();
  await page.locator('#room-remove').waitFor();
  await page.mouse.up();
  await page.locator('#room-remove').click();
  await page.locator('#confirm-delete').click();
  await hold.waitFor({ state: 'detached' });
  assert.equal(await page.locator('#roomTitle').innerText(), 'Renamed chat');
  assert.deepEqual(errors, []);
  console.log('PASS desktop language, reload, activity, compaction, double click and long press');
} catch (e) {
  console.error(
    'Desktop status:',
    (await page.locator('#timeline').innerText()).slice(0, 150),
    await page.locator('#flash').textContent(),
  );
  await shot('failure');
  throw e;
} finally {
  await browser.close();
}
