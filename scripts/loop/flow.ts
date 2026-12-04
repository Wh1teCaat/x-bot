import '../../src/runtime-config.ts';
import { xApiEnabled } from '../../src/runtime-config.ts';
/** 长时 loop：启动 mirror 子进程监听，执行初始 loop，并持续处理延迟回复任务。 */

import { stopProcessTree } from '../../src/process-stop.ts';
import { monitorProcess } from '../../src/runtime-monitor.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { join, resolve } from 'node:path';
import { cp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { FollowerCheckpoints, FOLLOWER_INTERVAL_MS } from '../browser/follower-batch.ts';
import { EXPORTER24_EXTENSION_ID } from '../browser/exporter24.ts';
import { AccountStore } from '../../src/account-store.ts';
import { MirrorStore } from '../../src/mirror-store.ts';
import { resolveFlowTarget } from './flow-target.ts';
import { discoverFashionTarget, parseFashionQueries } from '../clone_user/fashion-target.ts';
import { planFollowerRecovery, supersedeFollowerAttempts } from './follower-recovery.ts';
import { followerBatchFailure, nextFollowerBrowserRetry, FOLLOWER_BROWSER_MAX_RETRIES } from './follower-schedule-retry.ts';
import { ensureBitBinding } from '../browser/bitbrowser-binding.ts';
import { LocalFollowClient } from '../follow/api-follow.ts';
import { X_API_CREDITS_EXIT } from '../../src/x-api-circuit.ts';
import { withBrowserAccountTask } from '../browser/browser-account-task.ts';
import { readBrowserProfile } from '../browser/browser-profile.ts';
import { discoverBrowserFashionTarget } from '../clone_user/browser-fashion-target.ts';
import { XPageCircuit } from '../browser/x-page-circuit.ts';
import { xPageScope } from '../browser/x-page-scope.ts';

const raw = process.argv.slice(2);
const accountId = raw[0];
if (!/^\d{1,19}$/.test(accountId || '')) {
  console.error('用法：npm run loop -- <账号数字ID> [--target <博主用户名>] [--clone] [--cookie <文件>] [--language ar] [--evaluate] [--post <帖子链接>] [--resume <任务ID>] [--loop-only] [--mirror-once|--no-mirror] [--confirm-follow] [--check-only]');
  process.exit(1);
}
const telemetry = monitorProcess(accountId, 'flow');
telemetry.stage('准备账号运行');
let target: string | undefined;
let cookiePath: string | undefined;
let language: 'ar' | undefined;
let postUrl: string | undefined;
let evaluate = false;
let mirror: 'continuous' | 'once' | 'none' = 'continuous';
let checkOnly = false;
let yes = false;
let confirmFollow = false;
let loopOnly = false;
let copyProfile = false;
let followersOnly = false;
let resumeId: string | undefined;
for (let index = 1; index < raw.length; index++) {
  const key = raw[index];
  if (key === '--evaluate') { evaluate = true; continue; }
  if (key === '--check-only') { checkOnly = true; continue; }
  if (key === '--yes') { yes = true; continue; }
  if (key === '--confirm-follow') { confirmFollow = true; continue; }
  if (key === '--followers-only') { followersOnly = true; continue; }
  if (key === '--clone') { copyProfile = true; continue; }
  if (key === '--loop-only') { loopOnly = true; continue; }
  if (key === '--mirror-once') { mirror = 'once'; continue; }
  if (key === '--no-mirror') { mirror = 'none'; continue; }
  const value = raw[++index];
  if (!value) { console.error(`${key} 缺少值`); process.exit(1); }
  if (key === '--resume') resumeId = value;
  else if (key === '--target') target = value.replace(/^@/, '');
  else if (key === '--cookie') cookiePath = value;
  else if (key === '--post') {
    if (!/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[A-Za-z0-9_]{1,15}\/status\/\d{1,19}/i.test(value)) { console.error('--post 必须是 X 帖子链接'); process.exit(1); }
    postUrl = value;
  } else if (key === '--language') {
    if (value !== 'ar') { console.error('目前仅支持 --language ar'); process.exit(1); }
    language = 'ar';
  } else { console.error(`不支持的参数 ${key}`); process.exit(1); }
}
if (target && !/^[A-Za-z0-9_]{1,15}$/.test(target)) { console.error('目标用户名无效'); process.exit(1); }

const dataDir = resolve('.data');
const readAccount = () => {
  const store = new AccountStore(dataDir);
  try { return store.getByUuid(accountId); }
  finally { store.close(); }
};
let account = readAccount();
if (!account) { console.error(`未找到账号 ${accountId}，请先完成 X 授权`); process.exit(1); }
if (account.invalid) { console.error('X 账号已被封禁，跳过启动。'); telemetry.finish('suspended'); process.exit(1); }
const bitBinding = await ensureBitBinding(accountId, dataDir, cookiePath);
const loginEnv = { ...process.env, ...(cookiePath ? { X_COOKIE_FILE: resolve(cookiePath) } : {}) };
/** 粉丝常驻 loop 用独立资料：首次启动时从主资料复制（必须没有 Chrome 占用）。 */
async function ensureFollowerProfile() {
  if (bitBinding) return;
  const source = join(dataDir, 'browser-profiles', accountId);
  const destination = `${source}-follow`;
  if (existsSync(destination)) return;
  console.log('首次启动：复制账号资料给粉丝常驻 loop（Chrome 必须全部关闭）……');
  await cp(source, destination, { recursive: true, verbatimSymlinks: true });
  for (const name of [
    `chrome-extension_${EXPORTER24_EXTENSION_ID}_0.indexeddb.leveldb`,
    `chrome-extension_${EXPORTER24_EXTENSION_ID}_0.indexeddb.blob`,
  ]) await rm(join(destination, 'Default', 'IndexedDB', name), { recursive: true, force: true });
  console.log(`粉丝资料已生成：${destination}`);
}
let stopping = false;
let mirrorChild: ChildProcess | null = null;
let outboxChild: ChildProcess | null = null;
let activityChild: ChildProcess | null = null;
let activityRestartTimer: ReturnType<typeof setTimeout> | null = null;
let restartTimer: ReturnType<typeof setTimeout> | null = null;
let replyChild: ChildProcess | null = null;
let replyTimer: ReturnType<typeof setInterval> | null = null;
let mirrorStore: MirrorStore | null = null;
let resolveStop: (() => void) | null = null;
const stopPromise = new Promise<void>((resolveSignal) => { resolveStop = resolveSignal; });
let stopTask: Promise<void> | null = null;
const stop = (status = 'stopped') => {
  if (stopTask) return stopTask;
  stopping = true;
  telemetry.finish(status);
  if (restartTimer) clearTimeout(restartTimer);
  if (activityRestartTimer) clearTimeout(activityRestartTimer);
  if (replyTimer) clearInterval(replyTimer);
  stopTask = stopProcessTree(process.pid, false).finally(() => resolveStop?.());
  return stopTask;
};
const stopOnSignal = () => { void stop().then(() => process.exit(0), error => { console.error(error); process.exit(1); }); };
process.once('SIGINT', stopOnSignal);
process.once('SIGTERM', stopOnSignal);

if (checkOnly) {
  console.log(`clone 状态：${account.cloned ? `已完成，目标 @${account.copiedFromUsername}` : '未 clone'}`);
  const code = await run(['scripts/loop/login-and-run.ts', accountId, '--check-only'], loginEnv);
  process.exitCode = code;
  process.exit();
}

if (bitBinding.needsAuthorization) {
  console.log('首次使用该比特窗口，先检查 X 登录和插件授权。');
  const code = await run(['scripts/loop/login-and-run.ts', accountId, '--check-only'], loginEnv);
  if (code !== 0) { console.error('比特窗口授权检查失败，账号任务未启动。'); await stop('failed'); process.exit(code); }
}

telemetry.stage('选择目标博主');
let chosenTarget = target;
try {
  if (!account.cloned && !(loopOnly && target)) chosenTarget = await chooseTarget(account.id);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
let resolvedTarget = resolveFlowTarget(account, chosenTarget);
let resumeFollower = false;
if (resumeId && existsSync(resolve(dataDir, 'loop.sqlite'))) {
  const db = new DatabaseSync(resolve(dataDir, 'loop.sqlite'), { readOnly: true });
  try {
    const row = db.prepare('SELECT stage,state FROM runs WHERE id=?').get(resumeId);
    if (row) resumeFollower = row.stage === 'followers-export' || JSON.parse(String(row.state)).phase === 'followers';
  } finally { db.close(); }
}
if (followersOnly || resumeFollower) await ensureFollowerProfile();
if (loopOnly) {
  console.log(`--loop-only：跳过 clone 和 mirror，目标 @${resolvedTarget}`);
  const code = await run(loopArgs(resolvedTarget), loginEnv);
  process.exit(code);
}
if (account.cloned) {
  console.log(`已 clone 过，跳过 clone；持久化目标 @${resolvedTarget}`);
} else if (!copyProfile) {
  console.log(`本次未启用资料复制，跳过 clone，使用已选目标 @${resolvedTarget} 继续运行。`);
} else {
  const profileName = resolvedTarget.toLowerCase();
  const cloneArgs = ['scripts/clone_user/clone_user.ts', resolvedTarget, profileName, ...(cookiePath ? ['--cookie', cookiePath] : [])];
  const code = await run(cloneArgs, loginEnv);
  if (code !== 0) { console.error('clone 失败，停止流程'); process.exit(code); }
  account = readAccount();
  if (!account?.cloned) { console.error('clone 结束但账号未标记为已 clone，停止流程'); process.exit(1); }
  resolvedTarget = account.copiedFromUsername || resolvedTarget;
  console.log(`clone 完成并持久化：目标 @${resolvedTarget}`);
}


outboxChild = spawn(process.execPath, ['scripts/follow/outbox-worker.ts', accountId, ...(confirmFollow ? ['--confirm-follow'] : [])], { cwd: process.cwd(), stdio: 'inherit', env: loginEnv });
outboxChild.once('error', error => console.error(`关注 Outbox 子进程启动失败：${error.message}`));
outboxChild.once('exit', (code, signal) => { outboxChild = null; if (!stopping) console.error(`关注 Outbox 已停止（code=${code}, signal=${signal}），队列保留。`); });

const startActivity = () => {
  if (stopping || readAccount()?.invalid !== false) return;
  activityChild = spawn(process.execPath, ['scripts/follow/follow-reply.ts', accountId, '--no-outbox'], { cwd: process.cwd(), stdio: 'inherit', env: loginEnv });
  activityChild.once('error', error => console.error(`事件监听启动失败：${error.message}`));
  activityChild.once('close', (code, signal) => {
    activityChild = null;
    if (stopping) return;
    console.error(`事件监听已停止（code=${code}, signal=${signal}），30 秒后重试。`);
    activityRestartTimer = setTimeout(() => { activityRestartTimer = null; startActivity(); }, 30_000);
  });
  console.log(`${xApiEnabled() ? 'X API' : '网页回关与 WebSocket 私信'}监听子进程已启动。`);
};
startActivity();

const mirrorArgs = ['scripts/mirror/mirror-loop.ts', resolvedTarget, accountId, '--no-reply-scheduler',
  ...(mirror === 'once' ? ['--backfill-only'] : [])];
const startMirror = () => {
  if (stopping || mirror === 'none') return;
  if (readAccount()?.invalid !== false) { void stop('suspended'); return; }
  mirrorChild = spawn(process.execPath, mirrorArgs, { cwd: process.cwd(), stdio: 'inherit' });
  mirrorChild.once('error', (error) => console.error(`mirror 子进程启动失败：${error.message}`));
  mirrorChild.once('exit', (code, signal) => {
    mirrorChild = null;
    if (stopping || mirror !== 'continuous') return;
    if (code === X_API_CREDITS_EXIT) {
      console.error('镜像已暂停，等待 X API 额度恢复。');
      return;
    }
    console.error(`mirror 子进程退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}），5 秒后重启。`);
    restartTimer = setTimeout(() => { restartTimer = null; startMirror(); }, 5000);
  });
  console.log('mirror 子进程已启动，实时监听目标新帖。');
};
if (mirror !== 'none') startMirror();

const loopCode = await run(loopArgs(resolvedTarget), loginEnv);
resumeId = undefined;
if (stopping) { await stop(); process.exit(0); }
if (loopCode !== 0) {
  console.error('初始 loop 失败，停止该账号全部任务；队列和断点保留。');
  await stop('failed');
  process.exit(loopCode);
}
// --no-mirror 仍保留粉丝定时调度和关注 Outbox。
if (mirror === 'once') {
  if (mirrorChild) await new Promise<void>((resolveExit) => mirrorChild!.once('exit', () => resolveExit()));
  await stop(loopCode ? 'failed' : 'completed');
  process.exit(loopCode);
}

mirrorStore = new MirrorStore(resolve(dataDir, 'mirror.sqlite'));
mirrorStore.recoverStaleReplyJobs(new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString());
const schedulerMs = Math.max(1000, Number(process.env.MIRROR_REPLY_SCHEDULER_MS) || 60_000);
const retryMs = Math.max(1000, Number(process.env.MIRROR_REPLY_RETRY_MS) || 10 * 60 * 1000);
const autoYes = /^(1|true|yes)$/i.test(process.env.MIRROR_REPLY_AUTO_YES || '');
telemetry.stage('等待定时任务', 'waiting');
console.log(`loop 进入长时运行；每 ${Math.round(schedulerMs / 1000)} 秒检查延迟回复任务。`);

/** 处理到期的单帖回复任务；串行，避免与当前 loop 争用账号。 */
let followerScheduleBlocked = loopCode !== 0;
let followerRetryAt = 0;
let followerBrowserFailures = 0;
const processDueFollowerBatch = async (): Promise<boolean> => {
  if (followerScheduleBlocked || postUrl) return false;
  if (Date.now() < followerRetryAt) return false;
  const db = new DatabaseSync(resolve(dataDir, 'loop.sqlite'));
  db.exec('PRAGMA busy_timeout=10000');
  let checkpoint, recovery;
  try {
    checkpoint = new FollowerCheckpoints(db).get(accountId, resolvedTarget);
    recovery = planFollowerRecovery(db, accountId, resolvedTarget);
    if (recovery.kind === 'blocked') { followerScheduleBlocked = true; console.error(`存在需要人工检查的粉丝任务 ${recovery.id}；定时抓取暂停。`); return false; }
  } finally { db.close(); }
  if (checkpoint.done || checkpoint.due > Date.now()) return false;
  await ensureFollowerProfile();
  telemetry.stage('执行粉丝定时续抓');
  console.log(recovery.kind === 'resume' ? `恢复未完成粉丝任务 ${recovery.id}，继续已保存断点。` : `开始粉丝定时续抓（每 ${Math.round(FOLLOWER_INTERVAL_MS / 60_000)} 分钟一批）：本批最多 200 人。`);
  const batchArgs = [...loopArgs(resolvedTarget).filter(arg => arg !== '--followers-only' && arg !== '--no-followers' && arg !== '--follower-profile'), '--followers-only', '--follower-profile', ...(recovery.kind === 'resume' ? ['--resume', recovery.id] : [])];
  replyChild = spawn(process.execPath, batchArgs, { cwd: process.cwd(), stdio: 'inherit', env: loginEnv });
  const code = await new Promise<number>(resolveCode => {
    replyChild!.once('error', () => resolveCode(1));
    replyChild!.once('exit', code => resolveCode(code ?? 1));
  });
  replyChild = null;
  const failure = followerBatchFailure(code);
  if (failure === 'retry-browser') {
    const retry = nextFollowerBrowserRetry(followerBrowserFailures, Date.now());
    followerBrowserFailures = retry.failures;
    if (retry.blocked) {
      followerScheduleBlocked = true;
      console.error(`比特浏览器连续 ${followerBrowserFailures} 次无法启动，尚未开始采集；断点保留，请检查比特客户端和网络后重新启动定时任务。`);
    } else {
      followerRetryAt = retry.retryAt;
      console.error(`比特浏览器未能启动，尚未开始采集；断点保留，5 分钟后自动重试（${followerBrowserFailures}/${FOLLOWER_BROWSER_MAX_RETRIES}）。`);
    }
  } else if (failure === 'blocked') { followerScheduleBlocked = true; console.error('粉丝续抓失败，断点保留；请检查并恢复后重启定时调度。'); }
  else { followerRetryAt = 0; followerBrowserFailures = 0; }
  if (code === 0 && recovery.kind === 'resume' && recovery.supersede.length) {
    const recoveryDb = new DatabaseSync(resolve(dataDir, 'loop.sqlite'));
    try { recoveryDb.exec('PRAGMA busy_timeout=10000'); supersedeFollowerAttempts(recoveryDb, recovery.supersede, recovery.id); } finally { recoveryDb.close(); }
  }
  telemetry.stage('等待定时任务', 'waiting');
  return true;
};
let scheduling = false;
const processDueReplyJob = async () => {
  if (stopping) return;
  if (readAccount()?.invalid !== false) { await stop('suspended'); return; }
  if (replyChild || !mirrorStore || scheduling) return;
  scheduling = true;
  try {
  if (await processDueFollowerBatch()) return;
  if (stopping) return;
  const [job] = mirrorStore.dueReplyJobs(Date.now(), 1);
  if (!job || !mirrorStore.claimReplyJob(job)) return;
  telemetry.stage('执行延迟回复任务');
  console.log(`开始延迟回复爬取：${job.postUrl}（第 ${job.attempts + 1}/3 次）`);
  const args = ['scripts/loop/flow.ts', job.posterId, '--loop-only', '--post', job.postUrl, '--target', job.targetUsername,
    ...(yes || autoYes ? ['--yes'] : []), ...(cookiePath ? ['--cookie', cookiePath] : [])];
  replyChild = spawn(process.execPath, args, { cwd: process.cwd(), stdio: 'inherit' });
  const code = await new Promise<number>((resolveCode) => {
    replyChild!.once('error', () => resolveCode(1));
    replyChild!.once('exit', (exitCode) => resolveCode(exitCode ?? 1));
  });
  replyChild = null;
  telemetry.stage('等待定时任务', 'waiting');
  try {
    if (code === 0) {
      mirrorStore.finishReplyJob(job, 'done', null);
      console.log(`延迟回复爬取完成：${job.tweetId}`);
    } else {
      mirrorStore.finishReplyJob(job, 'failed', `exit ${code}`, Date.now() + retryMs);
      console.log(`延迟回复爬取失败：${job.tweetId}，${Math.round(retryMs / 60_000)} 分钟后重试。`);
    }
  } catch (error) {
    if (!stopping) console.error(`记录回复任务结果失败：${error instanceof Error ? error.message : String(error)}`);
  }
  } finally { scheduling = false; }
};
replyTimer = setInterval(() => {
  void processDueReplyJob().catch((error) => console.error(`延迟回复任务调度失败：${error instanceof Error ? error.message : String(error)}`));
}, schedulerMs);

await stopPromise;
await stop();
if (replyChild) replyChild.kill('SIGINT');
if (mirrorStore) mirrorStore.close();
console.log('loop 已停止。');
process.exit(0);

function loopArgs(blogger: string): string[] {
  return ['scripts/loop/login-and-run.ts', accountId, '--blogger', blogger,
    ...(followersOnly || resumeFollower ? ['--follower-profile'] : []),
    ...(followersOnly ? ['--followers-only'] : []), ...(!followersOnly ? ['--no-followers'] : []), ...(language ? ['--language', language] : []), ...(evaluate ? ['--evaluate'] : []),
    ...(yes ? ['--yes'] : []), ...(postUrl ? ['--post', postUrl] : []), ...(resumeId ? ['--resume', resumeId] : [])];
}

async function chooseTarget(childId: number): Promise<string> {
  const store = new AccountStore(dataDir);
  try {
    const client = new LocalFollowClient();
    const reserved = loopOnly ? undefined : store.getCloneTarget(childId);
    if (reserved && target && reserved.username.toLowerCase() !== target.toLowerCase())
      throw new Error(`该账号已分配目标 @${reserved.username}，请继续使用已分配的目标。`);
    const requested = reserved?.username ?? target;
    if (requested) {
      const id = xApiEnabled()
        ? (await client.lookup(accountId, [{ username: requested }]))[requested.toLowerCase()]
        : await withBrowserAccountTask(accountId, async (page, owner) => (await readBrowserProfile(page, owner, requested)).id);
      if (!id || (reserved?.id && reserved.id !== id)) throw new Error(`无法核对博主 @${requested} 的数字 ID`);
      if (id === accountId) throw new Error('目标博主与当前子账号相同');
      if (store.reserveCloneTarget(childId, { id, username: requested })) return requested;
      if (reserved) throw new Error(`无法继续使用已分配的目标 @${requested}`);
      console.log(`指定目标 @${requested} 已有子账号，继续自动查找。`);
    }
    const positiveInt = (name: string, fallback: number) => {
      const value = Number(process.env[name]);
      return Number.isInteger(value) && value > 0 ? value : fallback;
    };
    console.log(`使用${xApiEnabled() ? ' X API ' : '浏览器'}搜索时尚相关博主。`);
    const searchOptions = {
      accountId,
      origin: client.origin,
      queries: parseFashionQueries(process.env.FASHION_SEARCH_QUERIES),
      minReplies: positiveInt('CLONE_TARGET_MIN_REPLIES', 50),
      minFollowers: positiveInt('CLONE_TARGET_MIN_FOLLOWERS', 1000),
      requiredPosts: Math.min(3, positiveInt('CLONE_TARGET_REQUIRED_POSTS', 1)),
      maxCandidates: positiveInt('CLONE_TARGET_MAX_CANDIDATES', 0),
      isAvailable: (candidate: { id: string; username: string }) => loopOnly || !store.cloneTargetTaken(childId, candidate),
      reserve: (candidate: { id: string; username: string }) => loopOnly || store.reserveCloneTarget(childId, candidate),
    };
    if (xApiEnabled()) return await discoverFashionTarget(searchOptions);
    const circuit = new XPageCircuit(xPageScope(accountId));
    try {
      circuit.guard();
      return await withBrowserAccountTask(accountId, (page, owner) => {
        circuit.attach(page, 'discovery');
        return discoverBrowserFashionTarget(page, owner, { ...searchOptions, guard: () => circuit.guard() });
      });
    } finally { circuit.close(); }
  } finally { store.close(); }
}

async function run(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  telemetry.stage(args[0].includes('authorize-slots') ? '初始化浏览器授权' : args[0].includes('clone_user') ? '复制目标账号资料' : '登录并执行采集流程');
  const code = await new Promise<number>((resolveCode) => {
    const child = spawn(process.execPath, args, { stdio: 'inherit', cwd: process.cwd(), env: { ...env, X_RUNTIME_ACCOUNT_ID: accountId } });
    child.once('error', error => { console.error(`子进程启动失败：${error.message}`); resolveCode(1); });
    child.once('exit', (code) => resolveCode(code ?? 1));
  });
  if (stopping) { await stop(); process.exit(0); }
  return code;
}
