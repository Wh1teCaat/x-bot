import type { Locator, Page } from 'playwright';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { FollowOutbox } from '../../src/follow-outbox.ts';
import { FollowStore } from '../../src/follow-store.ts';
import { followFromThread } from './thread-follow.ts';
import { actionDelay } from '../browser/action-delay.ts';
import { readBrowserAccountPath } from '../account/account-readiness.ts';
import { waitForAccountAction } from './account-outbox-lock.ts';

const usernamePattern = /^[A-Za-z0-9_]{1,15}$/;
const idPattern = /^\d{1,19}$/;
type Guard = () => void | Promise<void>;
type Relation = 'following' | 'pending';
type ReplySource = { postUrl: string; replyIds: string[] };
class BrowserSearchUnavailable extends Error {}

function validReplySource(postUrl: string, replyIds: unknown): ReplySource | undefined {
  const match = /^https?:\/\/(?:www\.)?(?:x|twitter)\.com(\/[A-Za-z0-9_]{1,15}\/status\/(\d{1,19}))\/?(?:[?#].*)?$/i.exec(postUrl);
  if (!match || !Array.isArray(replyIds)) return;
  const ids = [...new Set(replyIds.filter((id): id is string => typeof id === 'string' && idPattern.test(id) && id !== match[2]))];
  if (ids.length) return { postUrl: `https://x.com${match[1]}`, replyIds: ids };
}

/** 兼容原有队列中的回复来源，从旧轮次保存的筛选结果恢复回复 ID。 */
function replySource(sources: string[], username: string, dataDir: string): ReplySource | undefined {
  let legacySource = false;
  for (const source of sources) {
    if (source.startsWith('{')) {
      const saved = JSON.parse(source);
      const reply = validReplySource(saved.postUrl, saved.replyIds);
      if (reply) return reply;
      legacySource = true;
      continue;
    }
    const old = /^([a-f0-9-]{36}):replies:(https?:\/\/.+)$/i.exec(source);
    if (!old) continue;
    legacySource = true;
    const db = new DatabaseSync(join(dataDir, 'loop.sqlite'), { readOnly: true });
    try {
      const row = db.prepare('SELECT state FROM runs WHERE id=?').get(old[1]);
      if (!row) continue;
      const state = JSON.parse(String(row.state));
      for (const result of [...(state.results ?? []), state]) {
        if (result.post?.url !== old[2]) continue;
        const qualify = result.qualify;
        const candidates = [...(qualify?.qualifiedDirect ?? []), ...(qualify?.qualifiedCandidates ?? [])];
        const candidate = candidates.find(item => item.username?.toLowerCase() === username.toLowerCase());
        const reply = validReplySource(old[2], candidate?.replyIds);
        if (reply) return reply;
      }
    } finally { db.close(); }
  }
  if (legacySource) throw new Error('未找到导出记录中的回复 ID，无法核对原帖里的目标回复');
}

async function accountOnPage(page: Page, username: string) {
  const href = await readBrowserAccountPath(page, 10000);
  if (href?.toLowerCase() !== `/${username.toLowerCase()}`) throw new Error('X 浏览器登录账号与关注队列不一致');
}

function profileButton(page: Page, username: string): Locator {
  const column = page.getByTestId('primaryColumn');
  const relationLabel = new RegExp(`^(?:Follow(?: back)?|Following|Unfollow|Cancel follow request(?: for)?|关注|回关|正在关注|取消关注|取消关注请求) @${username}$`, 'i');
  return column.getByRole('button', { name: relationLabel }).and(column.getByTestId(/^\d{1,19}-(?:follow|unfollow|cancelFollowRequest)$/i));
}

async function readProfile(page: Page, username: string) {
  await page.waitForURL(url => url.origin === 'https://x.com' && url.pathname.replace(/\/$/, '').toLowerCase() === `/${username.toLowerCase()}`, { timeout: 12000 });
  const button = profileButton(page, username);
  await button.waitFor({ state: 'visible', timeout: 10000 });
  const key = await button.getAttribute('data-testid');
  const label = await button.getAttribute('aria-label') ?? '';
  const text = await button.innerText();
  const [, id, kind] = /^(\d{1,19})-(follow|unfollow|cancelFollowRequest)$/i.exec(key ?? '') ?? [];
  if (!id) throw new Error(`无法确认 @${username} 主页的数字 ID`);
  const relation: Relation | undefined = /cancel follow request|取消关注请求/i.test(label) || /^(?:pending|requested|待批准|已请求)$/i.test(text.trim()) || /^cancelfollowrequest$/i.test(kind)
    ? 'pending' : /^unfollow$/i.test(kind) || /^(?:following|正在关注) @/i.test(label) ? 'following' : undefined;
  return { button, id, relation };
}

export async function verifyBrowserFollowing(page: Page, owner: string, targetUsername: string, targetId: string) {
  if (!usernamePattern.test(targetUsername) || !idPattern.test(targetId)) throw new Error('关注目标无效');
  await page.goto(`https://x.com/${targetUsername}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
  await accountOnPage(page, owner);
  const target = await readProfile(page, targetUsername);
  return target.id === targetId && target.relation === 'following';
}

async function searchProfile(page: Page, username: string, expectedAccount: string, guard: Guard) {
  await actionDelay(page);
  await guard();
  await page.goto(`https://x.com/search?${new URLSearchParams({ q: `@${username}`, src: 'typed_query', f: 'user' })}`, { waitUntil: 'domcontentloaded', timeout: 25000 });
  await guard();
  await accountOnPage(page, expectedAccount);
  const profileLink = page.locator(`a[href="/${username}" i]`);
  const cells = page.getByTestId('UserCell');
  const result = cells.filter({ has: profileLink }).or(cells.filter({ has: page.getByText(new RegExp(`^@${username}$`, 'i')) }));
  const unavailable = page.getByTestId('primaryColumn').getByText(/something went wrong\. try reloading|出错了.*重新加载/i);
  await result.or(unavailable).first().waitFor({ state: 'visible', timeout: 12000 });
  await actionDelay(page);
  await guard();
  if (await unavailable.isVisible()) throw new BrowserSearchUnavailable('X 用户搜索暂不可用');
  const link = result.locator(`a[href="/${username}" i]`).first();
  if (await link.isVisible()) await link.click({ timeout: 10000 });
  else await result.getByText(new RegExp(`^@${username}$`, 'i')).click({ timeout: 10000 });
  const profile = await readProfile(page, username);
  await guard();
  return profile;
}

export async function runBrowserFollowBatch(page: Page, account: string, expectedAccount: string, targets: string[], guard: Guard, paused: () => boolean, dataDir = '.data') {
  const path = join(dataDir, 'following.sqlite');
  const box = new FollowOutbox(path), follows = new FollowStore(path);
  const beforeFollow = async () => {
    await waitForAccountAction(account, { root: dataDir });
    await guard();
    if (paused()) throw new Error('账号关注已暂停');
    await accountOnPage(page, expectedAccount);
  };
  let lastFailure: Error | undefined;
  try {
    for (const key of targets) {
      await guard();
      let item = box.queued(account, key);
      if (!item) continue;
      let started = false, limited = false;
      try {
        const username = item.username;
        if (!usernamePattern.test(username) || username.toLowerCase() === expectedAccount.toLowerCase()) throw new Error('关注目标用户名无效或指向当前账号');
        const source = replySource([item.source, ...box.sources(account, key).filter(source => source !== item!.source)], username, dataDir);
        const profile = !source || !idPattern.test(key) ? await searchProfile(page, username, expectedAccount, guard) : undefined;
        const targetId = profile?.id ?? key;
        if (targetId === account || (idPattern.test(key) && targetId !== key)) throw new Error('主页身份与队列中的数字 ID 不匹配');
        item = box.bindTarget(item, targetId);
        if (!item) continue;
        if (!box.begin(account, targetId)) continue;
        started = true;
        const previous = follows.status(account, targetId);
        const reserve = () => {
          const reservation = follows.reserveWithDailyLimit(account, targetId);
          if (reservation === 'limit') { limited = true; throw new Error('已达 24 小时关注尝试上限'); }
          return reservation === 'reserved';
        };
        const record = (relation: Relation | 'uncertain') => follows.record(account, targetId, relation);
        if (previous === 'uncertain') throw new Error('已有待核实的关注请求');
        if (previous && profile && previous !== profile.relation) {
          if (!profile.relation) {
            record('uncertain');
            throw new Error('目标主页未确认本地关注记录，请人工核对');
          }
          record(profile.relation);
        }
        if (!previous && source) {
          const result = await followFromThread(page, { url: source.postUrl }, [{ username, replyIds: source.replyIds }], {
            status: () => follows.status(account, targetId), reserve, record: (_account: string, _name: string, relation: Relation) => record(relation),
          }, async () => {}, guard, { maxNewFollows: 1, expectedAccount, beforeFollow });
          if (!result.matched.length) throw new Error('在原帖中未找到导出的目标回复');
        } else if (!previous && profile) {
          await actionDelay(page);
          await guard();
          await accountOnPage(page, expectedAccount);
          const current = await readProfile(page, username);
          if (current.id !== targetId) throw new Error('点击前目标主页身份发生变化');
          if (current.relation) record(current.relation);
          else {
            await beforeFollow();
            if (!reserve()) throw new Error('该目标已被其他关注任务预留');
            const followButton = current.button.and(page.getByTestId(`${targetId}-follow`))
              .and(page.getByRole('button', { name: new RegExp(`^(?:Follow(?: back)?|关注|回关) @${username}$`, 'i') }));
            await followButton.click({ timeout: 10000 });
            await guard();
            const changedLabel = new RegExp(`^(?:Unfollow|Following|Cancel follow request(?: for)?|取消关注|正在关注|取消关注请求) @${username}$`, 'i');
            const changed = current.button.and(page.getByRole('button', { name: changedLabel }));
            await changed.waitFor({ state: 'visible', timeout: 8000 });
            // Verify in a fresh document without navigating away from the in-flight submission.
            await guard();
            const check = await page.context().newPage();
            try {
              await check.goto(`https://x.com/${username}`, { waitUntil: 'domcontentloaded', timeout: 25000 });
              await guard();
              await accountOnPage(check, expectedAccount);
              const confirmed = await readProfile(check, username);
              await guard();
              if (!confirmed.relation || confirmed.id !== targetId) throw new Error('点击后未能确认关注状态');
              record(confirmed.relation);
            } finally { await check.close(); }
          }
        }
        box.finish(account, targetId, 'done');
        console.log(`浏览器关注 @${username}：${follows.status(account, targetId) === 'pending' ? '等待对方批准' : '已关注'}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`浏览器关注 ${item?.username ?? key}：${message}`);
        const interrupted = paused() || error instanceof BrowserSearchUnavailable;
        if (item && (started || (!interrupted && box.begin(account, item.target_id)))) {
          const uncertain = follows.status(account, item.target_id) === 'uncertain';
          box.finish(account, item.target_id, (limited || interrupted) && !uncertain ? 'queued' : 'manual', message.slice(0, 300));
        }
        lastFailure = error instanceof Error ? error : new Error(message);
        if (limited || interrupted) break;
      }
    }
    if (lastFailure) throw lastFailure;
  } finally { follows.close(); box.close(); }
}
