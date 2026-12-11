/** 统一流程的目标解析：已 clone 的账号只使用持久化目标，不再换目标。 */
import type { AccountRecord } from '../../src/account-store.ts';
import { followApiUnavailable } from '../follow/api-follow.ts';

/** 核对已有用户名的数字 ID；网页兜底只用于同一个目标。 */
export async function verifyRequestedTargetId({ apiLookup, browserLookup, onFallback }: {
  apiLookup?: () => Promise<string | undefined>;
  browserLookup: () => Promise<string>;
  onFallback?: (reason: string) => void;
}) {
  if (apiLookup) {
    let reason = 'X API 未返回数字 ID';
    try {
      const id = await apiLookup();
      if (id) return id;
    } catch (error) {
      const { status, code } = (error ?? {}) as { status?: number; code?: string };
      if (code === 'account_suspended' || (status !== 429 && !followApiUnavailable(error, true))) throw error;
      reason = status ? `X API 暂不可用（HTTP ${status}）` : '无法连接 X API';
    }
    onFallback?.(reason);
  }
  return browserLookup();
}

export function resolveFlowTarget(record: AccountRecord, requested?: string): string {
  const target = requested?.trim().replace(/^@/, '');
  if (record.cloned) {
    if (!record.copiedFromUsername)
      throw new Error('账号已 clone，但账号表里没有目标用户名；请检查 copied_from_username');
    if (target && target.toLowerCase() !== record.copiedFromUsername.toLowerCase())
      throw new Error(`账号已 clone 到 @${record.copiedFromUsername}，不能直接更换目标；请使用新账号`);
    return record.copiedFromUsername;
  }
  if (!target) throw new Error('缺少目标博主，请用 --target <博主用户名> 指定');
  if (!/^[A-Za-z0-9_]{1,15}$/.test(target)) throw new Error('目标用户名无效');
  return target;
}
