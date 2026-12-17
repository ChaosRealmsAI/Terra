// Exercise the Android WebView UI with the same encrypted local relay as ui.mjs.
// The fixtures below are fictional and never enter the product bundle.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
export async function checkPhoneUI(desk, phone) {
  const viewport = phone.viewportSize();
  const out = process.env.TERRA_DOC_SHOTS;
  if (out) mkdirSync(out, { recursive: true });
  const shot = async (name) => {
    if (out) await phone.screenshot({ path: join(out, name + '.png') });
  };
  const tab = (name) => phone.getByRole('tab', { name, exact: true });
  const button = (name) => phone.getByRole('button', { name, exact: true });
  const active = async (activity) =>
    desk.evaluate((a) => {
      const s = window.syncFixture;
      s.rooms[0].activity = a;
      s.emit();
    }, activity);
  async function hold(name) {
    const el = phone.locator('.roomline').filter({ hasText: name });
    await el.hover();
    await phone.mouse.down();
    try {
      await button('Rename').waitFor();
    } finally {
      await phone.mouse.up();
    }
  }
  try {
    await phone.setViewportSize({ width: 412, height: 860 });
    await desk.evaluate(() => {
      window.syncFixture.beforeProductRefreshes = window.syncFixture.refreshes;
    });
    await tab('设置').tap();
    await phone.locator('.language select').selectOption('en');
    await tab('Chats').tap();
    await desk.evaluate(() => {
      const s = window.syncFixture;
      s.saved = structuredClone({
        rooms: s.rooms,
        history: s.history,
        controls: s.controls,
        refreshes: s.refreshes,
      });
      const today = new Date();
      today.setHours(14, 32, 0, 0);
      const ago = (n) => +today - n * 60000;
      const rows = [
        ['Release readiness', 'I’ll flag any change in the build.'],
        ['Design system', 'The new color tokens are ready.'],
        ['Mobile navigation', 'The drawer works on small screens.'],
        ['API migration', 'All 24 endpoints are covered.'],
        ['Search performance', 'The index is 18% smaller.'],
        ['Build pipeline', 'The staging build passed.'],
        ['Onboarding copy', 'Two drafts are ready for review.'],
      ];
      s.rooms.splice(
        0,
        s.rooms.length,
        ...rows.map(([title, preview], i) => ({
          id: 'r' + i,
          title,
          preview,
          at: ago([0, 24, 54, 88, 192, 1250, 1300][i]),
          pinned: i < 2,
          source: 'codex',
          state: i === 0 ? 'running' : 'done',
          activity: i === 0 ? 'processing' : '',
          unread: i === 3,
        })),
      );
      const post = (role, text, m, kind = '') => ({
        id: crypto.randomUUID(),
        role,
        text,
        kind,
        at: ago(m),
        status: role === 'me' ? 'read' : 'done',
      });
      s.history.splice(
        0,
        s.history.length,
        post('me', 'Get the release ready. Split up the checks and watch the build.', 9),
        post('ai', 'I’ll run the checks in parallel and keep this thread open for updates.', 8),
        post('event', '已派发 AI · Review API changes', 8, 'dispatch'),
        post('event', '已派发 AI · Test mobile layouts', 8, 'dispatch'),
        post('me', 'Only interrupt me if something changes.', 4),
        post('event', '已启动监控 · Staging health', 3, 'monitorStart'),
        post('ai', '**Dependencies are clear.** The API review and mobile tests are still running.', 0),
      );
      Object.assign(s.controls, {
        turn: 'example-turn',
        locked: true,
        folder: 'orbit',
        workspace: 'project',
        models: [{ id: 'gpt-5.4', efforts: ['medium', 'high'], fast: true, default: true, effort: 'high' }],
        defaults: { model: 'gpt-5.4', effort: 'high', fast: true },
        settings: { model: 'gpt-5.4', effort: 'high', fast: true },
      });
      s.demoTasks = [
        ['Review API changes', 'ai', 'Terra Subagent', 'running'],
        ['Test mobile layouts', 'ai', 'Terra Subagent', 'running'],
        ['Check dependencies', 'ai', 'Terra Subagent', 'done'],
        ['Production build', 'job', 'Command', 'running'],
        ['Staging health', 'monitor', 'Monitor', 'running'],
        ['Check staging', 'timer', 'Loop', 'scheduled'],
      ].map(([title, key, kind, state], i) => ({
        title,
        key,
        kind,
        state,
        at: ago(8 - i),
        id: crypto.randomUUID(),
      }));
      s.emit();
    });
    const main = phone.getByText('Release readiness', { exact: true });
    await main.waitFor();
    await shot('android-chats');
    await hold('Design system');
    await button('Rename').tap();
    await phone.getByLabel('Chat name').fill('Updated title');
    await button('Save').tap();
    await phone.getByText('Updated title', { exact: true }).waitFor();
    await hold('Updated title');
    await button('Delete chat').tap();
    await button('Delete').tap();
    await phone.locator('.roomline').filter({ hasText: 'Updated title' }).waitFor({ state: 'detached' });
    await main.tap();
    await phone.locator('.running-hint').filter({ hasText: 'Working' }).waitFor();
    await button('Stop turn').waitFor();
    await button('Send message').waitFor();
    await phone.getByText('Monitor started · Staging health', { exact: true }).waitFor();
    await active('');
    await phone.locator('.peer-head').filter({ hasText: 'Awaiting updates' }).waitFor();
    assert.equal(await phone.locator('.running-hint').count(), 0);
    await active('compacting');
    await phone.locator('.running-hint').filter({ hasText: 'Compacting context' }).waitFor();
    await shot('android-compact');
    await active('processing');
    await phone.locator('.running-hint').filter({ hasText: 'Working' }).waitFor();
    await shot('android-chat');
    await button('Chat tasks').tap();
    await phone.locator('.task-selector').waitFor();
    await phone.waitForTimeout(260);
    await shot('android-tasks');
    await button('Close').tap();
    const field = phone.getByLabel('Send to AI');
    for (const [width, height] of [
      [320, 568],
      [390, 844],
      [430, 930],
      [844, 390],
    ]) {
      await phone.setViewportSize({ width, height });
      const [a, b] = await Promise.all([
        button('Send message').boundingBox(),
        button('Stop turn').boundingBox(),
      ]);
      assert(
        a && b && a.x >= b.x + b.width - 1 && a.x + a.width <= width + 1 && Math.abs(a.y - b.y) < 8,
        'Send and Stop must fit in one row at ' + width + 'px',
      );
    }
    for (const text of ['Include the test report.', 'Also link the latest build.']) {
      await field.fill(text);
      assert(await button('Stop turn').isEnabled());
      assert(await button('Send message').isEnabled());
      await button('Send message').tap();
      await phone.getByText(text, { exact: true }).waitFor();
      await desk.waitForFunction((text) => window.syncFixture.history.at(-1)?.text === text, text);
    }
    await button('Back').tap();
    await tab('Settings').tap();
    await phone.locator('.language select').selectOption('zh-CN');
    await tab('对话').tap();
    await desk.evaluate(() => {
      const s = window.syncFixture;
      for (const key of ['history', 'rooms']) s[key].splice(0, s[key].length, ...s.saved[key]);
      for (const k of Object.keys(s.controls)) delete s.controls[k];
      Object.assign(s.controls, s.saved.controls);
      s.refreshes = s.beforeProductRefreshes;
      delete s.beforeProductRefreshes;
      delete s.saved;
      delete s.demoTasks;
      s.emit();
    });
    await phone.getByText('山谷地图', { exact: true }).waitFor();
    console.log('PASS Android language, long press, rename, delete, activity, compaction and two follow-ups');
  } catch (e) {
    console.error('Mock UI:', (await phone.locator('body').innerText()).slice(-365));
    await shot('android-failure');
    throw e;
  } finally {
    await phone.setViewportSize(viewport);
  }
}
