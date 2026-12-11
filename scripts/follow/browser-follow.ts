import { checkBrowserAccountSuspension, requireActiveAccount } from '../account/account-status.ts';
import type { XPageCircuit } from '../browser/x-page-circuit.ts';
import type { Locator, Page, Request, Response } from 'playwright';
import { join } from 'node:path';
import { FOLLOW_BATCH_INTERVAL_MS, FollowOutbox } from '../../src/follow-outbox.ts';
import { FollowStore } from '../../src/follow-store.ts';
import { actionDelay } from '../browser/action-delay.ts';
import { readBrowserAccountPath } from '../account/account-readiness.ts';
import { waitForAccountAction } from './account-outbox-lock.ts';
import { isXLogoOnly, waitForXPageContent, XPageLogoTimeout } from '../browser/x-page-logo.ts';

const usernamePattern = /^[A-Za-z0-9_]{1,15}$/;
const idPattern = /^\d{1,19}$/;
type Guard = (page: Page, httpStatus?: number, logoTimeout?: XPageLogoTimeout) => void | Promise<void>;
type Relation = 'following' | 'pending';
class BrowserFollowPaused extends Error {}

async function accountOnPage(page: Page, username: string) {
  const href = await readBrowserAccountPath(page, 10000);
  if (!href && await isXLogoOnly(page)) throw new XPageLogoTimeout();
  if (href?.toLowerCase() !== `/${username.toLowerCase()}`) throw new BrowserFollowPaused('X 浏览器登录账号与关注队列不一致');
}

function profileButton(page: Page, username: string): Locator {
  const column = page.getByTestId('primaryColumn');
  const relationLabel = new RegExp(`^(?:Follow(?: back)?|Following|Unfollow|Cancel follow request(?: for)?|关注|回关|正在关注|取消关注|取消关注请求) @${username}$`, 'i');
  return column.getByRole('button', { name: relationLabel }).and(column.getByTestId(/^\d{1,19}-(?:follow|unfollow|cancelFollowRequest)$/i));
}

async function readProfile(page: Page, username: string) {
  await page.waitForURL(url => url.origin === 'https://x.com' && url.pathname.replace(/\/$/, '').toLowerCase() === `/${username.toLowerCase()}`, { timeout: 12000 });
  const button = profileButton(page, username);
  await waitForXPageContent(page, button, 10000);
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

async function openProfile(page: Page, username: string | undefined, targetId: string, expectedAccount: string, guard: Guard) {
  const path = username ? `/${username}` : `/i/user/${targetId}`;
  const response = await page.goto(`https://x.com${path}`, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(async error => {
    await guard(page);
    throw error;
  });
  await guard(page, response?.status());
  if (response?.status() === 429) throw new BrowserFollowPaused('X 页面返回 HTTP 429');
  if (!response?.ok()) throw new Error(`X 目标主页返回 HTTP ${response?.status() ?? '未知'}`);
  if (!username) {
    const profilePath = /^\/([A-Za-z0-9_]{1,15})\/?$/;
    await page.waitForURL(url => url.origin === 'https://x.com' && profilePath.test(url.pathname), { timeout: 12000 });
    username = profilePath.exec(new URL(page.url()).pathname)?.[1];
    if (!username) throw new Error(`无法从数字 ID ${targetId} 打开目标主页`);
  }
  await accountOnPage(page, expectedAccount);
  const profile = await readProfile(page, username).catch(async error => {
    await guard(page);
    throw error;
  });
  await guard(page);
  return { ...profile, username };
}

async function clickFollow(page: Page, button: Locator, changed: Locator, guard: Guard) {
  let submission: Promise<Response | null> | undefined;
  const observe = (request: Request) => {
    const url = new URL(request.url());
    if (submission || request.method() !== 'POST' || url.protocol !== 'https:' || !/(^|\.)(x|twitter)\.com$/.test(url.hostname) ||
      !/(?:\/graphql\/[^/]+\/CreateFriendship|\/1\.1\/friendships\/create\.json)\/?$/.test(url.pathname)) return;
    submission = page.waitForEvent('requestfinished', { predicate: finished => finished === request, timeout: 10000 })
      .then(() => request.response()).catch(() => null);
  };
  page.on('request', observe);
  try {
    // 后台标签页可能没有渲染帧。核对控件后用键盘激活，避免等待鼠标点击所需的逐帧稳定性检查。
    await button.evaluate(element => {
      if (!(element instanceof HTMLButtonElement) || element.matches(':disabled') || element.closest('[inert], [aria-disabled="true"]')) {
        throw new Error('X 关注按钮不可用');
      }
      element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      const { x, y, width, height } = element.getBoundingClientRect();
      const hit = document.elementFromPoint(x + width / 2, y + height / 2);
      if (!width || !height || getComputedStyle(element).visibility !== 'visible' || !hit || !element.contains(hit)) {
        throw new Error('X 关注按钮不可见或被遮挡');
      }
    }, undefined, { timeout: 10000 });
    await button.press('Enter', { timeout: 10000 });
    await guard(page);
    await waitForXPageContent(page, changed, 8000).catch(async error => {
      await guard(page);
      throw error;
    });
    if (submission) {
      const response = await submission;
      await guard(page, response?.status());
      if (!response?.ok()) throw new Error('未能确认 X 接收了关注请求');
    }
  } finally { page.off('request', observe); }
}

export async function runGuardedBrowserFollowBatch(page: Page, account: string, username: string, targets: string[], circuit: XPageCircuit, signal: AbortSignal) {
  circuit.attach(page, 'follow');
  let paused = false;
  const guard: Guard = async (current, httpStatus, logoTimeout) => {
    paused = true;
    signal.throwIfAborted();
    circuit.guard();
    requireActiveAccount(account);
    await checkBrowserAccountSuspension(current, account, username);
    if (logoTimeout) {
      circuit.recordPageLimit(logoTimeout.message);
      throw logoTimeout;
    }
    if (httpStatus === 429 || await current.getByText(/sorry, you are rate limited|you are unable to follow more people at this time|速率受限|请求过于频繁/i).first().isVisible().catch(() => false)) {
      circuit.recordPageLimit();
      throw new Error('X 页面显示速率限制');
    }
    if (/^\/(?:login|account\/access|i\/flow\/(?:login|verify))(?:\/|$)/.test(new URL(current.url()).pathname)) {
      throw new Error('X 要求登录或验证');
    }
    paused = false;
  };
  try {
    await runBrowserFollowBatch(page, account, username, targets, guard, () => paused || signal.aborted || circuit.isBlocked());
  } finally { circuit.detach(); }
}

export async function runBrowserFollowBatch(page: Page, account: string, expectedAccount: string, targets: string[], guard: Guard, paused: () => boolean, dataDir = '.data') {
  const path = join(dataDir, 'following.sqlite');
  const box = new FollowOutbox(path), follows = new FollowStore(path);
  let lastFailure: Error | undefined;
  try {
    for (const key of targets) {
      await guard(page);
      let item = box.queued(account, key);
      if (!item) continue;
      let started = false, limited = false;
      try {
        const numericId = idPattern.test(key);
        const queuedName = usernamePattern.test(item.username) && item.username !== key ? item.username : undefined;
        if ((!numericId && !queuedName) || key === account || queuedName?.toLowerCase() === expectedAccount.toLowerCase()) {
          throw new Error('关注目标无效或指向当前账号');
        }
        await actionDelay(page);
        await guard(page);
        const profile = await openProfile(page, queuedName, key, expectedAccount, guard);
        const { id: targetId, username } = profile;
        if (targetId === account || (numericId && targetId !== key)) throw new Error('主页身份与队列中的数字 ID 不匹配');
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
        if (profile.relation) {
          if (previous !== profile.relation) record(profile.relation);
        } else if (previous) {
          record('uncertain');
          throw new Error('目标主页未确认本地关注记录，请人工核对');
        } else {
          await actionDelay(page);
          await guard(page);
          await waitForAccountAction(account, { root: dataDir });
          await guard(page);
          await accountOnPage(page, expectedAccount);
          const current = await readProfile(page, username);
          await guard(page);
          if (current.id !== targetId) throw new Error('点击前目标主页身份发生变化');
          if (current.relation) record(current.relation);
          else {
            if (!reserve()) throw new Error('该目标已被其他关注任务预留');
            // 浏览器可能等待窗口或逐个处理很久，按本批最后一次尝试延长冷却。
            box.schedule(account, Date.now() + FOLLOW_BATCH_INTERVAL_MS);
            const followButton = current.button.and(page.getByTestId(`${targetId}-follow`))
              .and(page.getByRole('button', { name: new RegExp(`^(?:Follow(?: back)?|关注|回关) @${username}$`, 'i') }));
            const changedLabel = new RegExp(`^(?:Unfollow|Following|Cancel follow request(?: for)?|取消关注|正在关注|取消关注请求) @${username}$`, 'i');
            const changed = current.button.and(page.getByRole('button', { name: changedLabel }));
            await clickFollow(page, followButton, changed, guard);
            // 提交结束后用同一标签页重新读取真实关系。
            await guard(page);
            const confirmed = await openProfile(page, username, targetId, expectedAccount, guard);
            if (!confirmed.relation || confirmed.id !== targetId) throw new Error('点击后未能确认关注状态');
            record(confirmed.relation);
          }
        }
        box.finish(account, targetId, 'done');
        console.log(`浏览器关注 @${username}：${follows.status(account, targetId) === 'pending' ? '等待对方批准' : '已关注'}`);
      } catch (error) {
        if (error instanceof XPageLogoTimeout) {
          try { await guard(page, undefined, error); } catch { /* 保留首次确认的页面错误和条目状态。 */ }
        }
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`浏览器关注 ${item?.username ?? key}：${message}`);
        const interrupted = paused() || error instanceof BrowserFollowPaused || error instanceof XPageLogoTimeout;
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
