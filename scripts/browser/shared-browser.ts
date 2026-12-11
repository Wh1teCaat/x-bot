import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sharedBitBrowserPort } from './shared-bitbrowser.ts';

export function sharedBrowserPort(accountId: string, env = process.env): number | undefined {
  if (!env.XBOT_SHARED_BROWSER_ACCOUNT) return;
  if (env.XBOT_SHARED_BROWSER_ACCOUNT !== accountId) throw new Error('共享浏览器与任务账号不一致');
  if (!env.XBOT_PLAYWRIGHT_CDP_PORT) return sharedBitBrowserPort(accountId, env);
  const port = Number(env.XBOT_PLAYWRIGHT_CDP_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('共享 Playwright 浏览器端口无效');
  return port;
}

/** 由父进程持有 Playwright 浏览器，账号任务通过本地 CDP 连接各自的标签页。 */
export function startSharedBrowser(accountId: string, env: NodeJS.ProcessEnv, activityOnly = false) {
  const script = fileURLToPath(new URL('../loop/login-and-run.ts', import.meta.url));
  const child = spawn(process.execPath, [script, accountId, '--shared-window', ...(activityOnly ? ['--activity-only'] : [])],
    { env, detached: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const closed = new Promise<void>(resolve => { child.once('exit', () => resolve()); child.once('error', () => resolve()); });
  const ready = new Promise<NodeJS.ProcessEnv>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Playwright 浏览器准备失败，退出码 ${code ?? '未知'}`)));
    child.once('message', (value: { accountId: string; port: number }) => {
      if (value?.accountId !== accountId || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) {
        reject(new Error('Playwright 浏览器返回了无效的连接参数'));
        return;
      }
      resolve({ XBOT_SHARED_BROWSER_ACCOUNT: accountId, XBOT_PLAYWRIGHT_CDP_PORT: String(value.port) });
    });
  });
  let closing: Promise<void> | undefined;
  return {
    pid: child.pid, ready, closed,
    close() {
      return closing ??= (async () => {
        if (child.connected) child.disconnect();
        const timeout = setTimeout(() => child.kill('SIGKILL'), 45_000);
        try { await closed; } finally { clearTimeout(timeout); }
      })();
    },
  };
}
