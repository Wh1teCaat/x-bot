import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type BrowserContext } from 'playwright';
import { requireActiveAccount } from '../account/account-status.ts';
import { assertBrowserOwner } from '../browser/browser-account-task.ts';
import { accountIdFromCookie } from '../browser/cookie-import.ts';
import { downloadExtension } from '../browser/download-extension.ts';
import { XPORTER_EXTENSION_ID } from '../browser/extension-packages.ts';
import { XPageCircuit } from '../browser/x-page-circuit.ts';
import { xPageScope } from '../browser/x-page-scope.ts';
import { XPageLogoTimeout } from '../browser/x-page-logo.ts';
import { openXPorter, readOwnXPorterFollowers } from '../browser/xporter.ts';
import type { FollowEvent } from './activity-stream.ts';
import { createFollowerRecovery, reconcileFollowerSnapshot } from './follower-recovery.ts';

const site = 'https://x.com';
const fallbackUserAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';

async function resolveRecoveryUserAgent(source: BrowserContext) {
  const page = source.pages()[0];
  const raw = await page?.evaluate(() => navigator.userAgent).catch(() => '') ?? '';
  const cleaned = raw.replace(/HeadlessChrome\//gi, 'Chrome/').trim();
  return cleaned && !/Headless/i.test(cleaned) ? cleaned : fallbackUserAgent;
}

/** XPorter 开始新任务时会清除当前导出，故对账使用独立的临时浏览器资料。 */
async function exportOwnFollowers(source: BrowserContext, accountId: string, username: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const cookies = await source.cookies(site);
  const cookieAccountId = accountIdFromCookie(cookies);
  if ((cookieAccountId && cookieAccountId !== accountId) || !['auth_token', 'ct0'].every(name => cookies.some(cookie => cookie.name === name && cookie.value))) {
    throw new Error('Xporter 对账缺少当前账号的有效登录 Cookie');
  }

  const circuit = new XPageCircuit(xPageScope(accountId));
  let profile: string | undefined, context: BrowserContext | undefined, closing: Promise<void> | undefined;
  const closeContext = () => closing ??= context?.close().catch(() => {});
  const onAbort = () => { void closeContext(); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    circuit.checkStartup();
    const extension = await downloadExtension(XPORTER_EXTENSION_ID);
    const userAgent = await resolveRecoveryUserAgent(source);
    signal.throwIfAborted();
    profile = await mkdtemp(join(tmpdir(), 'xbot-xporter-'));
    const executablePath = process.env.X_BROWSER_EXECUTABLE || chromium.executablePath().replace(
      join(homedir(), 'Library', 'Caches', 'ms-playwright'), resolve('.data/playwright-browsers'),
    );
    const isolated = context = await chromium.launchPersistentContext(profile, {
      executablePath, headless: true, chromiumSandbox: true, timeout: 30_000, userAgent,
      ignoreDefaultArgs: ['--disable-extensions', '--use-mock-keychain', '--password-store=basic'],
      args: [
        '--disable-blink-features=AutomationControlled',
        `--disable-extensions-except=${extension}`,
        `--load-extension=${extension}`,
      ],
    });
    signal.throwIfAborted();
    await isolated.addCookies(cookies);
    const home = isolated.pages()[0] ?? await isolated.newPage();
    circuit.attach(home, 'login');
    await circuit.verifyStartup(async () => {
      const response = await home.goto(`${site}/home`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      if (!response?.ok()) throw new Error(`X 首页加载失败（HTTP ${response?.status() ?? '未知'}）`);
      try { await assertBrowserOwner(home, username); }
      catch (error) {
        if (error instanceof XPageLogoTimeout) circuit.recordPageLimit(error.message);
        throw error;
      }
    });
    circuit.attach(home, 'followers-export');
    const page = await openXPorter(isolated);
    return await readOwnXPorterFollowers(page, accountId, username, () => {
      signal.throwIfAborted();
      circuit.guard();
    });
  } finally {
    signal.removeEventListener('abort', onAbort);
    circuit.close();
    try { await closeContext(); }
    finally { if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 3 }); }
  }
}

export function createBrowserFollowerRecovery(source: BrowserContext, accountId: string, signal: AbortSignal, onFollow: (event: FollowEvent) => void) {
  return createFollowerRecovery(signal, async signal => {
    const { username } = requireActiveAccount(accountId);
    const followers = await exportOwnFollowers(source, accountId, username, signal);
    if (requireActiveAccount(accountId).username.toLowerCase() !== username.toLowerCase()) {
      throw new Error('对账期间当前账号用户名已变化');
    }
    const snapshot = new Map([...followers].map(([id, username]) => [id, { username, relationship: 'unknown' as const }]));
    const result = reconcileFollowerSnapshot({ accountId, onFollow, signal }, snapshot);
    console.log(result.baseline
      ? `Xporter 已建立本账号粉丝基线，共 ${result.count} 人。`
      : `Xporter 粉丝对账完成，当前 ${result.count} 人，补录 ${result.recovered} 位新增粉丝。`);
  }, error => console.warn(`Xporter 粉丝对账失败，15 分钟后重试：${error instanceof Error ? error.message : String(error)}`));
}
