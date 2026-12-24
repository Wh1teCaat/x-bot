import { sharedBitBrowserPort } from './shared-bitbrowser.ts';

export { startSharedBitBrowser as startSharedBrowser } from './shared-bitbrowser.ts';

/** 仍在运行的旧账号任务可以继续连接其已启动的 Chromium 窗口。 */
export function sharedBrowserPort(accountId: string, env = process.env): number | undefined {
  if (!env.XBOT_SHARED_BROWSER_ACCOUNT) return;
  if (env.XBOT_SHARED_BROWSER_ACCOUNT !== accountId) throw new Error('共享浏览器与任务账号不一致');
  if (!env.XBOT_PLAYWRIGHT_CDP_PORT) return sharedBitBrowserPort(accountId, env);
  const port = Number(env.XBOT_PLAYWRIGHT_CDP_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('共享 Playwright 浏览器端口无效');
  return port;
}
