import { resolve } from 'node:path';
import { AccountStore } from '../../src/account-store.ts';
import { xApiEnabled } from '../../src/runtime-config.ts';

export function requireActiveAccount(accountId: string, root = resolve('.data')) {
  const store = new AccountStore(root);
  try {
    const account = store.getByUuid(accountId);
    if (!account) throw new Error('未找到账号，请先完成 X 授权');
    if (account.invalid) throw new Error('X 账号已被封禁，跳过浏览器启动');
    return account;
  } finally { store.close(); }
}

/** 自查通过本地 API 持久化封禁状态；暂时无法自查时继续按已有的 Cookie 流程核验。 */
export async function checkBrowserAccount(accountId: string) {
  requireActiveAccount(accountId);
  if (!xApiEnabled()) return requireActiveAccount(accountId);
  const origin = `http://127.0.0.1:${process.env.PORT || '3000'}`;
  try {
    const response = await fetch(`${origin}/api/accounts/${accountId}/me`, {
      headers: { 'X-Local-Request': '1' }, signal: AbortSignal.timeout(5000),
    });
    await response.body?.cancel();
  } catch { /* 临时网络错误不判为封禁。 */ }
  return requireActiveAccount(accountId);
}
