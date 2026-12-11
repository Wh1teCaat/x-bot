import { resolve } from 'node:path';
import type { Page } from 'playwright';
import { AccountStore } from '../../src/account-store.ts';
import { xAccountApiEnabled } from '../../src/runtime-config.ts';
import { readBrowserAccountPath } from './account-readiness.ts';

export class BrowserAccountSuspendedError extends Error {
  constructor(message = 'X 账号已被封禁，跳过浏览器启动') { super(message); }
}

const ownSuspension = /\byour (?:x )?account (?:is|has been|was) (?:(?:permanently|temporarily) )?suspended\b|(?:你的|您的)(?:账号|帐号|账户|帳號|帳戶)(?:已|已被|被)(?:封禁|冻结|停用|凍結)/i;
const suspendedHeading = /^(?:(?:x )?account (?:is |has been |was )?(?:(?:permanently|temporarily) )?suspended|(?:账号|帐号|账户|帳號|帳戶)(?:已|已被|被)(?:封禁|冻结|停用|凍結))[.!。]?$/i;

/** 识别当前登录账号的网页封禁提示，并使用已有账号状态阻止后续启动。 */
export async function checkBrowserAccountSuspension(page: Page, accountId: string, username: string, root = resolve('.data')) {
  const url = new URL(page.url());
  if (!/^https:\/\/(?:www\.)?(?:x|twitter)\.com$/i.test(url.origin)) return;
  const accountPage = /^\/(?:home|account\/(?:access|suspended)|i\/flow\/(?:login|verify))\/?$/.test(url.pathname);
  const notices = page.getByText(ownSuspension);
  const warning = accountPage ? notices.or(page.getByText(suspendedHeading)) : notices;
  const suspended = /^\/account\/suspended\/?$/.test(url.pathname) || await warning.filter({ visible: true }).evaluateAll(elements =>
    elements.some(element => !element.closest('article, [data-testid="tweet"], [data-testid="UserCell"], [data-testid="UserName"], [data-testid="UserDescription"]')),
  ).catch(() => false);
  if (!suspended) return;

  const owner = await readBrowserAccountPath(page, 500);
  if (username && owner && owner.toLowerCase() !== `/${username.toLowerCase()}`) throw new Error(`浏览器的登录账号与 @${username} 不匹配`);
  const store = new AccountStore(root);
  try { store.markSuspended(accountId); } finally { store.close(); }
  throw new BrowserAccountSuspendedError(`X 页面确认 @${username} 的账号已被封禁，停止任务`);
}

export function requireActiveAccount(accountId: string, root = resolve('.data')) {
  const store = new AccountStore(root);
  try {
    const account = store.getByUuid(accountId);
    if (!account) throw new Error('未找到账号，请先导入 Cookie');
    if (account.invalid) throw new BrowserAccountSuspendedError();
    return account;
  } finally { store.close(); }
}

/** 自查通过本地 API 持久化封禁状态；暂时无法自查时继续按已有的 Cookie 流程核验。 */
export async function checkBrowserAccount(accountId: string) {
  const account = requireActiveAccount(accountId);
  if (!xAccountApiEnabled(account)) return account;
  const origin = `http://127.0.0.1:${process.env.PORT || '3000'}`;
  try {
    const response = await fetch(`${origin}/api/accounts/${accountId}/me`, {
      headers: { 'X-Local-Request': '1' }, signal: AbortSignal.timeout(5000),
    });
    await response.body?.cancel();
  } catch { /* 临时网络错误不判为封禁。 */ }
  return requireActiveAccount(accountId);
}
