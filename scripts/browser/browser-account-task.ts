import { checkXVerification } from '../browser/x-verification.ts';
import type { Page } from 'playwright';
import { connectTestingBrowser } from './browser-connection.ts';
import { getTaskPage } from './task-pages.ts';
import { requireActiveAccount } from '../account/account-status.ts';
import { readBrowserAccountPath } from '../account/account-readiness.ts';
import { sharedBrowserPort, startSharedBrowser } from './shared-browser.ts';
import { isXLogoOnly, XPageLogoTimeout } from './x-page-logo.ts';

export async function openBrowserAccountTask(accountId: string, role: 'main' | 'follow' = 'main', signal?: AbortSignal) {
  requireActiveAccount(accountId);
  signal?.throwIfAborted();
  const inherited = sharedBrowserPort(accountId);
  const host = inherited ? undefined : startSharedBrowser(accountId, process.env, true);
  let browser: Awaited<ReturnType<typeof connectTestingBrowser>> | undefined;
  const cancel = () => { void host?.close(); };
  signal?.addEventListener('abort', cancel, { once: true });
  const close = async () => {
    signal?.removeEventListener('abort', cancel);
    try { await browser?.close(); } finally { await host?.close(); }
  };
  try {
    const port = inherited ?? sharedBrowserPort(accountId, await host!.ready)!;
    signal?.throwIfAborted();
    const { username } = requireActiveAccount(accountId);
    browser = await connectTestingBrowser({ port, noDefaults: true });
    const context = browser.contexts()[0];
    if (!context) throw new Error('共享浏览器没有上下文');
    const page = await getTaskPage(context, role);
    if (page.url() === 'about:blank') await page.goto('https://x.com/home', { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await assertBrowserOwner(page, username);
    return { page, username, close };
  } catch (error) { await close().catch(() => {}); throw error; }
}

export async function assertBrowserOwner(page: Page, username: string) {
  checkXVerification(page.url());
  const href = await readBrowserAccountPath(page);
  checkXVerification(page.url());
  if (!href && !await isXLogoOnly(page)) throw new Error('任务页无法确认登录身份，请检查比特浏览器页面');
  if (!href) throw new XPageLogoTimeout();
  if (href?.toLowerCase() !== `/${username.toLowerCase()}`) throw new Error('任务页登录账号不一致');
}

export async function withBrowserAccountTask<T>(accountId: string, action: (page: Page, username: string) => Promise<T>): Promise<T> {
  const task = await openBrowserAccountTask(accountId);
  try { return await action(task.page, task.username); } finally { await task.close(); }
}
