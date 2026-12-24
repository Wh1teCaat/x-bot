import type { BrowserContext, Page } from 'playwright';
import { pageAction } from './action-delay.ts';
import { XPORTER_EXTENSION_ID } from './extension-packages.ts';
import { FOLLOWER_BATCH_SIZE, type FollowerCheckpoint } from './follower-batch.ts';
import { parseCountValue } from '../replies/reply-candidates.ts';

type Status = {
  running: boolean;
  status: string;
  username?: string;
  exportMode?: string;
  startedAt?: number;
  tweetCount?: number;
  completionReason?: string;
  partialReason?: string;
  userInfo?: { id?: string };
  canResume?: boolean;
  error?: string;
};
type Follower = {
  id?: string;
  username?: string;
  followers_count?: number;
  following_count?: number;
  protected?: boolean;
};

async function message<T>(page: Page, type: string, payload = {}): Promise<T> {
  const result = await page.evaluate(async message => {
    const runtime = (globalThis as any).chrome?.runtime;
    if (!runtime?.sendMessage) throw new Error('XPorter 扩展不可用');
    return runtime.sendMessage(message);
  }, { type, ...payload });
  if (!result) throw new Error(`XPorter 未响应 ${type}`);
  if (result.error && type !== 'GET_STATUS') throw new Error(`XPorter ${type} 失败：${result.error}`);
  return result as T;
}

export async function openXPorter(context: BrowserContext): Promise<Page> {
  const page = await pageAction(() => context.newPage());
  try {
    await pageAction(() => page.goto(`chrome-extension://${XPORTER_EXTENSION_ID}/manifest.json`, {
      waitUntil: 'domcontentloaded', timeout: 15000,
    }), page);
    await message<Status>(page, 'GET_STATUS');
    return page;
  } catch (error) {
    await page.close().catch(() => {});
    throw new Error(`XPorter 扩展未就绪：${error instanceof Error ? error.message : error}`, { cause: error });
  }
}

/** XPorter 2.x 的 Followers 导出按顺序写入本地分块。只读取本次筛选用的记录。 */
async function readRows(page: Page, status: Status, offset: number): Promise<Follower[]> {
  return page.evaluate(async ({ startedAt, count, offset, size }) => {
    const storage = (globalThis as any).chrome.storage.local;
    const key = 'xporter_export_state';
    const state = (await storage.get(key))[key];
    if (!state || state.startedAt !== startedAt || state.tweetCount !== count || state.running ||
        !Number.isSafeInteger(state.totalBatches) || state.totalBatches < 0) {
      throw new Error('XPorter 任务状态与保存的导出分块不一致');
    }
    const end = Math.min(count, offset + size);
    const rows: Follower[][] = [];
    let right = count;
    for (let index = state.totalBatches - 1; index >= 0 && right > offset; index--) {
      const batchKey = `xporter_tweets_batch_${index}`;
      const batch = (await storage.get(batchKey))[batchKey];
      if (!Array.isArray(batch) || !batch.length || batch.length > right) throw new Error('XPorter 导出分块不完整');
      const left = right - batch.length;
      if (left < end) rows.push(batch.slice(Math.max(0, offset - left), end - left));
      right = left;
    }
    const result = rows.reverse().flat();
    if (result.length !== end - offset) throw new Error('XPorter 未保存完整的粉丝批次');
    return result;
  }, { startedAt: status.startedAt, count: status.tweetCount!, offset, size: FOLLOWER_BATCH_SIZE });
}

export async function readXPorterFollowerBatch(
  page: Page, account: string, username: string, checkpoint: FollowerCheckpoint,
  guard: () => void | Promise<void>,
  { ownFollowers = false } = {},
) {
  await guard();
  let status = await message<Status>(page, 'GET_STATUS');
  const owner = await page.evaluate(async () => {
    const key = 'xbot_xporter_owner';
    return (await (globalThis as any).chrome.storage.local.get(key))[key] as
      { account: string; startedAt: number } | undefined;
  });
  const sameTask = Boolean(status.startedAt && owner?.account === account && owner.startedAt === status.startedAt &&
    status.exportMode === 'followers' && status.username?.toLowerCase() === username.toLowerCase());
  if (status.running && !sameTask) throw new Error('XPorter 已在运行其他导出任务');
  const offset = sameTask && checkpoint.taskId === `xporter:${status.startedAt}` ? checkpoint.offset : 0;
  const exhausted = () => status.status === 'complete' && status.completionReason === 'source_exhausted';
  const restart = !sameTask || (!status.running && status.status !== 'complete' && !status.canResume && !status.tweetCount);
  const startOffset = restart ? 0 : offset;
  const limit = startOffset + FOLLOWER_BATCH_SIZE;
  let startedAt = sameTask ? status.startedAt : undefined;
  const deadline = Date.now() + Math.max(30000, Number(process.env.FOLLOWER_EXPORT_TIMEOUT_MS) || 600000);
  const waitForExport = async () => {
    status = await message<Status>(page, 'GET_STATUS');
    while (status.startedAt === startedAt && status.running) {
      await guard();
      if (Date.now() >= deadline) throw new Error(`XPorter 粉丝导出超时（已读取 ${status.tweetCount ?? 0} 人）`);
      await page.waitForTimeout(1000);
      status = await message<Status>(page, 'GET_STATUS');
    }
    await guard();
    if (!startedAt || status.startedAt !== startedAt) throw new Error('XPorter 粉丝任务已切换');
  };
  try {
    if (restart) {
      await message(page, 'SAVE_SETTINGS', {
        settings: { quantityLimit: FOLLOWER_BATCH_SIZE, includeAboutAccountDetails: false, autoExpireEnabled: false },
      });
      await guard();
      await message(page, 'START_EXPORT', { username, exportMode: 'followers', outputFormat: 'csv' });
      status = await message<Status>(page, 'GET_STATUS');
      if (!Number.isSafeInteger(status.startedAt) || status.exportMode !== 'followers' ||
          status.username?.toLowerCase() !== username.toLowerCase()) throw new Error('XPorter 未确认新粉丝任务');
      startedAt = status.startedAt;
      await page.evaluate(owner => (globalThis as any).chrome.storage.local.set({ xbot_xporter_owner: owner }), { account, startedAt });
    } else if (status.canResume && (status.tweetCount ?? 0) < limit) {
      await message(page, 'RESUME_EXPORT');
    }
    await waitForExport();
    if (status.status === 'complete' && status.completionReason === 'limit_reached' && (status.tweetCount ?? 0) < limit) {
      await message(page, 'RESUME_EXPORT', { extraItems: limit - (status.tweetCount ?? 0) });
      await waitForExport();
    }
    if (status.error === 'AUTH_ERROR' || status.status === 'AUTH_ERROR') {
      throw Object.assign(new Error('XPorter 认证失败，请在比特浏览器检查 X 登录及安全验证，粉丝断点已保留'), { code: 'xporter_auth' });
    }
    const count = status.tweetCount ?? 0;
    if (ownFollowers && (status.userInfo?.id !== account || status.partialReason || status.error ||
        status.status !== 'complete' || !Number.isSafeInteger(count))) {
      throw new Error('XPorter 未确认本账号的完整粉丝批次');
    }
    if (count < startOffset || (count < limit && !exhausted())) {
      throw new Error(`XPorter 粉丝导出未完成（已读取 ${count} 人，状态 ${status.error || status.status}）`);
    }
    const rows = await readRows(page, status, startOffset);
    const candidates = rows.filter(user => ownFollowers || user.protected !== true).map(user => {
      if (!user.username || !/^[A-Za-z0-9_]{1,15}$/.test(user.username) ||
          typeof user.id !== 'string' || !/^\d{1,19}$/.test(user.id)) throw new Error('XPorter 导出了无效的用户 ID 或用户名');
      return {
        username: user.username, userId: user.id, profileUrl: `https://x.com/${user.username}`, replies: [],
        followers: parseCountValue(user.followers_count), following: parseCountValue(user.following_count),
      };
    });
    // 博主采集的断点也计入跳过的私密账号。
    const nextOffset = startOffset + rows.length;
    return {
      taskId: `xporter:${startedAt}`, candidates, nextOffset,
      scannedCount: rows.length, skippedProtected: rows.length - candidates.length,
      done: exhausted() && nextOffset >= count,
    };
  } catch (error) {
    const current = await message<Status>(page, 'GET_STATUS').catch(() => null);
    if (startedAt && current?.startedAt === startedAt && current.running) {
      await message(page, 'STOP_EXPORT').catch(() => {});
    }
    throw error;
  }
}

/** 从新开的 XPorter 实例读取本账号的全部粉丝，包括私密账号。 */
export async function readOwnXPorterFollowers(page: Page, account: string, username: string, guard: () => void | Promise<void>) {
  const followers = new Map<string, string>();
  let checkpoint: FollowerCheckpoint = { taskId: null, offset: 0, due: 0, done: false };
  for (;;) {
    const batch = await readXPorterFollowerBatch(page, account, username, checkpoint, guard, { ownFollowers: true });
    if ((checkpoint.taskId && batch.taskId !== checkpoint.taskId) || (!batch.done && batch.nextOffset <= checkpoint.offset)) {
      throw new Error('XPorter 本账号粉丝导出的任务或断点已变化');
    }
    for (const follower of batch.candidates) {
      if (follower.userId === account) throw new Error('XPorter 粉丝列表包含当前账号');
      followers.set(follower.userId, follower.username);
    }
    if (batch.done) return followers;
    checkpoint = { ...checkpoint, taskId: batch.taskId, offset: batch.nextOffset };
  }
}
