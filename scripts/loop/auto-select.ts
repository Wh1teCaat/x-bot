/** 选出有 Cookie 文件、可尝试自动登录的账号。 */
import type { AccountRecord } from '../../src/account-store.ts';

export function selectCookieAccounts(
  accounts: AccountRecord[],
  hasCookie: (accountId: string) => boolean,
): AccountRecord[] {
  return accounts.filter((account) =>
    Boolean(account.uuid) && !account.invalid && hasCookie(account.uuid!),
  );
}
