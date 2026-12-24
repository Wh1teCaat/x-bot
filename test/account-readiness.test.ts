/** 验证授权账号与浏览器登录和插件状态的绑定规则。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { accountReadiness, readBrowserAccountPath, waitForAccountReady } from '../scripts/account/account-readiness.ts';
import { BrowserAccountSuspendedError, checkBrowserAccountSuspension, requireActiveAccount } from '../scripts/account/account-status.ts';
import { AccountStore } from '../src/account-store.ts';

test('starts only after the matching browser account and plugin are ready', () => {
  assert.equal(accountReadiness(null, 'Alice', true), 'login');
  assert.equal(accountReadiness('/Bob', 'Alice', true), 'wrong_account');
  assert.equal(accountReadiness('/alice', 'Alice', false), 'plugin');
  assert.equal(accountReadiness('/alice', 'Alice', true), 'ready');
});

test('waits through login, account mismatch and plugin authorization before continuing', async () => {
  const hrefs = [null, '/Bob', '/Alice', '/Alice'];
  const statuses = []; let i = 0, pluginChecks = 0;
  await waitForAccountReady({ username: 'Alice', profileHref: async () => hrefs[i],
    pluginReady: async () => ++pluginChecks > 1, wait: async () => { i++; },
    closed: () => false, onStatus: status => statuses.push(status) });
  assert.deepEqual(statuses, ['login', 'wrong_account', 'plugin']);
  assert.equal(pluginChecks, 2);
});

test('reads a signed-in handle from the sidebar when the profile link is absent', { skip: process.env.XBOT_BROWSER_TEST !== '1' }, async () => {
  const executablePath = existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ headless: true, executablePath });
  try {
    const page = await browser.newPage();
    await page.route('https://x.com/home', route => route.fulfill({ contentType: 'text/html', body: `
      <button data-testid="SideNav_AccountSwitcher_Button"><div>Alice</div><div><span>@AlIce</span></div></button>
      <article>@Bob</article>` }));
    await page.goto('https://x.com/home');
    assert.equal(await readBrowserAccountPath(page, 1000), '/AlIce');
    assert.equal(accountReadiness(await readBrowserAccountPath(page, 1000), 'bob', true), 'wrong_account');

    await page.setContent(`
      <button hidden data-testid="SideNav_AccountSwitcher_Button"><div>@Alice</div></button>
      <article>@Alice</article>`);
    assert.equal(await readBrowserAccountPath(page, 300), null);

    await page.setContent(`
      <button data-testid="SideNav_AccountSwitcher_Button"><div>@Alice</div></button>
      <a data-testid="AppTabBar_Profile_Link" href="/Bob">Profile</a>`);
    assert.equal(await readBrowserAccountPath(page, 300), null);

    // 昵称以 @ 开头时，应识别真正的账号 handle 而非把昵称和 handle 判为冲突。
    await page.setContent(`
      <button data-testid="SideNav_AccountSwitcher_Button">
        <div data-testid="UserAvatar-Container-Rubberduckyxox"></div>
        <div>@Rubberducky82</div><div><span>@Rubberduckyxox</span></div>
      </button>`);
    assert.equal(await readBrowserAccountPath(page, 1000), '/Rubberduckyxox');

    // X 新版前端缺少 data-testid 且侧栏为独立 <nav>（不在 <header> 内）时，从主导航栏读取。
    await page.setContent(`
      <nav><a href="/home">Home</a><a href="/explore">Explore</a><a href="/kkado081369">Profile</a></nav>
      <header><div>Home</div><div>For you</div></header>
      <article>@OtherUser</article>`);
    assert.equal(await readBrowserAccountPath(page, 1000), '/kkado081369');

    await page.setContent(`
      <header>
        <nav><a href="/home">Home</a><a href="/explore">Explore</a></nav>
        <div>@DisplayOnly</div><div>@kkado081369</div>
      </header>
      <article>@OtherUser</article>`);
    assert.equal(await readBrowserAccountPath(page, 1000), '/kkado081369');
  } finally { await browser.close(); }
});

test('only a suspension notice for the signed-in account blocks future browser starts', { skip: process.env.XBOT_BROWSER_TEST !== '1' }, async () => {
  const executablePath = existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ headless: true, executablePath });
  const root = await mkdtemp(join(tmpdir(), 'xbot-browser-suspension-'));
  try {
    const store = new AccountStore(root);
    try { store.upsert({ uuid: '123', username: 'Alice', authenticated: true }); } finally { store.close(); }
    const page = await browser.newPage();
    let body = '<article>Your account is suspended</article>';
    await page.route('https://x.com/**', route => route.fulfill({ status: 403, contentType: 'text/html', body }));
    const check = () => checkBrowserAccountSuspension(page, '123', 'Alice', root);

    await page.goto('https://x.com/home');
    await check();
    body = '<h1>Account suspended</h1>';
    await page.goto('https://x.com/Other');
    await check();
    body = '<h1>Your account has been locked</h1>';
    await page.goto('https://x.com/account/access');
    await check();
    body = '<a data-testid="AppTabBar_Profile_Link" href="/Bob">Profile</a><h1>Your account is suspended</h1>';
    await page.goto('https://x.com/home');
    await assert.rejects(check(), /登录账号.*不匹配/);
    assert.equal(requireActiveAccount('123', root).invalid, false);

    body = '<h1>Account suspended</h1>';
    const response = await page.goto('https://x.com/home');
    assert.equal(response?.status(), 403);
    await assert.rejects(check(), BrowserAccountSuspendedError);
    assert.throws(() => requireActiveAccount('123', root), BrowserAccountSuspendedError);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
