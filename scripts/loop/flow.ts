import '../../src/runtime-config.ts';
import { xAccountApiEnabled } from '../../src/runtime-config.ts';
/** 长时 loop：启动关注和消息监听，执行初始采集并调度粉丝续抓和延迟回复采集。 */

import { stopProcessTree } from '../../src/process-stop.ts';
import { monitorProcess } from '../../src/runtime-monitor.ts';
import { resumableExporterLookup } from '../browser/exporter-retry.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { FollowerCheckpoints, FOLLOWER_INTERVAL_MS } from '../browser/follower-batch.ts';
import { AccountStore } from '../../src/account-store.ts';
import { MirrorStore } from '../../src/mirror-store.ts';
import { resolveFlowTarget, verifyRequestedTargetId } from './flow-target.ts';
import { shouldSetupBlankProfile } from './flow-profile-setup.ts';
import { discoverFashionTarget, parseFashionQueries } from '../clone_user/fashion-target.ts';
import { generatePostSearchKeywords, resolveTargetSearchKeywords } from '../clone_user/llm-search-keywords.ts';
import { startLlmTargetSearch, supportsLlmTargetSearch } from '../clone_user/llm-target-search.ts';
import { ProfilePersonaStore } from '../clone_user/profile-persona.ts';
import { planFollowerRecovery, supersedeFollowerAttempts } from './follower-recovery.ts';
import { followerBatchFailure, nextFollowerBrowserRetry, FOLLOWER_BROWSER_MAX_RETRIES } from './follower-schedule-retry.ts';
import { LocalFollowClient } from '../follow/api-follow.ts';
import { withBrowserAccountTask } from '../browser/browser-account-task.ts';
import { readBrowserProfile } from '../browser/browser-profile.ts';
import { discoverBrowserFashionTarget } from '../clone_user/browser-fashion-target.ts';
import { XPageCircuit } from '../browser/x-page-circuit.ts';
import { xPageScope } from '../browser/x-page-scope.ts';
import { XPageLogoTimeout } from '../browser/x-page-logo.ts';
import { sharedBrowserPort, startSharedBrowser } from '../browser/shared-browser.ts';

const raw = process.argv.slice(2);
const accountId = raw[0];
if (!/^\d{1,19}$/.test(accountId || '')) {
  console.error('用法：npm run loop -- <账号数字ID> [--target <博主用户名>] [--clone] [--setup-profile | --no-setup-profile] [--cookie <文件>] [--language ar] [--evaluate] [--post <帖子链接>] [--resume <任务ID>] [--loop-only] [--confirm-follow] [--check-only]');
  process.exit(1);
}
const telemetry = monitorProcess(accountId, 'flow');
telemetry.stage('准备账号运行');
let target: string | undefined;
let cookiePath: string | undefined;
let language: 'ar' | undefined;
let postUrl: string | undefined;
let evaluate = false;
let checkOnly = false;
let yes = false;
let confirmFollow = false;
let loopOnly = false;
let copyProfile = false;
let setupProfile: boolean | undefined;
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
  if (key === '--setup-profile' || key === '--no-setup-profile') { setupProfile = key === '--setup-profile'; continue; }
  if (key === '--no-mirror') continue; // 兼容旧命令；镜像发帖由独立命令启动。
  if (key === '--mirror-once') {
    console.error('单次镜像回填请运行 npm run mirror -- <目标用户名> <发帖账号数字ID> --backfill-only');
    process.exit(1);
  }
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
const account = readAccount();
if (!account) { console.error(`未找到账号 ${accountId}，请先导入 Cookie`); process.exit(1); }
if (account.invalid) { console.error('X 账号已被封禁，跳过启动。'); telemetry.finish('suspended'); process.exit(1); }
const useApi = xAccountApiEnabled(account);
const loginEnv = { ...process.env, ...(cookiePath ? { X_COOKIE_FILE: resolve(cookiePath) } : {}) };
let stopping = false;
let browserHost: ReturnType<typeof startSharedBrowser> | undefined;
let activityRestartTimer: ReturnType<typeof setTimeout> | null = null;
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
  if (activityRestartTimer) clearTimeout(activityRestartTimer);
  if (replyTimer) clearInterval(replyTimer);
  stopTask = stopProcessTree(process.pid, false, { exclude: browserHost?.pid })
    .finally(() => browserHost?.close()).finally(() => resolveStop?.());
  return stopTask;
};
const stopOnSignal = () => { void stop().then(() => process.exit(0), error => { console.error(error); process.exit(1); }); };
process.once('SIGINT', stopOnSignal);
process.once('SIGTERM', stopOnSignal);

if (checkOnly) {
  console.log(`clone 状态：${account.cloned ? `已完成，目标 @${account.copiedFromUsername}` : '未 clone'}`);
  const code = await run(['scripts/loop/bitbrowser-login-and-run.ts', accountId, '--check-only'], loginEnv);
  process.exitCode = code;
  process.exit();
}

if (!sharedBrowserPort(accountId)) {
  telemetry.stage('准备账号共享浏览器', 'waiting');
  browserHost = startSharedBrowser(accountId, loginEnv);
  try {
    const browserEnv = await browserHost.ready;
    Object.assign(process.env, browserEnv);
    Object.assign(loginEnv, browserEnv);
  } catch (error) {
    if (stopping) { await stop(); process.exit(0); }
    console.error(error instanceof Error ? error.message : String(error));
    await stop(readAccount()?.invalid ? 'suspended' : 'failed');
    process.exit(1);
  }
  void browserHost.closed.then(async () => {
    if (stopping) return;
    console.error('账号共享浏览器已退出，本次任务停止，断点和队列保留。');
    await stop('failed');
    process.exit(1);
  }).catch(error => { console.error(error.message); });
}

await setupBlankProfile();

telemetry.stage('选择目标博主');
let resolvedTarget: string;
try {
  let chosenTarget = target;
  if (!account.cloned && !(loopOnly && target)) chosenTarget = await chooseTarget(account.id);
  resolvedTarget = resolveFlowTarget(account, chosenTarget);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  await stop('failed');
  process.exit(1);
}
if (!resumeId && !loopOnly && !followersOnly && !postUrl && existsSync(resolve(dataDir, 'loop.sqlite'))) {
  const db = new DatabaseSync(resolve(dataDir, 'loop.sqlite'), { readOnly: true });
  try {
    resumeId = resumableExporterLookup(db, accountId, resolvedTarget, language, evaluate);
    if (resumeId) console.log(`恢复上次中断的候选补查，复用已保存的帖子和计数：${resumeId}`);
  } finally { db.close(); }
}
let resumeFollower = false;
if (resumeId && existsSync(resolve(dataDir, 'loop.sqlite'))) {
  const db = new DatabaseSync(resolve(dataDir, 'loop.sqlite'), { readOnly: true });
  try {
    const row = db.prepare('SELECT stage,state FROM runs WHERE id=?').get(resumeId);
    if (row) resumeFollower = row.stage === 'followers-export' || JSON.parse(String(row.state)).phase === 'followers';
  } finally { db.close(); }
}
if (loopOnly) {
  console.log(`--loop-only：执行单轮采集，目标 @${resolvedTarget}`);
  const code = await run(loopArgs(resolvedTarget), loginEnv);
  await stop(code ? 'failed' : 'completed');
  process.exit(code);
}
if (copyProfile && !account.cloned) {
  const owner = readAccount();
  if (!owner?.username) {
    console.error('缺少已核对的登录账号用户名，无法复制资料。');
    await stop('failed');
    process.exit(1);
  }
  const code = await run(['scripts/clone_user/clone_user.ts', resolvedTarget, owner.username], loginEnv, '复制头像和显示名称');
  const cloned = readAccount();
  if (code !== 0 || !cloned?.cloned || cloned.copiedFromUsername?.toLowerCase() !== resolvedTarget.toLowerCase()) {
    console.error('未能确认头像和显示名称的复制结果，账号流程已停止。');
    await stop('failed');
    process.exit(code || 1);
  }
  resolvedTarget = cloned.copiedFromUsername;
}
console.log(`使用目标博主 @${resolvedTarget} 继续运行。`);

const startActivity = () => {
  if (stopping || readAccount()?.invalid !== false) return;
  const activityChild = spawn(process.execPath, ['scripts/follow/follow-reply.ts', accountId, '--no-outbox'], { cwd: process.cwd(), stdio: 'inherit', env: loginEnv });
  activityChild.once('error', error => console.error(`事件监听启动失败：${error.message}`));
  activityChild.once('close', (code, signal) => {
    if (stopping) return;
    console.error(`事件监听已停止（code=${code}, signal=${signal}），30 秒后重试。`);
    activityRestartTimer = setTimeout(() => { activityRestartTimer = null; startActivity(); }, 30_000);
  });
  console.log(`${useApi ? 'X API' : '网页回关与 WebSocket 私信'}监听子进程已启动。`);
};
startActivity();

// 已有 Outbox 任务可以在首轮采集期间派发。
const outboxChild = spawn(process.execPath, ['scripts/follow/outbox-worker.ts', accountId, ...(confirmFollow ? ['--confirm-follow'] : [])], { cwd: process.cwd(), stdio: 'inherit', env: loginEnv });
outboxChild.once('error', error => console.error(`关注 Outbox 子进程启动失败：${error.message}`));
outboxChild.once('exit', (code, signal) => { if (!stopping) console.error(`关注 Outbox 已停止（code=${code}, signal=${signal}），队列保留。`); });

const loopCode = await run(loopArgs(resolvedTarget), loginEnv);
resumeId = undefined;
if (stopping) { await stop(); process.exit(0); }
if (loopCode !== 0) {
  console.error('初始 loop 失败，停止该账号全部任务；队列和断点保留。');
  await stop('failed');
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
      console.error(`浏览器连续 ${followerBrowserFailures} 次无法启动，尚未开始采集；断点保留，请检查浏览器和网络后重新启动定时任务。`);
    } else {
      followerRetryAt = retry.retryAt;
      console.error(`浏览器未能启动，尚未开始采集；断点保留，5 分钟后自动重试（${followerBrowserFailures}/${FOLLOWER_BROWSER_MAX_RETRIES}）。`);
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
  replyChild = spawn(process.execPath, args, { cwd: process.cwd(), stdio: 'inherit', env: loginEnv });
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

async function setupBlankProfile(): Promise<void> {
  let failure: string | undefined;
  let exitCode = 1;
  try {
    if (!shouldSetupBlankProfile({ setupProfile, checkOnly, loopOnly, copyProfile }, loginEnv, () => {
      const store = new ProfilePersonaStore();
      try { return store.hasPersona(accountId); }
      finally { store.close(); }
    })) return;

    const missing = ['UNSPLASH_ACCESS_KEY', 'LLM_API_KEY', 'LLM_MODEL', 'LLM_BASE_URL']
      .filter(name => !loginEnv[name]?.trim());
    if (missing.length) {
      failure = `缺少环境变量 ${missing.join('、')}`;
    } else {
      exitCode = await run(['scripts/clone_user/setup-profile.ts', accountId], loginEnv, '初始化空白账号头像与英文简介');
      if (exitCode !== 0) failure = `子进程退出码 ${exitCode}`;
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }

  if (stopping) { await stop(); process.exit(0); }
  if (readAccount()?.invalid) {
    console.error('X 账号已被封禁，停止启动。');
    await stop('suspended');
    process.exit(1);
  }
  if (failure === undefined) return;
  if (setupProfile) {
    console.error(`空白账号资料初始化失败：${failure}`);
    await stop('failed');
    process.exit(exitCode || 1);
  }
  console.warn(`跳过空白账号资料初始化：${failure}，继续主流程。`);
}

async function chooseTarget(childId: number): Promise<string> {
  const store = new AccountStore(dataDir);
  try {
    const reserved = loopOnly ? undefined : store.getCloneTarget(childId);
    if (reserved && target && reserved.username.toLowerCase() !== target.toLowerCase())
      throw new Error(`该账号已分配目标 @${reserved.username}，请继续使用已分配的目标。`);
    if (reserved?.id && /^\d{1,19}$/.test(reserved.id)) {
      if (reserved.id === accountId) throw new Error('目标博主与当前子账号相同');
      if (store.cloneTargetTaken(childId, reserved)) throw new Error(`无法继续使用已分配的目标 @${reserved.username}`);
      console.log(`使用本地已分配的目标博主 @${reserved.username}（${reserved.id}）。`);
      return reserved.username;
    }
    const client = new LocalFollowClient();
    const requested = reserved?.username ?? target;
    if (requested) {
      const id = await verifyRequestedTargetId({
        apiLookup: useApi
          ? async () => (await client.lookup(accountId, [{ username: requested }]))[requested.toLowerCase()]
          : undefined,
        browserLookup: async () => {
          const circuit = new XPageCircuit(xPageScope(accountId));
          try {
            circuit.guard();
            return await withBrowserAccountTask(accountId, async (page, owner) => {
              circuit.attach(page, 'discovery');
              const profile = await readBrowserProfile(page, owner, requested);
              circuit.guard();
              return profile.id;
            });
          } catch (error) {
            if (error instanceof XPageLogoTimeout) circuit.recordPageLimit(error.message);
            throw error;
          } finally { circuit.close(); }
        },
        onFallback: reason => console.warn(`${reason}，使用 Playwright 核对目标 @${requested}。`),
      });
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
    const llmKeywordsEnabled = !/^(false|0)$/i.test(process.env.LLM_TARGET_KEYWORDS_ENABLED ?? 'true');
    const seedQueries = parseFashionQueries(process.env.FASHION_SEARCH_QUERIES);
    const criteria = {
      minReplies: positiveInt('CLONE_TARGET_MIN_REPLIES', 50),
      minFollowers: positiveInt('CLONE_TARGET_MIN_FOLLOWERS', 1000),
      activeDays: positiveInt('CLONE_TARGET_ACTIVE_DAYS', 14),
      minRecentPosts: positiveInt('CLONE_TARGET_MIN_RECENT_POSTS', 2),
    };
    const llmSearchEnabled = /^(true|1)$/i.test(process.env.LLM_TARGET_SEARCH_ENABLED ?? 'true');
    const llmSearch = llmSearchEnabled && supportsLlmTargetSearch()
      ? startLlmTargetSearch({ ...criteria, topics: seedQueries })
      : undefined;

    try {
      console.log(`使用${useApi ? ' X API ' : '浏览器'}搜索相关帖子并筛选近期活跃目标博主。`);
      const searchOptions = {
        ...criteria,
        accountId,
        origin: client.origin,
        requiredPosts: Math.min(3, positiveInt('CLONE_TARGET_REQUIRED_POSTS', 1)),
        maxCandidates: positiveInt('CLONE_TARGET_MAX_CANDIDATES', 0),
        isAvailable: (candidate: { id: string; username: string }) => loopOnly || !store.cloneTargetTaken(childId, candidate),
        reserve: (candidate: { id: string; username: string }) => loopOnly || store.reserveCloneTarget(childId, candidate),
      };
      if (useApi) {
        const queries = await resolveTargetSearchKeywords({ seedQueries, enabled: llmKeywordsEnabled });
        return await discoverFashionTarget({
          ...searchOptions,
          queries,
          llmCandidates: llmSearch && {
            take: llmSearch.take,
            lookup: async usernames => (await client.lookupBatch(accountId, usernames, true))
              .map(user => ({ id: user.id, username: user.username, followers: Number(user.public_metrics?.followers_count ?? 0) })),
          },
        });
      }

      const circuit = new XPageCircuit(xPageScope(accountId));
      const keywordsPerRound = 4;
      try {
        circuit.guard();
        return await withBrowserAccountTask(accountId, (page, owner) => {
          circuit.attach(page, 'discovery');
          return discoverBrowserFashionTarget(page, owner, {
            ...searchOptions,
            queries: llmKeywordsEnabled ? seedQueries.slice(0, keywordsPerRound) : seedQueries,
            takeLlmCandidates: llmSearch?.take,
            maxKeywordRounds: llmKeywordsEnabled ? 3 : 1,
            regenerateKeywords: llmKeywordsEnabled
              ? async (triedQueries) => {
                  const tried = new Set(triedQueries.map(query => query.toLowerCase()));
                  const remaining = seedQueries.filter(query => !tried.has(query.toLowerCase()));
                  try {
                    const next = await generatePostSearchKeywords({ seedQueries, excludeQueries: triedQueries });
                    console.log(`LLM 重新生成帖子搜索关键词：${next.map(q => `「${q}」`).join('、')}`);
                    const added = new Set(next.map(query => query.toLowerCase()));
                    const unused = remaining.filter(query => !added.has(query.toLowerCase()));
                    return [...unused.slice(0, 1), ...next, ...unused.slice(1)].slice(0, keywordsPerRound);
                  } catch (err) {
                    console.warn(`LLM 重新生成关键词失败，尝试剩余配置词：${err instanceof Error ? err.message : String(err)}`);
                    return remaining.slice(0, keywordsPerRound);
                  }
                }
              : undefined,
            guard: () => circuit.guard(),
          });
        });
      } catch (error) {
        if (error instanceof XPageLogoTimeout) circuit.recordPageLimit(error.message);
        throw error;
      } finally { circuit.close(); }
    } finally { llmSearch?.cancel(); }
  } finally { store.close(); }
}

async function run(args: string[], env: NodeJS.ProcessEnv = process.env, stage = '登录并执行采集流程'): Promise<number> {
  telemetry.stage(stage);
  const code = await new Promise<number>((resolveCode) => {
    const child = spawn(process.execPath, args, { stdio: 'inherit', cwd: process.cwd(), env: { ...env, X_RUNTIME_ACCOUNT_ID: accountId } });
    child.once('error', error => { console.error(`子进程启动失败：${error.message}`); resolveCode(1); });
    child.once('exit', (code) => resolveCode(code ?? 1));
  });
  if (stopping) { await stop(); process.exit(0); }
  return code;
}
