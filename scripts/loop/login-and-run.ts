import { getTaskPage } from '../browser/task-pages.ts';
import { monitorProcess } from '../../src/runtime-monitor.ts';
/** 前台登录账号并使用相同资料启动单轮任务。 */

import { chromium, type BrowserContext } from 'playwright';
import { spawn } from 'node:child_process';
import { access, mkdir, open, readFile, unlink, writeFile, rename } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createServer } from 'node:net';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { readBrowserAccountPath } from '../account/account-readiness.ts';
import { defaultCookiePath, findCookieFile, loadCookieJar } from '../browser/cookies.ts';
import { fingerprintFor } from '../browser/fingerprint.ts';
import { AccountStore } from '../../src/account-store.ts';
import { DatabaseSync } from 'node:sqlite';
import { FollowerCheckpoints } from '../browser/follower-batch.ts';
import { XPageCircuit } from '../browser/x-page-circuit.ts';
import { xPageScope } from '../browser/x-page-scope.ts';
import { acquireBrowserSlot, type BrowserSlotRelease } from '../browser/browser-slots.ts';
import { prepareRuntimeProfile } from '../browser/runtime-profile.ts';
import { downloadExtension } from '../browser/download-extension.ts';
import { findExtensionPackage, COMMENTCRATE_EXTENSION_ID, XPORTER_EXTENSION_ID } from '../browser/extension-packages.ts';
import { EXPORTER24_EXTENSION_ID } from '../browser/exporter24.ts';
import { CommentCratePermissionRequired, ensureCommentCratePermission } from '../browser/commentcrate-permission.ts';
import { accountIdFromCookie } from '../browser/cookie-import.ts';
import { checkBrowserAccount, checkBrowserAccountSuspension, requireActiveAccount } from '../account/account-status.ts';
import { sharedBrowserPort } from '../browser/shared-browser.ts';
import { gotoXPage, isXLogoOnly } from '../browser/x-page-logo.ts';
import { openXPorter } from '../browser/xporter.ts';
import { actionDelay, pageAction } from '../browser/action-delay.ts';

const args = process.argv.slice(2);
const accountId = args[0];
if (!/^\d{1,19}$/.test(accountId || '')) {
  console.error('用法：npm run loop -- <账号数字ID> [--check-only] [--blogger <博主用户名>]');
  process.exit(1);
}
const serve = args.includes('--shared-window');
const activityOnly = serve && args.includes('--activity-only');
const inheritedPort = sharedBrowserPort(accountId);
if (serve && (inheritedPort || !process.send || !process.connected)) throw new Error('共享浏览器需要由账号主进程启动');
const telemetry = monitorProcess(accountId, 'login');
telemetry.stage('检查登录与浏览器');
const checkOnly = args.includes('--check-only');
const followerLoop = args.includes('--follower-loop');
const followerProfile = followerLoop || args.includes('--follower-profile');
const forwarded = args.slice(1).filter(argument => !['--check-only', '--follower-loop', '--follower-profile', '--shared-window', '--activity-only', '--keep-browser'].includes(argument));
const bloggerArgIndex = forwarded.indexOf('--blogger');
const followerBlogger = followerLoop && bloggerArgIndex >= 0 ? String(forwarded[bloggerArgIndex + 1] || '').replace(/^@/, '') : '';
if (followerLoop && !/^[A-Za-z0-9_]{1,15}$/.test(followerBlogger)) { console.error('--follower-loop 需要 --blogger <博主用户名>'); process.exit(1); }
const root = resolve('.data', 'browser-profiles');
const profileSuffix = !serve && followerProfile ? '-follow' : '';
let profile = join(root, accountId + profileSuffix);
const lockPath = join(root, `${accountId}${profileSuffix}.lock`);
const defaultBrowserRoot = join(homedir(), 'Library', 'Caches', 'ms-playwright');
const bundledPath = chromium.executablePath();
const executable = process.env.X_BROWSER_EXECUTABLE || bundledPath.replace(defaultBrowserRoot, resolve('.data/playwright-browsers'));
let lockOwned = false, loginBrowser, worker;
let store: AccountStore | undefined;
let context: BrowserContext | undefined;
let pageCircuit: XPageCircuit | undefined;
let releaseBrowserSlot: BrowserSlotRelease | undefined;
let contextClosing: Promise<void> | undefined;
let stopping = false;
const controller = new AbortController();

async function acquireLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const file = await open(lockPath, 'wx', 0o600);
      lockOwned = true;
      try { await file.writeFile(String(process.pid)); } finally { await file.close(); }
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pidText = (await readFile(lockPath, 'utf8')).trim();
      if (!/^\d+$/.test(pidText)) throw new Error('账号锁内容无效，请检查锁文件');
      try { process.kill(Number(pidText), 0); throw new Error(`账号实例已运行，请先执行 npm run account -- stop ${accountId}`); }
      catch (e) { if (e.code !== 'ESRCH') throw e; }
      await unlink(lockPath);
    }
  }
  throw new Error('无法获取账号锁');
}

async function allocatePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  if (!port) throw new Error('无法分配调试端口');
  return port;
}

function stop() {
  stopping = true;
  controller.abort();
  if (worker?.pid && worker.exitCode === null) {
    try { process.kill(-worker.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') console.error(error.message); }
  }
  if (loginBrowser?.exitCode === null && loginBrowser.signalCode === null) loginBrowser.kill('SIGTERM');
  if (context && !contextClosing) contextClosing = context.close().catch(error => {
    console.error(`Playwright 浏览器关闭失败：${error.message}`);
    process.exitCode = 1;
  });
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

if (serve) process.once('disconnect', stop);

function runWorker(username: string, port: number, arguments_: string[]) {
  const command = ['scripts/loop/run-loop.ts', '--account-id', accountId, '--username', username,
    '--cdp-port', String(port), '--keep-browser', ...arguments_];
  return new Promise<number>((resolveCode, reject) => {
    worker = spawn(process.execPath, command, { stdio: 'inherit', detached: true });
    worker.once('error', reject);
    worker.once('exit', code => resolveCode(code ?? 1));
  });
}

async function runFollowerLoop(username: string, port: number) {
  const db = new DatabaseSync(resolve('.data', 'loop.sqlite'));
  db.exec('PRAGMA busy_timeout=10000');
  const checkpoints = new FollowerCheckpoints(db);
  const sleep = (ms: number) => new Promise<void>(resolveWait => setTimeout(resolveWait, ms));
  try {
    while (!stopping) {
      const checkpoint = checkpoints.get(accountId, followerBlogger);
      if (checkpoint.done) break;
      if (checkpoint.due > Date.now()) {
        await sleep(Math.min(30000, Math.max(500, checkpoint.due - Date.now() + 300)));
        continue;
      }
      telemetry.stage('执行粉丝定时续抓');
      const code = await runWorker(username, port, ['--followers-only', '--ignore-pending-followers', '--blogger', followerBlogger, '--yes']);
      if (code !== 0 && !stopping) {
        console.error('粉丝本批失败，断点保留；60 秒后重试。');
        await sleep(60_000);
      }
    }
  } finally { db.close(); }
}

try {
  const account = inheritedPort ? requireActiveAccount(accountId) : await checkBrowserAccount(accountId);
  let username = account.username;
  if (inheritedPort) {
    if (!username) throw new Error('共享浏览器尚未确认登录账号');
    if (checkOnly) console.log(`账号 @${username} 的共享浏览器已就绪。`);
    else if (followerLoop) await runFollowerLoop(username, inheritedPort);
    else process.exitCode = await runWorker(username, inheritedPort, forwarded);
  } else {
    const cookiePath = await findCookieFile(accountId);
    const cookieJar = cookiePath ? await loadCookieJar(cookiePath) : null;
    if (!cookieJar && (serve || !process.stdin.isTTY || !username)) throw new Error('账号未导入 Cookie，请先在账号设置导入');
    if (cookieJar) {
      for (const warning of cookieJar.warnings) console.warn(warning);
      const ids = cookieJar.cookies.map(cookie => accountIdFromCookie([cookie])).filter(Boolean);
      if (ids.some(id => id !== accountId) || (!username && !ids.length)) throw new Error('Cookie 中的 twid 无法匹配账号 ID');
    }

    await access(executable, constants.X_OK).catch(() => {
      throw new Error('未安装 Playwright Chromium；请运行 PLAYWRIGHT_BROWSERS_PATH=.data/playwright-browsers npx playwright install --no-shell chromium');
    });
    await mkdir(root, { recursive: true, mode: 0o700 });
    await acquireLock();
    releaseBrowserSlot = await acquireBrowserSlot(accountId, { cancelled: () => stopping, onWait: () => console.log('浏览器槽位已满，等待空闲槽位。') });
    profile = (await prepareRuntimeProfile(accountId, profileSuffix, resolve('.data'), releaseBrowserSlot.slot, true)).path;
    const extensionPaths: string[] = [];
    const source = process.env.X_PROFILE_TEMPLATE_SOURCE || join(homedir(), 'Library', 'Application Support', 'Google', 'Chrome');
    for (const id of activityOnly ? [] : [COMMENTCRATE_EXTENSION_ID, EXPORTER24_EXTENSION_ID, XPORTER_EXTENSION_ID]) {
      try { extensionPaths.push(await downloadExtension(id)); }
      catch (error) {
        if (id !== COMMENTCRATE_EXTENSION_ID || !(error instanceof Error) || !/HTTP 204/.test(error.message)) throw error;
        const local = await findExtensionPackage(source, id);
        if (!local) throw error;
        extensionPaths.push(local);
      }
    }
    const fp = fingerprintFor(accountId);
    if (!cookieJar) {
      console.log(`正在打开 @${username} 的登录窗口，请登录 X，完成后关闭窗口或在终端按 Enter。`);
      loginBrowser = spawn(executable, [`--user-data-dir=${profile}`, '--no-first-run', 'https://x.com/home'], { stdio: 'ignore' });
      await new Promise<void>((resolveLogin, reject) => { loginBrowser.once('spawn', resolveLogin); loginBrowser.once('error', reject); });
      const loginExit = new Promise<void>(resolveLogin => loginBrowser.once('exit', () => resolveLogin()));
      const input = createInterface({ input: process.stdin, output: process.stdout });
      try { await Promise.race([loginExit, new Promise<void>(resolveLine => input.once('line', () => resolveLine()))]); }
      finally { input.close(); }
      if (loginBrowser.exitCode === null && loginBrowser.signalCode === null) {
        loginBrowser.kill('SIGTERM');
        await loginExit;
      }
    }
    controller.signal.throwIfAborted();
    const cdpPort = await allocatePort();
    const headless = /^(1|true|yes)$/i.test(process.env.X_HEADLESS || '');
    pageCircuit = new XPageCircuit(xPageScope(accountId));
    pageCircuit.checkStartup();
    telemetry.stage('启动 Playwright Chromium');
    const launch = (hide: boolean) => chromium.launchPersistentContext(profile, {
      headless: hide, executablePath: executable, chromiumSandbox: true,
      ignoreDefaultArgs: ['--disable-extensions', '--use-mock-keychain', '--password-store=basic'],
      args: [`--remote-debugging-port=${cdpPort}`, '--no-first-run', ...(extensionPaths.length
        ? [`--disable-extensions-except=${extensionPaths.join(',')}`, `--load-extension=${extensionPaths.join(',')}`]
        : ['--disable-extensions'])],
      locale: fp.locale, timezoneId: fp.timezoneId, viewport: fp.viewport, screen: fp.screen, colorScheme: fp.colorScheme,
      extraHTTPHeaders: { 'Accept-Language': fp.acceptLanguage },
    });
    context = await launch(headless);
    controller.signal.throwIfAborted();
    if (!activityOnly && !followerLoop && !forwarded.includes('--followers-only')) {
      telemetry.stage('检查 CommentCrate 站点权限');
      const checkPermission = async (browserContext: BrowserContext, hide: boolean) => {
        const helper = await pageAction(() => browserContext.newPage());
        try {
          await pageAction(() => helper.goto(`chrome-extension://${COMMENTCRATE_EXTENSION_ID}/popup/popup.html`, { timeout: 15_000 }), helper);
          await ensureCommentCratePermission(helper, { headless: hide, label: username ? `@${username}` : accountId });
        } finally { await helper.close().catch(() => {}); }
      };
      try { await checkPermission(context, headless); }
      catch (error) {
        if (!(error instanceof CommentCratePermissionRequired)) throw error;
        telemetry.stage('等待 CommentCrate 授权', 'waiting');
        await context.close();
        controller.signal.throwIfAborted();
        context = await launch(false);
        controller.signal.throwIfAborted();
        await checkPermission(context, false);
        await context.close();
        controller.signal.throwIfAborted();
        context = await launch(true);
        controller.signal.throwIfAborted();
        await checkPermission(context, true);
      }
    }
    if (cookieJar) {
      await context.clearCookies({ domain: /^(?:\.)?(?:x|twitter)\.com$/i });
      await context.addCookies(cookieJar.cookies);
    }

    const startupPage = context.pages().find(page => page.url() === 'about:blank');
    const page = await getTaskPage(context, 'main', startupPage);
    pageCircuit.attach(page, 'login');
    telemetry.stage('验证 X 浏览器登录');
    await pageCircuit.verifyStartup(async () => {
      await actionDelay(page);
      const response = await gotoXPage(page, 'https://x.com/home', { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await checkBrowserAccountSuspension(page, accountId, username);
      if (!response?.ok()) throw new Error(`X 首页加载失败（HTTP ${response?.status() ?? '未知'}）`);
      const href = await readBrowserAccountPath(page);
      await checkBrowserAccountSuspension(page, accountId, username);
      if (await page.getByText(/sorry, you are rate limited|速率受限|请求过于频繁/i).first().isVisible() || !href && await isXLogoOnly(page)) {
        const reason = href ? 'X 页面显示速率限制' : 'X 首页停在加载画面';
        pageCircuit!.recordPageLimit(reason);
        throw new Error(reason);
      }
      if (!href) throw new Error('无法确认 X 登录，请重新导入 Cookie，或在浏览器中完成 X 要求的账号验证');
      if (username && href.toLowerCase() !== `/${username.toLowerCase()}`) throw new Error(`Cookie 登录账号与 @${username} 不一致`);
      if (!username && accountIdFromCookie(await context!.cookies('https://x.com')) !== accountId) throw new Error('无法从浏览器确认当前账号的数字 ID');
      username ||= href.slice(1);
    });
    pageCircuit.detach();
    store = new AccountStore(resolve('.data'));
    store.setBrowserUsername(accountId, username);
    if (requireActiveAccount(accountId).username.toLowerCase() !== username.toLowerCase()) {
      throw new Error('本地账号身份已更新，请重启任务');
    }
    if (!cookieJar) {
      const cookies = (await context.cookies()).filter(cookie => /^(?:\.)?(?:x|twitter)\.com$/i.test(cookie.domain));
      if (!cookies.some(cookie => cookie.name === 'auth_token') || !cookies.some(cookie => cookie.name === 'ct0')) throw new Error('无法保存账号登录 Cookie');
      const path = defaultCookiePath(accountId), temporary = `${path}.tmp-${process.pid}`;
      await mkdir(resolve(path, '..'), { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify({ cookies }), { mode: 0o600 });
      await rename(temporary, path);
    }
    if (!activityOnly) {
      if (checkOnly) await (await openXPorter(context)).close();
      store.setBrowserReady(accountId, true);
    }
    controller.signal.throwIfAborted();
    if (serve) {
      console.log(`Playwright 浏览器已就绪：@${username}`);
      const browserClosed = new Promise<void>(resolveClose => context!.once('close', () => resolveClose()));
      await new Promise<void>((resolveSend, reject) => process.send!({ accountId, port: cdpPort }, error => error ? reject(error) : resolveSend()));
      await browserClosed;
    } else if (checkOnly) {
      console.log('登录与插件检查通过。');
    } else if (followerLoop) {
      await runFollowerLoop(username, cdpPort);
    } else {
      telemetry.stage('等待采集任务完成', 'waiting');
      process.exitCode = await runWorker(username, cdpPort, forwarded);
    }
  }
} catch (error) {
  if (!stopping) {
    console.error(`启动或执行失败：${error.message}`);
    process.exitCode = 1;
  }
} finally {
  stop();
  await contextClosing;
  store?.close();
  pageCircuit?.close();
  releaseBrowserSlot?.();
  if (lockOwned) await unlink(lockPath).catch(() => {});
  if (serve && process.connected) process.disconnect?.();
}
