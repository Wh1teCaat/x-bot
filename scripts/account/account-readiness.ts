/** 判断独立浏览器能否安全开始已授权账号的单轮任务。 */
import type { Page } from 'playwright';

export type AccountReadiness = 'login' | 'wrong_account' | 'plugin' | 'ready';

/** 从可见的侧栏账号切换器或个人资料链接读取当前账号。 */
export async function readBrowserAccountPath(page: Page, timeout = 15000): Promise<string | null> {
  try {
    const identity = await page.waitForFunction(() => {
      if (!/^https:\/\/(?:www\.)?(?:x|twitter)\.com$/.test(location.origin)) return null;

      const visible = (element: HTMLElement) => element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible';
      const cleanLine = (line: string) => line.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
      const reservedPaths = new Set([
        'home', 'explore', 'notifications', 'messages', 'search', 'compose', 'i', 'settings',
        'lists', 'bookmarks', 'jobs', 'communities', 'tos', 'privacy', 'login', 'logout',
        'signup', 'intent', 'account', 'hashtag', 'download', 'about', 'help',
      ]);
      const handles = new Map<string, string>();
      for (const button of document.querySelectorAll<HTMLElement>('[data-testid="SideNav_AccountSwitcher_Button"]')) {
        if (!visible(button)) continue;
        // 昵称本身可能以 @ 开头（如 @Rubberducky82），账号切换器中真正的用户名总在头像 testid 或最后一行 @handle。
        for (const avatar of button.querySelectorAll<HTMLElement>('[data-testid^="UserAvatar-Container-"]')) {
          const handle = /^UserAvatar-Container-([A-Za-z0-9_]{1,15})$/.exec(avatar.getAttribute('data-testid') || '')?.[1];
          if (handle) handles.set(handle.toLowerCase(), handle);
        }
        let lastHandle: string | undefined;
        for (const line of button.innerText.split('\n')) {
          const handle = /^@([A-Za-z0-9_]{1,15})$/.exec(cleanLine(line))?.[1];
          if (handle) lastHandle = handle;
        }
        if (lastHandle) handles.set(lastHandle.toLowerCase(), lastHandle);
      }
      for (const link of document.querySelectorAll<HTMLAnchorElement>('a[data-testid="AppTabBar_Profile_Link"]')) {
        if (!visible(link) || link.origin !== location.origin) continue;
        const handle = /^\/([A-Za-z0-9_]{1,15})\/?$/.exec(link.pathname)?.[1];
        if (handle) handles.set(handle.toLowerCase(), handle);
      }
      // X 部分账号会下发不含上述 data-testid 的新版前端；仅在旧版标识完全不存在时从主导航栏兜底读取。
      if (handles.size === 0 && !document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"], [data-testid="AppTabBar_Profile_Link"]')) {
        for (const nav of document.querySelectorAll<HTMLElement>('nav')) {
          if (!nav.querySelector('a[href="/home"]')) continue;
          for (const link of nav.querySelectorAll<HTMLAnchorElement>('a[href]')) {
            if (!visible(link) || link.origin !== location.origin) continue;
            const handle = /^\/([A-Za-z0-9_]{1,15})\/?$/.exec(link.pathname)?.[1];
            if (handle && !reservedPaths.has(handle.toLowerCase())) handles.set(handle.toLowerCase(), handle);
          }
        }
        if (handles.size === 0) {
          for (const container of document.querySelectorAll<HTMLElement>('header, nav')) {
            if (!visible(container) || !container.querySelector('a[href="/home"]')) continue;
            let lastHandle: string | undefined;
            for (const line of container.innerText.split('\n')) {
              const handle = /^@([A-Za-z0-9_]{1,15})$/.exec(cleanLine(line))?.[1];
              if (handle) lastHandle = handle;
            }
            if (lastHandle) handles.set(lastHandle.toLowerCase(), lastHandle);
          }
        }
      }
      // 账号切换期间可能同时显示不同用户名，等界面稳定后再判断。
      return handles.size === 1 ? `/${handles.values().next().value}` : null;
    }, undefined, { timeout, polling: 200 });
    try { return await identity.jsonValue(); }
    finally { await identity.dispose(); }
  } catch { return null; }
}

/** 登录账号、授权账号和插件权限都匹配后才允许执行任务。 */
export function accountReadiness(profileHref: string | null, username: string, pluginReady: boolean): AccountReadiness {
  if (!profileHref) return 'login';
  if (profileHref.toLowerCase() !== `/${username.toLowerCase()}`) return 'wrong_account';
  return pluginReady ? 'ready' : 'plugin';
}

/** 等待用户完成登录与插件授权；账号不匹配时不检查插件或执行任务。 */
export async function waitForAccountReady({ username, profileHref, pluginReady, wait, closed, onStatus }: {
  username: string; profileHref: () => Promise<string | null>; pluginReady: () => Promise<boolean>;
  wait: () => Promise<void>; closed: () => boolean; onStatus: (status: AccountReadiness) => void;
}): Promise<void> {
  let last: AccountReadiness | null = null;
  while (!closed()) {
    const href = await profileHref();
    const matching = !!href && href.toLowerCase() === `/${username.toLowerCase()}`;
    const status = accountReadiness(href, username, matching && await pluginReady());
    if (status === 'ready') return;
    if (status !== last) { onStatus(status); last = status; }
    await wait();
  }
  throw new Error('浏览器已关闭');
}
