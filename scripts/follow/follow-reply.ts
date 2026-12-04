import '../../src/runtime-config.ts';
import { xApiEnabled } from '../../src/runtime-config.ts';
/** 独立的回关监听 + 私信回复命令：npm run follow-reply -- <账号数字ID> [--mock] [--app]。 */

import { monitorProcess, recordRuntimeEvent } from '../../src/runtime-monitor.ts';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import { FollowStore } from '../../src/follow-store.ts';
import { AccountStore } from '../../src/account-store.ts';
import { makeLlm } from '../loop/loop-llm.ts';
import { ensureHello, generateDmReply, LocalDmClient, createReplyDispatcher } from './dm-reply.ts';
import { makeActivityApi, ensureFollowSubscription, ensureMessageSubscription, receiveFollowEvents, withActivityStreamLock, type FollowEvent } from './activity-stream.ts';
import { createCustomerService } from './customer-service.ts';
import { queueInboundFollow, completedInboundFollows } from './inbound-follow.ts';
import { watchBitBrowserActivity } from './browser-activity.ts';
import { getBitBinding } from '../browser/bitbrowser-binding.ts';
import { withExporterLock } from '../browser/exporter-lock.ts';
import { requireActiveAccount } from '../account/account-status.ts';
import { createBrowserDmOutbox } from './browser-dm-outbox.ts';
import { withChatPageLock } from './account-outbox-lock.ts';

const accountId = process.argv[2];
const mock = process.argv.includes('--mock');
const explicitAppMode = process.argv.includes('--app');
const useApi = explicitAppMode || xApiEnabled();
const appToken = process.env.X_ACTIVITY_APP_BEARER_TOKEN;
if (!/^\d{1,19}$/.test(accountId || '')) {
  console.error('用法：npm run follow-reply -- <账号数字ID> [--mock] [--app]');
  process.exit(1);
}
if (!mock && useApi && !appToken) throw new Error('请在 .env 配置 X_ACTIVITY_APP_BEARER_TOKEN');
if (!mock && !explicitAppMode && (!existsSync('.data/accounts.sqlite') || !existsSync('.data/key'))) throw new Error('找不到账号数据库或加密密钥，请先完成授权，或使用 --app 连接应用流');

const controller = new AbortController();
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());

/** 不访问 X、不调用真实 LLM、不写真实数据库的端到端自测。 */
async function runMockSelfTest(accountId: string): Promise<void> {
  console.log('=== 回关私信回复 mock 自测（不访问 X、不调用真实 LLM、不写真实数据库） ===\n');

  console.log('1) ensureHello 首句兜底:');
  const helloCases: Array<[string, string]> = [
    ['hello world', 'hello world'],
    ['Hi there!', 'hello Hi there!'],
    ['Hello, nice to meet you', 'Hello, nice to meet you'],
  ];
  for (const [input, expected] of helloCases) {
    const got = ensureHello(input);
    if (got !== expected) throw new Error(`ensureHello(${JSON.stringify(input)}) 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(got)}`);
    console.log(`   ${JSON.stringify(input)} -> ${JSON.stringify(got)} ✓`);
  }

  console.log('\n2) 私信生成（mock LLM）:');
  const mockGenerate = async (follower: { username: string }) => ensureHello(`there, thanks for following, ${follower.username || 'friend'}!`);
  const generated = await mockGenerate({ username: 'alice' });
  console.log(`   生成: ${JSON.stringify(generated)}`);
  if (!/^hello\b/i.test(generated)) throw new Error('生成结果未以 hello 开头');

  console.log('\n3) dispatcher 全链路（事件去重 → 生成 → 发送）:');
  const sent: Array<{ accountId: string; recipientId: string; text: string }> = [];
  const store = new FollowStore(':memory:');
  const dispatcher = createReplyDispatcher({
    generate: mockGenerate,
    send: async (acct, recipientId, text) => { sent.push({ accountId: acct, recipientId, text }); },
    onError: (m) => console.log('   [error]', m),
    onSent: (m) => console.log('   [sent]', m),
  });
  const events = [
    { eventId: 'mock-e1', accountId, followerId: '1001', followerUsername: 'alice' },
    { eventId: 'mock-e1', accountId, followerId: '1001', followerUsername: 'alice' }, // 重复事件
    { eventId: 'mock-e2', accountId, followerId: '1002', followerUsername: 'bob' },
  ];
  for (const ev of events) {
    const outcome = store.recordInboundFollow(ev.eventId, ev.accountId, ev.followerId, undefined);
    if (outcome === '重复事件') { console.log(`   [skip] 重复事件 ${ev.eventId}`); continue; }
    dispatcher.enqueue(ev.accountId, ev.followerId, ev.followerUsername);
  }
  await dispatcher.drain();
  store.close();

  if (sent.length !== 2) throw new Error(`期望发送 2 条，实际 ${sent.length} 条`);
  if (sent[0].recipientId !== '1001' || sent[1].recipientId !== '1002') throw new Error('发送对象或顺序错误');
  console.log(`   实际发送 ${sent.length} 条: ${sent.map(s => s.text).join(' | ')}`);

  console.log('\n=== mock 自测全部通过 ✓ ===');
}

/** 真实模式：订阅入站关注 + 落库 + 生成并发送私信。 */
async function runReal(accountId: string): Promise<void> {
  const telemetry = monitorProcess(accountId, 'activity');
  telemetry.stage('准备回关与私信监听');
  const runListener = async () => {
    const account = explicitAppMode ? null : requireActiveAccount(accountId);
    const getPin = () => {
      const store = new AccountStore('.data');
      try { return store.getXChatPin(accountId); } finally { store.close(); }
    };
    const apiDm = useApi ? new LocalDmClient() : null;
    const browserOutbox = createBrowserDmOutbox(accountId, account?.username ?? '', controller.signal, getPin, '.data',
      apiDm ? (acct, peer, text) => apiDm.send(acct, peer, text) : undefined);
    const dmClient = browserOutbox;
    let llm: any = null;
    const llmConfigured = Boolean(process.env.LLM_API_KEY && process.env.LLM_MODEL && process.env.LLM_BASE_URL);
    let llmWarningLogged = false;
    const ensureLlm = () => { if (!llm) llm = makeLlm(); return llm; };
    const customer = createCustomerService({ llm: ensureLlm, dm: dmClient, requireConnection: true, accountId, llmWelcome: true });
    customer.startFollowupMonitoring();
    let streamConnected = false;
    const welcome = (acct: string, peer: string, username: string) => {
      if (llmConfigured) customer.queueWelcome(acct, peer, username);
    };
    const scan = () => { for (const item of completedInboundFollows()) if (item.account_id === accountId) welcome(item.account_id, item.target_id, item.username); };
    const worker = process.argv.includes('--no-outbox') ? null : spawn(process.execPath, ['scripts/follow/outbox-worker.ts', accountId, ...(process.argv.includes('--confirm-follow') ? ['--confirm-follow'] : [])], { stdio: 'inherit' });
    worker?.once('error', () => console.error('关注队列启动失败；请检查日志并手动启动 Outbox。'));
    const timer = setInterval(() => { try { if (streamConnected) scan(); } catch { console.error('检查已确认回关失败，将稍后重试。'); } }, 5000);

    const connection = (ready: boolean, state: string) => {
      streamConnected = ready;
      customer.setConnection(ready);
      telemetry.stage(state, ready ? 'running' : 'waiting');
    };
    const onFollow = (event: FollowEvent) => {
      if (event.accountId !== accountId) return;
      const eventMessage = JSON.stringify({ eventId: event.eventId, time: event.occurredAt, followerId: event.followerId, follower: event.followerUsername, accountId: event.accountId });
      if (event.accountId === accountId) console.log(eventMessage);
      {
        const { outcome, status, queued } = queueInboundFollow(event);
        if (event.accountId === accountId) console.log(`关注事件已保存：${outcome}`);
        else recordRuntimeEvent(event.accountId, `${eventMessage}\n关注事件已保存：${outcome}`);
        if (queued) console.log(`已将 @${event.followerUsername || event.followerId} 加入回关队列。`);
        if (status === 'following') {
          if (llmConfigured || !customer.hasPin(event.accountId)) welcome(event.accountId, event.followerId, event.followerUsername);
          else if (!llmConfigured && !llmWarningLogged) { llmWarningLogged = true; console.log('未配置 LLM，跳过回关私信回复。'); }
        }
      }
    };
    try {
      if (!llmConfigured) console.log('未配置 LLM，暂停生成欢迎和回复消息。');
      console.log(`事件监听和私信发送方式：${useApi ? 'X API' : 'Playwright + 网页 WebSocket'}`);
      if (useApi) {
        const api = makeActivityApi({ accountId, useAppToken: true, appToken, controller });
        const userApi = makeActivityApi({ accountId, useAppToken: false, controller });
        console.log(await ensureFollowSubscription(api, accountId, userApi));
        for (const eventType of ['dm.received', 'chat.received'] as const) {
          try { console.log(await ensureMessageSubscription(api, accountId, eventType, userApi)); }
          catch (error) { console.error(`${eventType} 订阅失败：${error instanceof Error ? error.message : String(error)}`); }
        }
        await receiveFollowEvents(api, controller, onFollow, state => connection(state === '监听关注与回关事件', state),
          event => { if (llmConfigured && event.accountId === accountId) customer.dm(event); }, event => { if (llmConfigured && event.accountId === accountId) customer.chat(event); });
        return;
      }

      const { username } = requireActiveAccount(accountId);
      const apiUrl = (await getBitBinding(accountId))?.apiUrl || process.env.BITBROWSER_API_URL || 'http://127.0.0.1:54345';
      const since = Date.now();
      for (;;) {
        if (controller.signal.aborted) break;
        requireActiveAccount(accountId);
        connection(false, '准备网页回关与私信监听');
        try {
          await watchBitBrowserActivity(apiUrl, {
            accountId, username, since, signal: controller.signal,
            getPin,
            withChat: action => withChatPageLock(accountId, action),
            onPagesReady: pages => browserOutbox.bind(pages),
            onFollow,
            onChat: event => {
              console.log(`WebSocket 收到 XChat 消息：账号 ${accountId}，发送者 ${event.senderId}，消息 ID ${event.messageId}。`);
              customer.observeBrowserChat(event);
            },
            onChatText: (event, text) => { if (llmConfigured) customer.browserChat(event, text); },
            onConnection: ready => connection(ready, ready ? '监听网页登录通知与聊天 WebSocket' : '等待聊天 WebSocket 连接'),
          });
        } catch {
          if (!controller.signal.aborted) console.warn('网页监听中断，30 秒后重试。请检查比特浏览器和 X Cookie。');
        } finally { browserOutbox.bind(undefined); }
        await delay(30_000, undefined, { signal: controller.signal }).catch(() => {});
      }
    } finally { clearInterval(timer); if (worker?.exitCode === null) worker.kill('SIGTERM'); await customer.close(); browserOutbox?.close(); }
  };
  if (useApi) await withActivityStreamLock(runListener);
  else await withExporterLock(runListener, { lockPath: resolve('.data', `browser-activity-${accountId}.lock`), timeoutMs: 1000 });
}

async function main() {
  if (mock) {
    await runMockSelfTest(accountId);
    process.exit(0);
  }
  await runReal(accountId);
}

main().catch(error => { if (!controller.signal.aborted) { console.error(error.message); process.exitCode = 1; } });
