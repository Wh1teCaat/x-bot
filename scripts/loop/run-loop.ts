import { xTaskResponse } from '../browser/x-task-response.ts';
import { getTaskPage } from '../browser/task-pages.ts';
import '../../src/runtime-config.ts';
/** 启动单轮任务队列，并将执行与半开探测交给子进程。 */

import { monitorProcess } from '../../src/runtime-monitor.ts';
import { DatabaseSync } from 'node:sqlite';
import { mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { connectTestingBrowser } from '../browser/browser-connection.ts';
import { withExporterLock } from '../browser/exporter-lock.ts';
import { sharedBrowserPort } from '../browser/shared-browser.ts';
import { findBloggerPosts, getCollectorPage } from '../replies/reply-export.ts';
import { ResilienceStore } from './resilience.ts';
import { createLoopOrchestrator } from './loop-orchestrator.ts';
import { parseLoopArguments } from './loop-arguments.ts';
import { runPageScope, xPageScope } from '../browser/x-page-scope.ts';
import { readBrowserAccountPath } from '../account/account-readiness.ts';

let args;
try { args = parseLoopArguments(process.argv.slice(2)); }
catch (error) { console.error(`参数错误：${error.message}`); process.exit(1); }
await mkdir('.data/loop-runs', { recursive: true });
const db = new DatabaseSync('.data/loop.sqlite');
db.exec('PRAGMA busy_timeout=10000');
db.exec(`CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, status TEXT NOT NULL, stage TEXT NOT NULL, state TEXT NOT NULL, error TEXT, pid INTEGER, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS runs_updated_at ON runs(updated_at DESC);`);
new ResilienceStore(db);
const runId = args.resumeId || randomUUID();
const saved = args.resumeId ? db.prepare('SELECT state FROM runs WHERE id=?').get(runId) : undefined;
if (args.resumeId && !saved) { console.error('未找到任务'); db.close(); process.exit(1); }
const state = JSON.parse(String(saved?.state || '{}'));
if (args.accountId && state.followAccountId && args.accountId !== state.followAccountId) {
  console.error('恢复任务的授权账号与原任务不一致'); db.close(); process.exit(1);
}
const accountId = args.accountId ?? state.followAccountId;
const pageScope = accountId ? xPageScope(accountId) : runPageScope(saved?.state as string | undefined) ?? xPageScope(undefined, args.cdpPort ? `cdp:${args.cdpPort}` : undefined);
const username = args.username ?? state.browserUsername;
const telemetry = monitorProcess(accountId, 'scheduler');
telemetry.stage('准备采集调度');
console.log(`队列任务 ID：${runId}`);
const taskLock = accountId && sharedBrowserPort(accountId) ? resolve('.data', `browser-task-${accountId}.lock`) : undefined;
const withPageTask = <T>(action: () => Promise<T>): Promise<T> =>
  taskLock ? withExporterLock(action, { lockPath: taskLock, timeoutMs: Infinity }) : action();
/** 启动单轮子进程；探测模式只允许一次新的关注请求。 */
const execute = ({ resume, probe = false }) => withPageTask(() => new Promise<number>((resolve, reject) => {
  telemetry.stage(probe ? '执行限流恢复探测' : '等待采集步骤完成', 'waiting');
  const childArgs = ['scripts/loop/loop-run.ts', ...(resume ? ['--resume', runId] : ['--run-id', runId]),
    ...(args.accountId ? ['--account-id', args.accountId] : []), ...(args.username ? ['--username', args.username] : []),
    ...(args.blogger ? ['--blogger', args.blogger] : []), ...(args.language ? ['--language', args.language] : []),
    ...(args.followersOnly ? ['--followers-only'] : []), ...(args.evaluate ? ['--evaluate'] : []), ...(args.yes ? ['--yes'] : []), ...(args.postUrl ? ['--post', args.postUrl] : []),
    ...(args.keepBrowser ? ['--keep-browser'] : []), ...(args.noFollowers ? ['--no-followers'] : []), ...(args.ignorePendingFollowers ? ['--ignore-pending-followers'] : []),
    ...(args.cdpPort ? ['--cdp-port', String(args.cdpPort)] : []), ...(probe ? ['--follow-probe'] : [])];
  const child = spawn(process.execPath, childArgs, { stdio: 'inherit' });
  child.once('error', reject);
  child.once('exit', code => resolve(code ?? 1));
}));
/** 对博主帖子读取阶段执行只读探测，并拒绝带限流提示的结果。 */
async function probe(row) {
  telemetry.stage('执行限流恢复探测');
  let browser, context, listener;
  try {
    const blogger = JSON.parse(row.state).blogger;
    if (!blogger) return false;
    browser = await connectTestingBrowser({ timeout: 60000, port: args.cdpPort });
    context = browser.contexts()[0];
    if (!context) return false;
    const page = await getTaskPage(context, 'main');
    let limited = false;
    listener = response => {
      try { if (response.status() === 429 && xTaskResponse(response, page, 'search')) limited = true; } catch {}
    };
    context.on('response', listener);
    await getCollectorPage(context);
    if (username && (await readBrowserAccountPath(page))?.toLowerCase() !== `/${username.toLowerCase()}`) return false;
    const guard = async () => {
      if (limited || await page.getByText(/sorry, you are rate limited|速率受限|请求过于频繁/i).first().isVisible().catch(() => false)) throw new Error('X 限流');
    };
    const posts = await findBloggerPosts(page, blogger, guard);
    await guard();
    return posts.length > 0;
  } catch { return false; }
  finally { if (context && listener) context.off('response', listener); if (browser?.isConnected()) await browser.close(); }
}
/** 检查当前任务是否存在尚未核实的 API 关注结果。 */
async function hasUncertain(row) {
  if (!row?.state) return true;
  let follows;
  try {
    const state = JSON.parse(row.state);
    if (state.follow && !state.followAccountId) return true;
    const ids = new Set(Object.values(state.followTargetIds || {}));
    if (!ids.size) return false;
    follows = new DatabaseSync('.data/following.sqlite', { readOnly: true });
    return follows.prepare("SELECT target_id FROM follows WHERE account_id=? AND status='uncertain'").all(state.followAccountId).some(r => ids.has(r.target_id));
  } catch { return true; }
  finally { follows?.close(); }
}
const loop = createLoopOrchestrator({ db, runId, pageScope, execute, probe: row => withPageTask(() => probe(row)), hasUncertain, resumeCommentExport: Boolean(args.resumeId), onLog: message => {
  telemetry.stage(message, /冷却|分钟后|等待/.test(message) ? 'waiting' : 'running');
  console.log(message);
} });
try { const result = await loop.start(); if (result !== 'completed') { console.error(`任务停止：${result}；任务 ID：${runId}`); process.exitCode = 1; } }
finally { loop.close(); db.close(); }
