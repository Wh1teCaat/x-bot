import { DatabaseSync } from 'node:sqlite';
import type { BrowserContext, Page } from 'playwright';
import { getCollectorPage } from '../replies/reply-export.ts';
import { withChatPageLock, waitForAccountAction } from './account-outbox-lock.ts';
import { watchBrowserActivity } from './browser-activity.ts';
import { generateCustomerReply, generateDmReply } from './dm-reply.ts';

import { sendBrowserDm } from './browser-dm-send.ts';
import { getTaskPage } from '../browser/task-pages.ts';
export { typeDmText } from './browser-dm-send.ts';

const site = 'https://x.com';
const ids = /^\d{1,19}$/;

type TestOptions = { accountId: string; username: string; peer: string; root: string; signal: AbortSignal; getPin: () => string | null;
  isFollowing: (main: Page) => boolean | Promise<boolean>; llm: any; since?: number; wait?: (ms: number) => Promise<void>; onStage?: (stage: string) => void;
  onPages?: (pages: { main: Page; chat: Page; notifications: Page }) => void };

/** Standalone test sends one welcome and one reply for exactly one selected peer. */
export async function runBrowserDmTest(context: BrowserContext, opts: TestOptions) {
  const { accountId, peer } = opts;
  if (![accountId, peer].every(id => ids.test(id)) || accountId === peer) throw new Error('测试账号或对方账号 ID 无效');
  const controller = new AbortController();
  const signal = AbortSignal.any([opts.signal, controller.signal]);
  const main = await getTaskPage(context, 'main');
  const chat = await context.newPage();
  const notifications = await context.newPage();
  const db = new DatabaseSync(`${opts.root}/dm-web-test.sqlite`);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS dm_test_outbox (account_id TEXT, peer TEXT, event_key TEXT, state TEXT NOT NULL,
      PRIMARY KEY (account_id, peer, event_key));`);
  let work = Promise.resolve(), failure: unknown, welcome = '', welcomeQueued = false, replyQueued = false, completed = false;
  const lock = <T>(action: () => Promise<T>) => withChatPageLock(accountId, action, opts.root);
  const stage = (message: string) => opts.onStage?.(message);
  const enqueue = (key: string, action: () => Promise<string>, onSent: (text: string) => void) => {
    const queued = db.prepare(`INSERT INTO dm_test_outbox VALUES (?, ?, ?, 'queued')
      ON CONFLICT(account_id,peer,event_key) DO UPDATE SET state='queued' WHERE dm_test_outbox.state='failed'`).run(accountId, peer, key);
    if (!queued.changes) return;
    const setState = (state: string) => db.prepare('UPDATE dm_test_outbox SET state=? WHERE account_id=? AND peer=? AND event_key=?').run(state, accountId, peer, key);
    work = work.then(async () => {
      let submitting = false;
      try {
        signal.throwIfAborted();
        const text = await action();
        await lock(() => sendBrowserDm(chat, main, accountId, opts.username, peer, text, signal, opts.getPin, () => {
          setState('sending'); submitting = true;
        }, opts.wait, () => stage('已通过 Playwright 输入 XChat PIN'), () => waitForAccountAction(accountId, { root: opts.root, signal })));
        setState('sent');
        onSent(text);
      } catch (error) {
        setState(submitting ? 'uncertain' : 'failed');
        failure = new Error(submitting ? '私信发送结果未确认，请在会话人工核对。' : (error instanceof Error ? error.message : '私信测试失败'));
        controller.abort();
      }
    });
  };

  let monitoring: Promise<void> | undefined;
  try {
    const pages = { main, chat, notifications };
    if (!await opts.isFollowing(await getCollectorPage(context, main))) throw new Error('未确认发送账号已关注指定接收方');
    monitoring = watchBrowserActivity(context, { ...opts, pages, withChat: lock, since: opts.since ?? Date.now(), signal,
      acceptsChat: event => event.senderId === peer && Boolean(welcome),
      onConnection: ready => { if (ready) stage('聊天 WebSocket 已连接'); }, onChat: () => {},
      onPinEntered: () => stage('已通过 Playwright 输入 XChat PIN'),
      onFollow(event) {
        if (event.followerId !== peer || welcomeQueued) return;
        welcomeQueued = true;
        enqueue(`welcome:${event.eventId}`, () => generateDmReply(opts.llm, { username: event.followerUsername }), text => {
          welcome = text;
          stage('欢迎私信已发送，等待对方回信');
        });
      },
      onChatText(event, text) {
        if (!welcomeQueued || replyQueued) return;
        replyQueued = true;
        enqueue(`reply:${event.messageId}`, async () => {
          if (!welcome) throw new Error('欢迎私信尚未确认发送');
          return generateCustomerReply(opts.llm, [{ role: 'assistant', text: welcome }, { role: 'user', text }]);
        }, () => {
          completed = true;
          stage('回信回复已发送');
          controller.abort();
        });
      },
    });
    void monitoring.catch(() => {});
    await (await getCollectorPage(context, main)).goto(`${site}/home`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    if (await getCollectorPage(context, main) !== main) throw new Error('主流程页绑定失效');
    opts.onPages?.(pages);
    stage('已绑定主流程页，等待指定对方回关');
    await monitoring;
    await work;
    if (failure) throw failure;
    return completed;
  } finally {
    controller.abort();
    await Promise.allSettled([monitoring, work, main.close(), chat.close(), notifications.close()]);
    db.close();
  }
}
