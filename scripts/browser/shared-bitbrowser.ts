import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { localBitBrowserOrigin } from './bitbrowser-client.ts';

export type SharedBrowserReady = { accountId: string; windowId: string; apiUrl: string; port: number };

export function sharedBitBrowserPort(accountId: string, env = process.env): number | undefined {
  if (!env.XBOT_SHARED_BROWSER_ACCOUNT) return;
  if (env.XBOT_SHARED_BROWSER_ACCOUNT !== accountId) throw new Error('共享比特浏览器与任务账号不一致');
  const port = Number(env.XBOT_BIT_CDP_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !env.XBOT_BIT_WINDOW_ID || !env.XBOT_BIT_API_URL) {
    throw new Error('共享比特浏览器连接参数无效');
  }
  return port;
}

/** 由账号主进程持有窗口。其他任务只连接就绪后公布的本机端口。 */
export function startSharedBitBrowser(accountId: string, env: NodeJS.ProcessEnv, activityOnly = false) {
  const script = fileURLToPath(new URL('../loop/bitbrowser-login-and-run.ts', import.meta.url));
  const args = [script, accountId, '--shared-window', ...(activityOnly ? ['--activity-only'] : [])];
  const child = spawn(process.execPath, args, { env, detached: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const closed = new Promise<void>(resolve => { child.once('exit', () => resolve()); child.once('error', () => resolve()); });
  const ready = new Promise<NodeJS.ProcessEnv>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`比特浏览器窗口准备失败，退出码 ${code ?? '未知'}`)));
    child.once('message', (value: SharedBrowserReady) => {
      try {
        if (value?.accountId !== accountId || !/^[A-Za-z0-9_-]{1,128}$/.test(value.windowId) ||
          !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) throw new Error('比特浏览器窗口返回了无效的连接参数');
        resolve({
          XBOT_SHARED_BROWSER_ACCOUNT: accountId,
          XBOT_BIT_WINDOW_ID: value.windowId,
          XBOT_BIT_API_URL: localBitBrowserOrigin(value.apiUrl),
          XBOT_BIT_CDP_PORT: String(value.port),
        });
      } catch (error) { reject(error); }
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
