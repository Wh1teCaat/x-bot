import { checkXVerification } from '../browser/x-verification.ts';
import { getTaskPage } from '../browser/task-pages.ts';
import '../../src/runtime-config.ts';
import type { Browser, BrowserContext, Page } from 'playwright';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { monitorProcess } from '../../src/runtime-monitor.ts';
import { AccountStore } from '../../src/account-store.ts';
import { BitBrowserClient, bitBrowserHeadless } from '../browser/bitbrowser-client.ts';
import { ensureBitBinding, markBitAuthorized, setBitPreferredWindow, type BitBinding } from '../browser/bitbrowser-binding.ts';
import { acquireBrowserSlot, type BrowserSlotRelease } from '../browser/browser-slots.ts';
import { accountIdFromCookie } from '../browser/cookie-import.ts';
import { findCookieFile, loadCookieJar } from '../browser/cookies.ts';
import { downloadExtension } from '../browser/download-extension.ts';
import { COMMENTCRATE_EXTENSION_ID, XPORTER_EXTENSION_ID } from '../browser/extension-packages.ts';
import { EXPORTER24_EXTENSION_ID, openExporter24, readExporter24Counts } from '../browser/exporter24.ts';
import { openXPorter, readXPorterFollowerBatch } from '../browser/xporter.ts';
import { CommentCratePermissionRequired, ensureCommentCratePermission } from '../browser/commentcrate-permission.ts';
import { FollowerCheckpoints } from '../browser/follower-batch.ts';
import { XPageCircuit } from '../browser/x-page-circuit.ts';
import { gotoXPage, isXLogoOnly, XPageLogoTimeout } from '../browser/x-page-logo.ts';
import { xPageScope } from '../browser/x-page-scope.ts';
import { acquireExporterLock } from '../browser/exporter-lock.ts';
import { connectBitBrowserCDP, connectTestingBrowser } from '../browser/browser-connection.ts';
import { closeBitBrowserWindow } from '../browser/bitbrowser-pool-state.ts';
import { findBloggerPosts, getCollectorPage, scanAndExport } from '../replies/reply-export.ts';
import { readExporterHistory } from '../browser/bitbrowser-history-transfer.ts';
import { acquireBitWindow } from '../browser/bitbrowser-window-lease.ts';
import { prepareBitWindowAccount, saveBitWindowAccount } from '../browser/bitbrowser-window-state.ts';
import { sortPostsNewestFirst } from '../replies/post-order.ts';
import { qualifyByFollowerBalance } from '../replies/follower-filter.ts';
import { browserFailureExitCode } from './follower-schedule-retry.ts';
import { BrowserAccountSuspendedError, checkBrowserAccount, checkBrowserAccountSuspension, requireActiveAccount } from '../account/account-status.ts';
import { runGuardedBrowserFollowBatch } from '../follow/browser-follow.ts';
import { FollowOutbox, FOLLOW_BATCH_SIZE } from '../../src/follow-outbox.ts';
import { actionDelay, pageAction } from '../browser/action-delay.ts';
import { readBrowserAccountPath } from '../account/account-readiness.ts';
import { sharedBitBrowserPort, type SharedBrowserReady } from '../browser/shared-bitbrowser.ts';

const args = process.argv.slice(2), accountId = args[0];
if (!/^\d{1,19}$/.test(accountId || '')) throw new Error('账号 ID 无效');
const serve = args[1] === '--shared-window';
const verifyOnly = args[1] === '--verify-only';
const activityOnly = serve && args.includes('--activity-only');
const sharedPort = sharedBitBrowserPort(accountId);
if (serve && (sharedPort || !process.send || !process.connected)) throw new Error('共享窗口需要由账号主进程启动');
if (verifyOnly && sharedPort) throw new Error('安全验证需要独立打开可见比特窗口');
const followOnly = args[1] === '--outbox-follow';
const followTargets = followOnly ? args.slice(2) : [];
if (followOnly && (!followTargets.length || followTargets.length > FOLLOW_BATCH_SIZE || followTargets.some(id => !/^(?:\d{1,19}|@[a-z0-9_]{1,15})$/.test(id)))) throw new Error('关注队列目标无效');
if (args.includes('--follower-loop')) throw new Error('比特浏览器暂不支持旧版粉丝常驻模式，请使用定时续抓');
const probeCollection = args.includes('--check-collection');
const probeNextBatch = probeCollection && args.includes('--check-next-batch');
const checkOnly = args.includes('--check-only') || probeCollection;
const forwarded = args.slice(1).filter(arg => !['--check-only', '--check-collection', '--follower-profile', '--keep-browser', '--verify-only'].includes(arg));
const telemetry = monitorProcess(accountId, verifyOnly ? 'verify' : 'login'); telemetry.stage(verifyOnly ? '打开安全验证窗口' : '检查登录与比特浏览器');
const locks: string[] = [];
let client: BitBrowserClient | undefined, binding: BitBinding | undefined;
let slot: BrowserSlotRelease | undefined, browser: Browser | undefined, context: BrowserContext | undefined, worker: ChildProcess | undefined;
let windowLease: Awaited<ReturnType<typeof acquireBitWindow>> | undefined;
let opened = false, stopping = false, pageCircuit: XPageCircuit | undefined;
let windowReady = false;
let releaseTask: (() => Promise<void>) | undefined;
let followPage: Page | undefined;
const controller = new AbortController();
async function lock(path: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { const handle = await open(path, 'wx', 0o600); locks.push(path); try { await handle.writeFile(String(process.pid)); } finally { await handle.close(); } return; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt) throw error;
      const pid = (await readFile(path, 'utf8')).trim();
      if (!/^\d+$/.test(pid)) throw new Error('账号浏览器锁无效，请检查');
      try { process.kill(Number(pid), 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') { await unlink(path); continue; } throw e; }
      throw new Error('账号浏览器正在使用，请先停止该账号');
    }
  }
}
function stop() {
  stopping = true;
  controller.abort();
  if (worker?.pid && worker.exitCode === null) try { process.kill(-worker.pid, 'SIGTERM'); } catch { /* 子进程可能已退出 */ }
}
process.once('SIGINT', stop); process.once('SIGTERM', stop);
if (serve) process.once('disconnect', stop);
try {
  let preferred: BitBinding | undefined;
  let port: number;
  const headless = verifyOnly ? false : bitBrowserHeadless();
  const checkCommentCrate = !verifyOnly && !activityOnly && !followOnly && (serve || checkOnly || !forwarded.includes('--followers-only'));
  const account = sharedPort ? requireActiveAccount(accountId) : await checkBrowserAccount(accountId);
  let username = account.username;
  if (username && !/^[A-Za-z0-9_]{1,15}$/.test(username)) throw new Error('X 用户名无效');
  if (sharedPort && !username) throw new Error('共享比特窗口尚未确认登录账号');
  const accountLabel = username ? `@${username}` : accountId;
  pageCircuit = new XPageCircuit(xPageScope(accountId));
  if (sharedPort) {
    const lane = followOnly ? 'follow' : 'task';
    telemetry.stage(followOnly ? '等待同账号关注任务' : '等待同账号采集任务', 'waiting');
    releaseTask = await acquireExporterLock({ lockPath: resolve('.data', `bitbrowser-${lane}-${accountId}.lock`), timeoutMs: Infinity, signal: controller.signal });
    pageCircuit.checkStartup();
    port = sharedPort;
    binding = { windowId: process.env.XBOT_BIT_WINDOW_ID!, apiUrl: process.env.XBOT_BIT_API_URL! };
    browser = await connectTestingBrowser({ port });
    context = browser.contexts()[0];
    if (!context) throw new Error('比特窗口没有浏览器上下文');
  } else {
    if (!verifyOnly) pageCircuit.checkStartup();
    const cookiePath = await findCookieFile(accountId);
    if (!cookiePath) throw new Error('账号缺少 Cookie 文件');
    const jar = await loadCookieJar(cookiePath);
    const cookieIds = jar.cookies.map(cookie => accountIdFromCookie([cookie])).filter(Boolean);
    if (cookieIds.some(id => id !== accountId) || (!username && !cookieIds.length)) throw new Error('Cookie 中的 twid 无法匹配账号 ID');
    slot = await acquireBrowserSlot(accountId, {
      exclusiveAccount: true,
      cancelled: () => stopping,
      onWait: reason => {
        const message = reason === 'account' ? '等待同账号浏览器任务完成' : '等待空闲浏览器槽位';
        telemetry.stage(message, 'waiting');
        console.log(`${message}。`);
      },
    });
    if (!verifyOnly) pageCircuit.checkStartup();
    telemetry.stage(verifyOnly ? '打开安全验证窗口' : '检查登录与比特浏览器');
    preferred = await ensureBitBinding(accountId, resolve('.data'), cookiePath);
    binding = preferred;
    client = new BitBrowserClient(binding.apiUrl);
    if (!verifyOnly) pageCircuit.checkStartup();
    const root = resolve('.data/browser-profiles'); await mkdir(root, { recursive: true, mode: 0o700 });
    await lock(resolve(root, `${accountId}.lock`)); await lock(resolve(root, `${accountId}-follow.lock`));
    if (stopping) throw new Error('任务已取消');
    await client.health();
    windowLease = await acquireBitWindow(accountId, preferred.windowId, preferred.apiUrl, { cancelled: () => stopping, onWait: () => console.log('比特窗口均在使用，等待空闲。') });
    binding = { ...preferred, windowId: windowLease.windowId };
    if (binding.windowId !== preferred.windowId) console.log('原比特窗口不空闲，已分配其他空闲窗口。');
    if (await client.isOpen(binding.windowId)) throw new Error('绑定的比特窗口正在使用，请先关闭');
    const crate = followOnly || activityOnly ? undefined : await downloadExtension(COMMENTCRATE_EXTENSION_ID);
    const exporter = await downloadExtension(EXPORTER24_EXTENSION_ID);
    const extensions = crate ? [crate, exporter, await downloadExtension(XPORTER_EXTENSION_ID)] : [exporter];
    const bitClient = client, windowId = binding.windowId;
    const openWindow = async (hide: boolean) => {
      controller.signal.throwIfAborted();
      requireActiveAccount(accountId);
      console.log(`正在打开 ${accountLabel} 的比特浏览器${hide ? '（无界面）' : ''}。`);
      let openedWindow: Awaited<ReturnType<BitBrowserClient['open']>>;
      try {
        openedWindow = await bitClient.open(windowId, extensions, { headless: hide });
        opened = true;
      } catch (error) {
        // open 可能超时但浏览器已启动；只清理本进程独占且启动前确认空闲的窗口。
        try {
          if (await bitClient.isOpen(windowId)) {
            await bitClient.close(windowId);
            console.warn('已关闭启动接口失败后遗留的比特窗口。');
          }
        } catch { console.warn('未能确认或关闭启动失败的比特窗口，下次分配时会避开仍在运行的窗口。'); }
        throw error;
      }
      browser = await connectBitBrowserCDP(openedWindow.ws);
      const windowContext = browser.contexts()[0];
      if (!windowContext) throw new Error('比特窗口没有浏览器上下文');
      return { context: windowContext, port: Number(new URL(openedWindow.ws).port) };
    };
    ({ context, port } = await openWindow(headless));
    const switched = await prepareBitWindowAccount(context, binding.windowId, accountId, jar.cookies.find(cookie => cookie.name === 'auth_token')?.value);
    windowReady = true;
    if (binding.needsAuthorization && !switched) {
      const existing = await context.cookies(['https://x.com', 'https://twitter.com']);
      const own = jar.cookies.find(cookie => cookie.name === 'auth_token')?.value;
      if (existing.some(cookie => cookie.name === 'auth_token' && cookie.value !== own)) throw new Error('预留窗口已有其他 X 登录，未覆盖 Cookie，请检查工作池');
      const ext = await pageAction(() => context.newPage());
      try {
        await pageAction(() => ext.goto(`chrome-extension://${EXPORTER24_EXTENSION_ID}/manifest.json`), ext);
        const hasHistory = await ext.evaluate(async () => (await indexedDB.databases()).some(db => db.name === 'IGE24Store'));
        if (hasHistory) {
          const history = await readExporterHistory(ext);
          if (['ig_exporter_24_store', 'ig_exporter_24_store_chunks', 'ig_exporter_24_store_comments'].some(name => history.stores[name]?.length)) throw new Error('预留窗口已有 exporter 历史，未覆盖，请检查工作池');
        }
      } finally { await pageAction(() => ext.close()).catch(() => {}); }
    }
    await context.addCookies(jar.cookies);
    if (checkCommentCrate) {
      const checkPermission = async (windowContext: BrowserContext, hide: boolean) => {
        controller.signal.throwIfAborted();
        const helper = await pageAction(() => windowContext.newPage());
        const cancel = () => { void helper.close().catch(() => {}); };
        controller.signal.addEventListener('abort', cancel, { once: true });
        try {
          controller.signal.throwIfAborted();
          await pageAction(() => helper.goto(`chrome-extension://${COMMENTCRATE_EXTENSION_ID}/popup/popup.html`, { timeout: 15000 }), helper);
          await ensureCommentCratePermission(helper, { headless: hide, label: accountLabel });
          controller.signal.throwIfAborted();
        } finally {
          controller.signal.removeEventListener('abort', cancel);
          await helper.close().catch(() => {});
        }
      };
      const reopenWindow = async (hide: boolean) => {
        await closeBitBrowserWindow(bitClient, windowId, browser);
        opened = false;
        browser = undefined;
        context = undefined;
        ({ context, port } = await openWindow(hide));
        await context.addCookies(jar.cookies);
        return context;
      };
      telemetry.stage('检查 CommentCrate 站点权限');
      try { await checkPermission(context, headless); }
      catch (error) {
        if (!(error instanceof CommentCratePermissionRequired)) throw error;
        telemetry.stage('等待 CommentCrate 授权', 'waiting');
        console.log(`${accountLabel} 的 CommentCrate 需要授权，正在显示同一比特窗口。`);
        await checkPermission(await reopenWindow(false), false);
        telemetry.stage('授权完成，恢复无界面浏览器');
        await checkPermission(await reopenWindow(true), true);
      }
    }
  }
  if (verifyOnly) {
    const pages = context.pages();
    const verifyPage = pages[0] ?? await context.newPage();
    await verifyPage.goto('https://x.com/home', { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
    await verifyPage.bringToFront().catch(() => {});
    controller.signal.throwIfAborted();
    if (process.send && process.connected) {
      await new Promise<void>((resolveSend, reject) =>
        process.send!({ verifyReady: true, accountId, windowId: binding!.windowId }, error => error ? reject(error) : resolveSend()));
    }
    telemetry.stage('等待人工完成安全验证，完成后请关闭验证窗口', 'waiting');
    console.log(`${accountLabel} 的安全验证窗口已打开，完成验证后请手动关闭比特浏览器窗口。`);
    await new Promise<void>(resolveWait => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        browser?.off('disconnected', done);
        controller.signal.removeEventListener('abort', done);
        resolveWait();
      };
      const poll = setInterval(() => {
        if (stopping || !browser?.isConnected() || context?.pages().length === 0) return done();
        void client?.isOpen(binding!.windowId).then(isOpen => { if (!isOpen) done(); }).catch(() => {});
      }, 1500);
      poll.unref?.();
      if (stopping || !browser?.isConnected()) return done();
      browser.once('disconnected', done);
      controller.signal.addEventListener('abort', done, { once: true });
    });
    if (stopping) {
      telemetry.finish('stopped');
      process.exitCode = 1;
    } else {
      telemetry.endStep('completed');
      console.log('安全验证窗口已关闭，准备自动恢复任务。');
    }
  } else {
  const pages = context.pages();
  const startupPage = opened && pages.length === 1 && pages[0].url() === 'about:blank' ? pages[0] : undefined;
  const page = await getTaskPage(context, followOnly ? 'follow' : 'main', startupPage);
  if (followOnly) followPage = page;
  pageCircuit.attach(page, 'login');
  await actionDelay(page);
  if (stopping) throw new Error('任务已取消');
  telemetry.stage('验证 X 浏览器登录');
  let probed = false;
  await pageCircuit.verifyStartup(async () => {
    const response = await gotoXPage(page, 'https://x.com/home', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await checkBrowserAccountSuspension(page, accountId, username);
    checkXVerification(page.url());
    if (!response?.ok()) throw new Error(`X 首页未正常返回（${response ? `HTTP ${response.status()}` : '没有响应'}）`);
    const href = await readBrowserAccountPath(page);
    await checkBrowserAccountSuspension(page, accountId, username);
    if (await page.getByText(/sorry, you are rate limited|速率受限|请求过于频繁/i).first().isVisible()) {
      pageCircuit!.recordPageLimit();
      throw new Error('X 页面显示速率限制');
    }
    const pathname = new URL(page.url()).pathname;
    if (/^\/(?:i\/flow\/)?login(?:\/|$)/.test(pathname)) {
      throw new Error(`比特窗口被 X 跳转到登录页，请重新导入 ${accountLabel} 的已登录 Cookie`);
    }
    checkXVerification(page.url());
    if (!href && await isXLogoOnly(page)) {
      const error = new XPageLogoTimeout();
      pageCircuit!.recordPageLimit(error.message);
      throw error;
    }
    if (!href) throw new Error(`X 首页返回 HTTP ${response.status()}，但无法从侧栏确认 ${accountLabel} 的登录身份`);
    if (username && href.toLowerCase() !== `/${username.toLowerCase()}`) throw new Error(`比特窗口的登录账号与 @${username} 不匹配`);
    if (!username && accountIdFromCookie(await page.context().cookies('https://x.com')) !== accountId) throw new Error('无法从比特窗口确认当前账号的数字 ID');
    username ||= href.slice(1);
  }, () => {
    probed = true;
    console.log('本地 X 页面熔断冷却已到期，执行一次只读登录检查。');
  });
  if (probed) console.log('X 页面恢复检查通过，已解除本地熔断。');
  pageCircuit.guard();
  pageCircuit.detach();
  const store = new AccountStore('.data');
  try {
    store.setBrowserUsername(accountId, username);
    if (requireActiveAccount(accountId).username.toLowerCase() !== username.toLowerCase()) throw new Error('本地账号身份已更新，请重启任务');
    if (!activityOnly && !checkOnly && !followOnly) store.setBrowserReady(accountId, true);
  } finally { store.close(); }
  if (followOnly) {
    telemetry.stage('执行浏览器关注');
    await runGuardedBrowserFollowBatch(page, accountId, username, followTargets, pageCircuit, controller.signal);
  } else if (preferred && checkCommentCrate) {
    if (binding.windowId !== preferred.windowId) await setBitPreferredWindow(accountId, preferred, binding.windowId, true);
    else if (preferred.needsAuthorization) await markBitAuthorized(accountId, preferred);
  } else if (preferred && binding.windowId !== preferred.windowId) {
    // 粉丝任务不检查 CommentCrate；下次使用该窗口时再检查权限。
    await setBitPreferredWindow(accountId, preferred, binding.windowId, false);
  }
  if (serve) {
    controller.signal.throwIfAborted();
    const ready: SharedBrowserReady = { accountId, windowId: binding.windowId, apiUrl: binding.apiUrl, port };
    await new Promise<void>((resolveSend, reject) => process.send!(ready, error => error ? reject(error) : resolveSend()));
    telemetry.stage('维持账号共享浏览器', 'waiting');
    await new Promise<void>((resolveWait, reject) => {
      const disconnected = () => reject(new Error('账号共享浏览器已断开'));
      const stopped = () => { browser?.off('disconnected', disconnected); resolveWait(); };
      if (stopping) return stopped();
      if (!browser?.isConnected()) return disconnected();
      browser.once('disconnected', disconnected);
      controller.signal.addEventListener('abort', stopped, { once: true });
    });
  } else if (followOnly) {
    telemetry.endStep('completed');
  } else if (checkOnly) {
    const accountStore = new AccountStore(resolve('.data'));
    let blogger: string | null | undefined;
    try {
      const account = accountStore.getByUuid(accountId);
      if (account) blogger = account.cloned ? account.copiedFromUsername : accountStore.getCloneTarget(account.id)?.username;
    } finally { accountStore.close(); }
    const historyDb = new DatabaseSync(resolve('.data/loop.sqlite'));
    let checkpoint;
    try { checkpoint = blogger ? new FollowerCheckpoints(historyDb).get(accountId, blogger) : null; } finally { historyDb.close(); }
    const extension = await openXPorter(context);
    await extension.close();
    const store = new AccountStore('.data');
    try { store.setBrowserReady(accountId, true); } finally { store.close(); }
    console.log(`比特浏览器检查通过：@${username}、CommentCrate 和 XPorter。`);
    if (probeCollection) {
      if (!blogger || !checkpoint) throw new Error('缺少目标博主，无法执行采集测试');
      process.env.XBOT_BIT_WINDOW_ID = binding.windowId; process.env.XBOT_BIT_API_URL = binding.apiUrl; process.env.XBOT_BIT_CDP_PORT = String(port);
      const verified = await connectTestingBrowser({ port, timeout: 30000 });
      const verifiedContext = verified.contexts()[0]; if (!verifiedContext) throw new Error('无法连接比特浏览器采集上下文');
      const guard = async () => {
        pageCircuit!.guard();
        if (await page.getByText(/sorry, you are rate limited|速率受限|请求过于频繁/i).first().isVisible().catch(() => false)) throw new Error('X 页面显示速率限制');
      };
      const collector = await getCollectorPage(verifiedContext);
      pageCircuit.attach(collector, 'search');
      const posts = sortPostsNewestFirst((await findBloggerPosts(collector, blogger, guard)).filter(post => typeof post.replies === 'number' && post.replies > 0));
      if (!posts.length) throw new Error('目标博主没有可用于测试的回复帖子');
      const temporary = await mkdtemp(join(tmpdir(), 'xbot-bit-replies-test-'));
      try {
        pageCircuit.attach(collector, 'export');
        const result = await scanAndExport(collector, posts[0], temporary, guard);
        console.log(`CommentCrate 实际导出测试通过：${result.count} 条回复；测试文件已清理，未筛选或关注。`);
      } finally { await rm(temporary, { recursive: true, force: true }); }
      pageCircuit.attach(collector, 'followers-export');
      const extPage = await openXPorter(verifiedContext);
      try {
        const result = await readXPorterFollowerBatch(extPage, accountId, blogger, checkpoint, guard);
        const withCounts = result.candidates.filter(user => user.followers !== undefined && user.following !== undefined);
        if (probeNextBatch && !result.done) {
          const next = await readXPorterFollowerBatch(extPage, accountId, blogger, {
            ...checkpoint, taskId: result.taskId, offset: result.nextOffset,
          }, guard);
          const firstIds = new Set(result.candidates.map(user => user.userId));
          if (next.candidates.some(user => firstIds.has(user.userId))) throw new Error('XPorter 续批返回已有用户');
          console.log(`XPorter 续批测试通过：从偏移 ${result.nextOffset} 读取 ${next.scannedCount} 人，跳过 ${next.skippedProtected} 名私密账号。`);
        }
        const { qualified } = qualifyByFollowerBalance(result.candidates);
        const outbox = new FollowOutbox(':memory:');
        try {
          const queued = outbox.enqueue(accountId, qualified.filter(user =>
            typeof user.userId === 'string' && user.userId !== accountId &&
            ![username.toLowerCase(), blogger.toLowerCase()].includes(user.username.toLowerCase()),
          ).map(user => ({ id: user.userId as string, username: user.username, source: 'collection-check' })));
          console.log(`XPorter 实际采集测试通过：读取 ${result.scannedCount} 人，跳过 ${result.skippedProtected} 名私密账号，${withCounts.length} 名候选自带双计数，${queued} 人写入临时 Outbox，本地断点仍为 ${checkpoint.offset}。`);
        } finally { outbox.close(); }
      } finally { await extPage.close().catch(() => {}); }

      pageCircuit.attach(collector, 'qualify');
      const countsPage = await openExporter24(verifiedContext);
      if (!countsPage) throw new Error('exporter24 补字段扩展页未就绪');
      try {
        const counts = await readExporter24Counts(countsPage, blogger, guard);
        if (counts.followers === undefined || counts.following === undefined) throw new Error('exporter24 未返回完整关注和粉丝数');
        console.log(`exporter24 免登录补字段测试通过：@${blogger} 粉丝 ${counts.followers}，关注 ${counts.following}。`);
      } finally { await countsPage.close().catch(() => {}); }
    }
  } else {
    if (stopping) throw new Error('任务已取消');
    telemetry.stage('等待采集任务完成', 'waiting');
    // 采集调度器仅在实际执行或探测时持锁，延迟队列等待期间可复用窗口。
    await releaseTask?.();
    releaseTask = undefined;
    const env = { ...process.env, XBOT_BIT_WINDOW_ID: binding.windowId, XBOT_BIT_API_URL: binding.apiUrl, XBOT_BIT_CDP_PORT: String(port) };
    const command = ['scripts/loop/run-loop.ts', '--account-id', accountId, '--username', username, '--cdp-port', String(port), '--keep-browser', ...forwarded];
    worker = spawn(process.execPath, command, { cwd: process.cwd(), env, stdio: 'inherit', detached: true });
    const code = await new Promise<number>(done => { worker!.once('error', () => done(1)); worker!.once('exit', code => done(code ?? 1)); });
    if (code !== 0) throw new Error(`单轮任务停止，退出码 ${code}`);
    console.log('比特浏览器单轮任务已完成。');
  }
  }
} catch (error) {
  console.error(`比特浏览器启动或执行失败：${error instanceof Error ? error.message : String(error)}`);
  if (error instanceof BrowserAccountSuspendedError) telemetry.finish('suspended');
  // 只有采集子进程尚未启动时，API 连接故障才可安全自动重试。
  process.exitCode = browserFailureExitCode(error, !!worker);
}
finally {
  stop(); pageCircuit?.close();
  if (sharedPort) {
    // 正常的关注页留在共享窗口，下一批按用途找回；启动失败的空页直接清理。
    if (followPage?.url() === 'about:blank') await followPage.close().catch(() => {});
    await browser?.close().catch(() => {});
    await releaseTask?.();
  }
  if (opened && client && binding) {
    const stillConnected = Boolean(browser?.isConnected());
    if (windowReady && context && (!verifyOnly || stillConnected)) {
      try { await saveBitWindowAccount(context, binding.windowId, accountId); }
      catch (error) { console.error(`保存 exporter 历史失败：${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; }
    }
    if (!verifyOnly || stillConnected || await client.isOpen(binding.windowId).catch(() => false)) {
      try { await closeBitBrowserWindow(client, binding.windowId, browser); }
      catch (error) { console.error(error.message); process.exitCode = 1; }
    }
  }
  try { await windowLease?.release(); }
  finally {
    for (const path of locks.reverse()) await unlink(path).catch(() => {});
    slot?.();
  }
  if ((serve || verifyOnly) && process.connected) process.disconnect?.();
}
