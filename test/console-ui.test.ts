import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { configSchema } from '../src/runtime-config.ts';
import { chromium } from 'playwright';

test('console expands account logs, preserves expansion on refresh, filters and escapes external text', { skip: process.env.XBOT_BROWSER_TEST !== '1' }, async () => {
  const executablePath = existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
  await page.addInitScript(() => { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { (window as any).__copiedLogs = text; } } }); });
  const now = Date.now();
  const alice = { id: '1', username: 'alice', name: 'Alice Studio', status: 'running', canStart: true, light: 'running', displayStatus: 'running', stats: { following: 128, mutual: 36, queued: 72, pending: 3, uncertain: 0, manual: 0, inbound: 41 }, sessions: [
    { worker: 'loop', stage: '抓取粉丝（200 人）', status: 'running', stageStatus: 'running' },
    { worker: 'outbox', stage: '等待下一批关注', status: 'running', stageStatus: 'waiting' },
  ], checkpoints: [{ blogger: 'fashion', offset: 400, due: now + 300000, done: false }], nextFollowAt: now + 300000 };
  const bob = { ...alice, id: '2', username: 'bob', name: '<img src=x onerror="window.injected=true">', status: 'interrupted', light: 'waiting', displayStatus: 'interrupted', sessions: [], stats: { ...alice.stats, following: 52, mutual: 12, queued: 0 }, checkpoints: [], nextFollowAt: null };
  const fixture = { generatedAt: now, accounts: [alice, bob], logs: [], steps: [], nextBefore: null };
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  let fail = false, starts = 0, batchStarts = 0, deletes = 0, verifies = 0;
  await page.route('http://console.test/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/console') return route.fulfill({ contentType: 'text/html', body: readFileSync(new URL('../src/console.html', import.meta.url), 'utf8') });
    if (url.pathname === '/api/settings') {
      if (route.request().method() === 'PUT') {
        assert.equal(route.request().postDataJSON().values.MIRROR_INTERVAL_MS, 90000);
        return route.fulfill({ json: { revision: 'saved' } });
      }
      return route.fulfill({ json: { revision: 'initial', schema: configSchema, values: Object.fromEntries(Object.entries(configSchema).map(([key, rule]) => [key, rule.default])) } });
    }
    if (url.pathname === '/api/console/start-all') {
      assert.equal(route.request().method(), 'POST');
      assert.deepEqual(route.request().postDataJSON(), { confirm: true });
      batchStarts++;
      return route.fulfill({ status: 202, json: { message: '已启动 1 个，跳过 1 个，失败 0 个', results: [
        { username: 'alice', message: '正在运行' }, { username: 'bob', message: '长 loop 已启动' },
      ] } });
    }
    if (url.pathname === '/api/console/2/start') {
      assert.equal(route.request().method(), 'POST');
      assert.deepEqual(route.request().postDataJSON(), { target: '@fashion', confirm: true });
      starts++;
      return route.fulfill({ status: 202, json: { message: '长 loop 已启动' } });
    }
    if (url.pathname === '/api/console/1/verify' && route.request().method() === 'POST') {
      verifies++;
      Object.assign(alice, { needsVerification: false, verifying: true, light: 'waiting', displayStatus: 'verifying' });
      return route.fulfill({ json: { message: '已打开安全验证窗口，请在比特浏览器完成验证后手动关闭窗口，关闭后将自动恢复运行' } });
    }
    if (url.pathname === '/api/console/2' && route.request().method() === 'DELETE') {
      deletes++;
      fixture.accounts = [alice];
      return route.fulfill({ json: { message: '已删除 @bob' } });
    }
    if (fail) return route.fulfill({ status: 503, body: '{}' });
    assert.equal(route.request().headers()['x-local-request'], '1');
    const detail = /^\/api\/console\/[12]$/.test(url.pathname);
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(detail ? { ...fixture, accounts: [url.pathname === '/api/console/2' ? bob : alice],
      steps: [{ id: 1, name: '筛选关注/粉丝比例 · 帖子 3/10', worker: 'loop', status: 'completed', startedAt: now - 90000, endedAt: now - 30000, durationMs: 60000 }],
      phaseSteps: [{ id: 1, name: '帖子扫描并关注', worker: 'loop', status: 'completed', startedAt: now - 90000, endedAt: now - 30000, durationMs: 60000 }],
      logs: [{ id: url.search ? 1 : 101, level: 'info', message: url.search ? '更早的日志' : '<script>window.injected=true</script> 粉丝本批 200 人', createdAt: now, elapsedMs: 1500, stage: '抓取粉丝', worker: 'loop' }], nextBefore: url.search ? null : 101 } : fixture) });
  });
  try {
    await page.goto('http://console.test/console');
    await page.waitForFunction(() => document.querySelectorAll('details').length === 2);
    assert.equal(await page.locator('#following').innerText(), '180');
    assert.equal(await page.locator('#updated').count(), 0);
    assert.equal(await page.locator('.account-light.running').count(), 1);
    assert.equal(await page.locator('.account-light.waiting').count(), 1);
    const aliceCard = page.locator('details[data-id="1"]');
    Object.assign(alice, { light: 'waiting', displayStatus: 'cooldown' });
    await page.locator('#refresh').click();
    await aliceCard.locator('.account-light.waiting[aria-label="冷却中"]').waitFor();
    await aliceCard.locator('.badge.cooldown').waitFor();
    Object.assign(alice, { light: 'running', displayStatus: 'running' });
    await page.locator('#refresh').click();
    await aliceCard.locator('.account-light.running').waitFor();
    assert.equal(await aliceCard.locator('button[data-action="verify"]').count(), 0);
    Object.assign(alice, { needsVerification: true, verifying: false, light: 'waiting', displayStatus: 'verification' });
    await page.locator('#refresh').click();
    await aliceCard.locator('.badge.verification').waitFor();
    await aliceCard.locator('summary button[data-action="verify"]').click();
    await aliceCard.locator('.badge.verifying').waitFor();
    assert.equal(verifies, 1);
    assert.equal(await aliceCard.getAttribute('open'), null, '点击摘要里的安全验证按钮不展开卡片');
    Object.assign(alice, { needsVerification: false, verifying: false, light: 'running', displayStatus: 'running' });
    await page.locator('#refresh').click();
    await aliceCard.locator('.account-light.running').waitFor();
    assert.equal(await aliceCard.locator('button[data-action="verify"]').count(), 0);
    await page.locator('#settings-open').click();
    await page.locator('input[name="MIRROR_INTERVAL_MS"]').fill('90000');
    await page.locator('#settings-save').click();
    await page.waitForFunction(() => document.querySelector('#settings-status')?.textContent?.includes('已保存'));
    await page.locator('#settings-close').click();
    await page.locator('details[data-id="1"] summary').click();
    await page.waitForSelector('.logs .log');
    await page.getByRole('button', { name: '复制当前日志' }).click();
    assert.match(await page.evaluate(() => (window as any).__copiedLogs), /粉丝本批 200 人/);
    assert.match(await page.locator('.detail-error').innerText(), /已复制当前 1 条日志/);
    assert.match(await page.locator('.table-wrap').innerText(), /帖子扫描并关注/);
    assert.match(await page.locator('.table-wrap').innerText(), /1 分 0 秒/);
    assert.equal(await page.locator('img,script[src]').count(), 0);
    assert.equal(await page.evaluate(() => (window as any).injected), undefined);
    await page.locator('#refresh').click();
    await page.waitForFunction(() => !(document.querySelector('#refresh') as HTMLButtonElement).disabled);
    assert.equal(await page.locator('details[data-id="1"]').getAttribute('open'), '');
    if (process.env.XBOT_CONSOLE_SCREENSHOT) await page.screenshot({ path: process.env.XBOT_CONSOLE_SCREENSHOT, fullPage: true });
    await page.getByRole('button', { name: '更早日志' }).click();
    await page.waitForFunction(() => document.querySelector('.logs')?.textContent?.includes('更早的日志'));
    await page.getByRole('button', { name: '复制当前日志' }).click();
    assert.match(await page.evaluate(() => (window as any).__copiedLogs), /更早的日志/);
    await page.getByRole('button', { name: '返回最新' }).click();
    await page.waitForFunction(() => document.querySelector('.logs')?.textContent?.includes('粉丝本批'));
    await page.locator('details[data-id="2"] summary').click();
    await page.locator('details[data-id="2"] button[data-action="start"]').click();
    assert.match(await page.locator('#start-dialog').innerText(), /任务使用已导入的 Cookie 启动/);
    await page.locator('#start-target').fill('@fashion');
    await page.locator('#start-submit').click();
    await page.locator('#start-dialog').waitFor({ state: 'hidden' });
    assert.equal(starts, 1);
    assert.equal(await page.locator('details[data-id="1"] button[data-action="start"]').isDisabled(), true);
    await page.locator('#filter').selectOption('running');
    assert.equal(await page.locator('details:visible').count(), 1);
    await page.locator('#search').fill('no-match');
    assert.equal(await page.locator('#no-results').isVisible(), true);
    await page.locator('#start-all').click();
    assert.equal(await page.locator('#start-target').isVisible(), false);
    assert.match(await page.locator('#start-dialog').innerText(), /任务使用已导入的 Cookie 启动/);
    await page.locator('#start-submit').click();
    await page.locator('#start-dialog').waitFor({ state: 'hidden' });
    assert.equal(batchStarts, 1);
    await page.locator('#search').fill('');
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    fail = true; await page.locator('#refresh').click();
    await page.waitForFunction(() => document.querySelector('#notice')?.textContent?.includes('503'));
    assert.equal(await page.locator('details:visible').count(), 1);
    fail = false;
    Object.assign(bob, { status: 'stopped', light: 'stopped', displayStatus: 'stopped' });
    await page.locator('#refresh').click();
    await page.locator('#filter').selectOption('all');
    await page.locator('details[data-id="2"] .account-light.stopped[aria-label="已停止"]').waitFor();
    Object.assign(bob, { invalid: true, displayStatus: 'suspended' });
    await page.locator('#refresh').click();
    await page.locator('#filter').selectOption('invalid');
    await page.getByText('已失效（封禁）').waitFor();
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: '删除失效账号' }).click();
    await page.locator('details[data-id="2"]').waitFor({ state: 'detached' });
    assert.equal(deletes, 1);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('account settings manage the selected PIN by username or UID', { skip: process.env.XBOT_BROWSER_TEST !== '1' }, async () => {
  const executablePath = existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ headless: true, executablePath });
  try {
    const page = await browser.newPage();
    const paths: string[] = [];
    const uid = '1886867120803495936';
    await page.route('http://console.test/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/cookies') return route.fulfill({ contentType: 'text/html', body: readFileSync(new URL('../src/index.html', import.meta.url), 'utf8') });
      paths.push(path);
      if (path === '/api/accounts/by-username/Alice/browser-status') return route.fulfill({ json: { user: { id: '42', username: 'Alice', name: 'Alice' }, authorized: false, browserReady: true, hasXChatPin: false } });
      if (path === `/api/accounts/${uid}/browser-status`) return route.fulfill({ json: { user: { id: uid, username: '', name: uid }, authorized: false, hasCookie: true, hasXChatPin: false } });
      assert.ok(path === '/api/accounts/42/xchat-pin' || path === `/api/accounts/${uid}/xchat-pin`);
      const { pin } = route.request().postDataJSON();
      assert.ok(pin === '0042' || pin === null);
      return route.fulfill({ json: { hasXChatPin: pin !== null } });
    });
    await page.goto('http://console.test/cookies');
    assert.deepEqual(paths, []);
    const query = page.getByLabel('UID 或 X 用户名');
    await query.fill('@Alice');
    await page.getByRole('button', { name: '检查浏览器状态' }).click();
    await page.getByText('浏览器已就绪').waitFor();
    assert.equal(await page.getByRole('button', { name: '创建比特窗口' }).count(), 0);
    await page.getByRole('heading', { name: 'OAuth 授权（可选）' }).waitFor();
    await page.getByLabel('XChat PIN').fill('0042');
    await page.getByRole('button', { name: '保存 PIN', exact: true }).click();
    await page.getByText('已保存 PIN', { exact: true }).waitFor();
    await page.getByRole('button', { name: '移除 PIN' }).click();
    await page.getByText('未保存 PIN', { exact: true }).waitFor();

    await query.fill(uid);
    await page.getByLabel('XChat PIN').waitFor({ state: 'hidden' });
    assert.equal(await query.inputValue(), uid);
    await page.getByRole('button', { name: '检查浏览器状态' }).click();
    await page.getByText(`UID ${uid} · 未录入用户名`).waitFor();
    await page.getByLabel('XChat PIN').fill('0042');
    await page.getByRole('button', { name: '保存 PIN', exact: true }).click();
    await page.getByText('已保存 PIN', { exact: true }).waitFor();
    assert.deepEqual(paths, ['/api/accounts/by-username/Alice/browser-status', '/api/accounts/42/xchat-pin', '/api/accounts/42/xchat-pin',
      `/api/accounts/${uid}/browser-status`, `/api/accounts/${uid}/xchat-pin`]);
  } finally { await browser.close(); }
});
