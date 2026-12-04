/** 验证授权账号与浏览器登录和插件状态的绑定规则。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { accountReadiness, readBrowserAccountPath, waitForAccountReady } from '../scripts/account/account-readiness.ts';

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
  } finally { await browser.close(); }
});
