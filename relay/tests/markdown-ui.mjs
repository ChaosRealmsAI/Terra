import assert from 'node:assert/strict';

// Exercise the packaged desktop feed and real mobile peer using the same rows,
// without writing to a real clipboard, conversation or provider.
export async function checkMessages({ desk, phone, shot, p, d }) {
  const source = [
    '## 山谷地图已更新',
    '山道现在连接 **风车镇** 和 **河谷营地**。',
    '',
    '- [x] 调整入口坡度',
    '- [x] 补齐河岸碰撞',
    '- [ ] 验证低端机帧率',
    '',
    '用 `preview` 快速预览',
    '~~~js',
    'const area = "valley";',
    'await preview(area);',
    '~~~',
  ].join('\n');
  const code = 'const area = "valley";\nawait preview(area);';
  const long = [
    '### 验收结果',
    '',
    '| 地图区域 | 移动端帧率 | 桌面端帧率 | 峰值内存 | 初始加载时间 |',
    '| --- | ---: | ---: | ---: | ---: |',
    '| 河谷 | 57 | 120 | 115 MB | 1.6 s |',
    '| 风车镇 | 59 | 144 | 108 MB | 1.4 s |',
    '',
    '> 低端机建议先用中档画质。',
    '',
    '1. 进入地图',
    '2. 打开 [性能报告](https://example.com/report)',
    '',
    '~~~js',
    'let title = "' + '地形'.repeat(65) + '";',
    '~~~',
  ].join('\n');
  const saved = await desk.evaluate(() => window.syncFixture.history.slice());
  const size = phone.viewportSize();
  const now = Date.now();
  const rows = [
    { id: 'm-test', role: 'me', text: '山谷地图改好了吗？', at: now - 70000 },
    { id: 'm-phase', role: 'ai', kind: 'commentary', text: '正在检查地形和碰撞。', at: now - 60000 },
    { id: 'm-reply', role: 'ai', kind: 'final_answer', text: source, at: now },
  ];
  await d('close').click();
  for (const page of [desk, phone])
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (value) => {
            window.clipTest = value;
          },
        },
      });
    });
  await desk.evaluate(() => {
    const fixture = window.syncFixture;
    fixture.originalDB = db;
    fixture.invoke = window.__TAURI__.core.invoke;
    fixture.full = '';
    window.__TAURI__.core.invoke = async (cmd, params = {}) => {
      if (cmd === 'dispatch' && params.action?.type === 'message') return { text: fixture.full };
      return fixture.invoke(cmd, params);
    };
    fixture.show = (messages) => {
      fixture.history.splice(0, fixture.history.length, ...messages);
      db = { ...fixture.originalDB, messages, details: [], rooms: [] };
      renderRows(document.getElementById('timeline'), feedRows(messages));
      fixture.emit();
    };
    fixture.title = document.getElementById('roomTitle').textContent;
    document.getElementById('roomTitle').textContent = '山谷地图';
  });
  const display = async (items) => desk.evaluate((items) => window.syncFixture.show(items), items);
  const posts = phone.locator('.remote-msg.assistant');
  const answers = phone.locator('.remote-msg.assistant .assistant-bubble');
  const desktop = desk.locator('#timeline .post.in');
  const desktopAnswers = desktop.locator('.bubble');
  await phone.setViewportSize({ width: 390, height: 844 });
  await display(rows);
  await answers.locator('h2').waitFor();
  await desktopAnswers.locator('h2').waitFor();
  for (const list of [answers, desktopAnswers]) {
    assert.equal(await list.count(), 2);
    assert.equal(await list.last().locator('strong').count(), 2);
    assert.equal(await list.last().locator('.md-task').count(), 3);
    assert.equal(await list.last().locator('.md-check.checked').count(), 2);
    assert.equal((await list.last().locator('.hljs-keyword').count()) > 0, true);
    assert.equal(await list.last().locator('.md-code code').textContent(), code);
    assert.ok(
      await list.evaluateAll((nodes) =>
        nodes.every(
          (n) =>
            getComputedStyle(n).backgroundColor !== 'rgba(0, 0, 0, 0)' &&
            parseInt(getComputedStyle(n).borderTopLeftRadius) > 0,
        ),
      ),
    );
  }
  await shot(phone, 'phone-markdown');
  await shot(desk, 'desktop-markdown');
  await answers.last().getByRole('button', { name: '复制代码' }).tap();
  await phone.waitForFunction((value) => window.clipTest === value, code);
  await posts.last().getByRole('button', { name: '复制 Markdown 原文' }).tap();
  await phone.waitForFunction((value) => window.clipTest === value, source);
  await desktop.last().getByRole('button', { name: '复制代码' }).click();
  await desk.waitForFunction((value) => window.clipTest === value, code);
  await desktop.last().hover();
  await desktop.last().getByRole('button', { name: '复制 Markdown 原文' }).click();
  await desk.waitForFunction((value) => window.clipTest === value, source);
  const streaming = { ...rows[2], status: 'streaming', text: long.slice(0, -4) };
  await display([rows[0], streaming]);
  await phone.locator('.assistant-bubble[data-streaming="true"] pre').waitFor();
  for (const list of [answers, desktopAnswers]) {
    assert.equal(await list.count(), 1);
    await list.locator('pre').evaluate((el) => (el.scrollLeft = 49));
  }
  await display([rows[0], { ...streaming, status: 'done', text: long + '\n\n**验证完成**' }]);
  await answers.getByText('验证完成', { exact: true }).waitFor();
  for (const list of [answers, desktopAnswers]) {
    assert.equal(await list.count(), 1);
    assert.equal(await list.locator('pre').evaluate((el) => el.scrollLeft), 49);
    for (const selector of ['ol', 'table', 'blockquote', 'pre', 'a[href="https://example.com/report"]'])
      assert.equal(await list.locator(selector).count(), 1);
  }
  for (const [width, height] of [
    [320, 568],
    [360, 720],
    [390, 844],
    [430, 932],
    [844, 390],
  ]) {
    await phone.setViewportSize({ width, height });
    await phone.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.ok(await phone.locator('.real-log').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    assert.ok(await answers.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    assert.ok(await answers.locator('pre').evaluate((el) => el.scrollWidth > el.clientWidth));
    if (width <= 390)
      assert.ok(await answers.locator('.md-table').evaluate((el) => el.scrollWidth > el.clientWidth));
    if (width === 390) {
      await phone.locator('.real-log').evaluate((el) => (el.scrollTop = 0));
      await answers.locator('pre').evaluate((el) => (el.scrollLeft = 0));
      await shot(phone, 'phone-table');
    }
  }
  await phone.setViewportSize(size);
  const literal = '**保持原文** <b>说明</b>';
  const mixed =
    '**正常加粗** <em>原文</em> ![图示](https://example.com/test.png) [本地](file:///test) [方案](javascript:void(0))';
  await display([
    { ...rows[0], text: literal },
    { ...rows[2], text: mixed },
  ]);
  await phone.getByText(literal, { exact: true }).waitFor();
  await answers.getByText('正常加粗', { exact: true }).waitFor();
  for (const list of [answers, desktopAnswers]) {
    assert.equal(await list.locator('em,script,iframe,img,a').count(), 0);
    assert.equal(await list.locator('.md-image').count(), 1);
  }
  assert.equal(await phone.locator('.remote-msg.own strong,.remote-msg.own b').count(), 0);
  assert.equal(await desk.locator('.post.out strong,.post.out b').count(), 0);
  const full = '## 长回复\n\n**完整内容**\n\n~~~js\n' + code + '\n~~~';
  await desk.evaluate((text) => {
    window.syncFixture.full = text;
  }, full);
  await display([{ ...rows[2], text: '## 长回复\n\n**完…', short: true, moreText: true }]);
  await p('展开长消息').tap();
  await p('继续展开').tap();
  await answers.locator('pre').waitFor();
  await p('收起').tap();
  assert.equal(await answers.locator('pre').count(), 0);
  await desktop.last().hover();
  await desktop.last().getByRole('button', { name: '复制 Markdown 原文' }).click();
  await desk.waitForFunction((value) => window.clipTest === value, full);
  await desktop.getByRole('button', { name: '展开完整回复' }).click();
  assert.equal(await desktopAnswers.count(), 1);
  await desktopAnswers.getByText('完整内容', { exact: true }).waitFor();
  await desktop.getByRole('button', { name: '收起' }).click();
  assert.equal(await desktopAnswers.locator('pre').count(), 0);
  await display(saved);
  await phone.getByText('从电脑读取的消息').waitFor();
  await desk.evaluate(() => {
    const fixture = window.syncFixture;
    db = fixture.originalDB;
    window.__TAURI__.core.invoke = fixture.invoke;
    document.getElementById('timeline').replaceChildren();
    document.getElementById('roomTitle').textContent = fixture.title;
  });
  await d('open').click();
  console.log(
    'PASS independent AI bubbles, streaming Markdown, scrolling, code and full-source copy on both clients',
  );
}
