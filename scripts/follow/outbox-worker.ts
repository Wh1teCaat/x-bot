import '../../src/runtime-config.ts';

import { monitorProcess } from '../../src/runtime-monitor.ts';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { open, readFile, unlink } from 'node:fs/promises';
import { assertBrowserOwner, openBrowserAccountTask } from '../browser/browser-account-task.ts';
import { checkBrowserAccountSuspension, requireActiveAccount } from '../account/account-status.ts';
import { runHumanWarmup } from '../browser/llm/browser-agent.ts';
import { XPageCircuit } from '../browser/x-page-circuit.ts';
import { XPageLogoTimeout } from '../browser/x-page-logo.ts';
import { xPageScope } from '../browser/x-page-scope.ts';
import { runGuardedBrowserFollowBatch } from './browser-follow.ts';
import { FOLLOW_BATCH_INTERVAL_MS, FOLLOW_BATCH_SIZE, FollowOutbox, type OutboxItem } from '../../src/follow-outbox.ts';

const account = process.argv[2];
const confirm = process.argv.includes('--confirm-follow');
if (!/^\d{1,19}$/.test(account || '')) throw new Error('需要账号数字 ID');
const telemetry = monitorProcess(account, 'outbox');
telemetry.stage('准备关注队列');
const lock = `.data/follow-outbox-${account}.lock`;
let owned = false;
for (let attempt = 0; attempt < 2; attempt++) {
  try { const f = await open(lock, 'wx', 0o600); try { await f.writeFile(String(process.pid)); owned = true; } finally { await f.close(); } break; }
  catch (error) {
    if (error.code !== 'EEXIST' || attempt) throw error;
    const pid = (await readFile(lock, 'utf8')).trim();
    if (!/^\d+$/.test(pid)) throw new Error('Outbox 锁无效，请检查');
    try { process.kill(Number(pid), 0); throw new Error('该账号 Outbox 已在运行'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
    await unlink(lock);
  }
}
const controller = new AbortController();
process.once('SIGINT', () => controller.abort()); process.once('SIGTERM', () => controller.abort());
const box = new FollowOutbox('.data/following.sqlite');

async function browserBatch(items: OutboxItem[]) {
  if (controller.signal.aborted) return;
  telemetry.stage('等待 Playwright 浏览器执行关注', 'waiting');
  const circuit = new XPageCircuit(xPageScope(account));
  let task: Awaited<ReturnType<typeof openBrowserAccountTask>> | undefined;
  try {
    if (circuit.isBlocked()) {
      circuit.checkStartup();
      telemetry.stage('执行限流恢复探测');
      task = await openBrowserAccountTask(account, 'follow', controller.signal);
      circuit.attach(task.page, 'login');
      try {
        await circuit.verifyStartup(async () => {
          const response = await task!.page.goto('https://x.com/home', { waitUntil: 'domcontentloaded', timeout: 30_000 });
          if (!response?.ok()) throw new Error(`X 首页加载失败（HTTP ${response?.status() ?? '未知'}）`);
          try { await assertBrowserOwner(task!.page, task!.username); }
          catch (error) {
            if (error instanceof XPageLogoTimeout) circuit.recordPageLimit(error.message);
            throw error;
          }
          if (await task!.page.getByText(/sorry, you are rate limited|速率受限|请求过于频繁/i).first().isVisible().catch(() => false)) {
            circuit.recordPageLimit('X 页面显示速率限制');
            throw new Error('X 页面显示速率限制');
          }
        }, () => console.log('本地 X 页面熔断冷却已到期，关注任务执行只读首页探测恢复。'));
        console.log('X 页面恢复探测通过，已解除本地熔断。');
      } finally {
        circuit.detach();
      }
    } else {
      task = await openBrowserAccountTask(account, 'follow', controller.signal);
    }
    const warmupProbability = Number(process.env.LLM_BROWSER_WARMUP_PROBABILITY ?? 0);
    if (Number.isFinite(warmupProbability) && warmupProbability > 0 && Math.random() * 100 < warmupProbability) {
      telemetry.stage('执行拟人浏览稀释');
      circuit.attach(task.page, 'warmup');
      try {
        await runHumanWarmup({
          page: task.page,
          accountId: account,
          username: task.username,
          mode: 'readonly',
          signal: controller.signal,
          guard: async () => {
            controller.signal.throwIfAborted();
            circuit.guard();
            requireActiveAccount(account);
            await checkBrowserAccountSuspension(task!.page, account, task!.username);
            await assertBrowserOwner(task!.page, task!.username);
          },
        });
      } catch (error) {
        if (controller.signal.aborted || circuit.isBlocked()) throw error;
        console.warn(`拟人浏览跳过，继续执行关注队列：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        circuit.detach();
      }
    }
    telemetry.stage('执行浏览器关注');
    await runGuardedBrowserFollowBatch(task.page, account, task.username, items.map(item => item.target_id), circuit, controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) console.warn(`浏览器关注本批暂停，未处理的目标仍在队列中：${error.message}`);
  } finally {
    circuit.close();
    await task?.close().catch(error => console.warn(`无法关闭浏览器连接：${error.message}`));
  }
}

try {
  box.recover(account);
  console.log(`关注 Outbox 已启动：账号 ${account}，每批最多 ${FOLLOW_BATCH_SIZE} 人，批次间隔 15 分钟。`);
  console.log('关注执行方式：Playwright 打开目标主页');
  while (!controller.signal.aborted) {
    const batch = box.pending(account);
    const wait = Math.max(0, box.nextBatch(account) - Date.now());
    if (!batch.length || wait) { telemetry.stage(wait && batch.length ? '等待下一批关注' : '等待关注候选', 'waiting'); await sleep(Math.min(wait || 5000, 5000), undefined, { signal: controller.signal }).catch(() => {}); continue; }
    if (confirm) {
      telemetry.stage('等待人工确认关注', 'waiting');
      if (!stdin.isTTY) { console.error('需要逐批确认，但当前终端不可交互；Outbox 暂停。'); break; }
      console.log(`待关注本批 ${batch.length} 人：${batch.map(item => '@' + item.username).join(', ')}`);
      const input = createInterface({ input: stdin, output: stdout });
      let answer = ''; try { answer = (await input.question('输入 y 关注本批，其余输入暂停：', { signal: controller.signal })).trim().toLowerCase(); } catch { break; } finally { input.close(); }
      if (!['y', 'yes'].includes(answer)) { console.log('Outbox 已暂停，待关注用户仍在队列中。'); break; }
    }
    // 在发送前持久化下一批时间，即使中途崩溃或重启也不立即再发一批。
    box.schedule(account, Date.now() + FOLLOW_BATCH_INTERVAL_MS);
    await browserBatch(batch);
  }
} finally {
  telemetry.finish(process.exitCode ? 'failed' : controller.signal.aborted ? 'stopped' : 'completed');
  box.close();
  if (owned) await unlink(lock).catch(() => {});
}
