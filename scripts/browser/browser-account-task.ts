import { randomBytes } from 'node:crypto';
import type { Page } from 'playwright';
import { BitBrowserClient } from './bitbrowser-client.ts';
import { getBitBinding } from './bitbrowser-binding.ts';
import { connectBitBrowserCDP } from './browser-connection.ts';
import { closeBitBrowserWindow } from './bitbrowser-pool-state.ts';
import { findCookieFile, loadCookieJar } from './cookies.ts';
import { getTaskPage } from './task-pages.ts';
import { requireActiveAccount } from '../account/account-status.ts';
import { readBrowserAccountPath } from '../account/account-readiness.ts';

/** Owns an isolated window and a single named task page; never adopts listener tabs. */
export async function openBrowserAccountTask(accountId: string) {
  const account = requireActiveAccount(accountId);
  const file = await findCookieFile(accountId);
  if (!file) throw new Error('账号缺少 Cookie 文件');
  const jar = await loadCookieJar(file);
  const binding = await getBitBinding(accountId);
  const client = new BitBrowserClient(binding?.apiUrl || process.env.BITBROWSER_API_URL || 'http://127.0.0.1:54345');
  await client.health();
  const id = await client.createActivityWindow(`x-bot-activity-${accountId}-${randomBytes(4).toString('hex')}`);
  let browser: Awaited<ReturnType<typeof connectBitBrowserCDP>> | undefined, opened = false;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    try {
      if (opened) await closeBitBrowserWindow(client, id, browser);
      await client.deleteWindow(id);
    } finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
  })();
  const stop = () => { void close().catch(() => {}); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    if (!await client.isolated(id)) throw new Error('任务窗口数据同步未关闭');
    opened = true;
    const { ws } = await client.open(id, [], { loadExtensions: false });
    browser = await connectBitBrowserCDP(ws);
    const context = browser.contexts()[0];
    if (!context) throw new Error('任务窗口没有浏览器上下文');
    await context.addCookies(jar.cookies);
    const page = await getTaskPage(context, 'main');
    await page.goto('https://x.com/home', { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await assertBrowserOwner(page, account.username);
    return { page, username: account.username, close };
  } catch (error) { await close().catch(() => {}); throw error; }
}

export async function assertBrowserOwner(page: Page, username: string) {
  if ((await readBrowserAccountPath(page))?.toLowerCase() !== `/${username.toLowerCase()}`) throw new Error('任务页登录账号不一致');
}

export async function withBrowserAccountTask<T>(accountId: string, action: (page: Page, username: string) => Promise<T>): Promise<T> {
  const task = await openBrowserAccountTask(accountId);
  try { return await action(task.page, task.username); } finally { await task.close(); }
}
