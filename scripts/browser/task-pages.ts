import type { BrowserContext, Page } from 'playwright';

const marker = 'x-bot-page-role';
type Role = 'main' | 'chat' | 'notifications' | 'follow';
const bound = new WeakMap<BrowserContext, Map<Role, Page>>();
const pageRoles = new WeakMap<Page, Role>();

export async function bindTaskPage(context: BrowserContext, page: Page, role: Role) {
  if (page.isClosed() || page.context() !== context) throw new Error('任务页面不属于当前浏览器');
  const prior = pageRoles.get(page) ?? (page.url() === 'about:blank' ? null : await page.evaluate(key => sessionStorage.getItem(key), marker));
  if (prior && prior !== role) throw new Error('任务页面已绑定其他用途');
  if (prior !== role) {
    await page.addInitScript(({ key, value }) => { if (location.origin === 'https://x.com') sessionStorage.setItem(key, value); }, { key: marker, value: role });
    if (page.url() !== 'about:blank') await page.evaluate(({ key, value }) => sessionStorage.setItem(key, value), { key: marker, value: role });
  }
  pageRoles.set(page, role);
  let roles = bound.get(context);
  if (!roles) { roles = new Map(); bound.set(context, roles); }
  roles.set(role, page);
  return page;
}

/** Restore a named role across CDP connections. Unmarked tabs remain user-owned. */
export async function getTaskPage(context: BrowserContext, role: Role, startupPage?: Page): Promise<Page> {
  const cached = bound.get(context)?.get(role);
  if (cached) {
    if (cached.isClosed()) throw new Error(`已绑定的 ${role} 页面已关闭`);
    return cached;
  }
  for (const page of context.pages()) {
    if (!page.isClosed() && /^https:\/\/x\.com(?:\/|$)/.test(page.url()) &&
      await page.evaluate(key => sessionStorage.getItem(key), marker).catch(() => null) === role) {
      return bindTaskPage(context, page, role);
    }
  }
  return bindTaskPage(context, startupPage ?? await context.newPage(), role);
}
