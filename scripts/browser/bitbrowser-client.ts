/** 比特浏览器本地 API；只允许本机地址，避免把窗口控制请求发往远端。 */
import { setTimeout } from 'node:timers/promises';
import { retryAfterMs } from '../../src/x-api-circuit.ts';
import { bitBrowserApiPacing } from './bitbrowser-api-pacing.ts';

export class BitBrowserUnavailableError extends Error {
  constructor(cause: unknown) { super('无法连接比特浏览器本地 API，请确认客户端已登录且本地服务已启动', { cause }); this.name = 'BitBrowserUnavailableError'; }
}
/** 打开请求已被服务端拒绝或内部失败；服务端内容可能含凭证，不写入日志。 */
export class BitBrowserOpenError extends Error {
  constructor() { super('比特浏览器打开窗口失败（本地 API 返回失败；可能是比特云端连接、窗口状态或配置问题）'); this.name = 'BitBrowserOpenError'; }
}

export class BitBrowserWindowMissingError extends Error {
  constructor() {
    super('当前比特浏览器工作区找不到该窗口。请确认已登录原工作区，或运行 npm run bitbrowser:pool -- prepare 补建缺失窗口。');
    this.name = 'BitBrowserWindowMissingError';
  }
}

export class BitBrowserRateLimitError extends Error {
  constructor() { super('比特浏览器本地 API 请求过于频繁，请等待限流恢复后重试'); this.name = 'BitBrowserRateLimitError'; }
}

const POOL_WINDOW_REMARK = 'x-bot isolated pool';
export type BitWindowCredentials = { username: string; password: string; secretKey: string };

export function localBitBrowserOrigin(input: string): string {
  let url: URL;
  try { url = new URL(input); } catch { throw new Error('比特浏览器本地 API 地址无效'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !url.port) {
    throw new Error('比特浏览器 API 必须是带端口的本机 HTTP 地址');
  }
  return url.origin;
}

function localWebSocket(input: unknown): string {
  if (typeof input !== 'string') throw new Error('比特浏览器未返回调试地址');
  let url: URL;
  try { url = new URL(input); } catch { throw new Error('比特浏览器返回的调试地址无效'); }
  if (url.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.port || url.username || url.password || url.search || url.hash || !/^\/devtools\/browser\/[A-Za-z0-9_-]+$/.test(url.pathname)) {
    throw new Error('比特浏览器返回的调试地址不是有效的本机浏览器端点');
  }
  return url.toString();
}

export class BitBrowserClient {
  private origin: string;
  private fetchImpl: typeof fetch;
  private pacing: ReturnType<typeof bitBrowserApiPacing>;
  constructor(origin: string, fetchImpl: typeof fetch = fetch, pacing?: ReturnType<typeof bitBrowserApiPacing>) {
    this.origin = localBitBrowserOrigin(origin);
    this.fetchImpl = fetchImpl;
    this.pacing = pacing ?? (fetchImpl === fetch ? bitBrowserApiPacing(this.origin) : { wait: async () => {}, defer: async delayMs => { await setTimeout(delayMs); } });
  }
  private async post(path: '/health' | '/browser/open' | '/browser/close' | '/browser/delete' | '/browser/detail' | '/browser/list' | '/browser/pids/alive' | '/browser/update', data: Record<string, unknown>) {
    // 启动窗口可能需要下载/初始化内核，接口可能在浏览器进程出现后才返回。
    const timeout = path === '/browser/open' ? 90_000 : 15_000;
    for (let attempt = 0; ; attempt++) {
      await this.pacing.wait();
      let response: Response;
      try { response = await this.fetchImpl(this.origin + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal: AbortSignal.timeout(timeout) }); }
      catch (error) { throw new BitBrowserUnavailableError(error); }
      const result = await response.json().catch(() => null) as { success?: boolean; data?: Record<string, unknown>; msg?: string; message?: string } | null;
      const message = result?.msg ?? result?.message ?? '';
      if (response.status === 429 || (result?.success === false && /请求(?:太过|过于)?频繁|调整(?:您的)?请求频率/.test(message))) {
        // 这两种响应都明确拒绝了请求。共享退避也适用于其他账号进程。
        const delay = Math.max(1000 * 2 ** attempt, retryAfterMs(response.headers.get('retry-after')));
        await this.pacing.defer(delay);
        if (attempt >= 2) throw new BitBrowserRateLimitError();
        continue;
      }
      if (!response.ok) {
        if (path === '/browser/open' && response.status >= 500) throw new BitBrowserOpenError();
        throw new Error(`比特浏览器本地 API 请求失败（HTTP ${response.status}）`);
      }
      if (result?.success === false && /没有找到相应数据|窗口不存在|窗口已删除|(?:window|browser) (?:does not exist|not found|already deleted)/i.test(message)) {
        if (path === '/browser/detail') throw new BitBrowserWindowMissingError();
        if (path === '/browser/delete') return null;
      }
      // 服务端错误信息可能包含窗口信息或凭证，不写入日志。
      if (!result || (path === '/health' ? result.success === false : result.success !== true)) {
        if (path === '/browser/open') throw new BitBrowserOpenError();
        throw new Error(`比特浏览器本地 API 操作失败（${path}）`);
      }
      return result.data ?? {};
    }
  }
  async health(): Promise<void> { await this.post('/health', {}); }
  async listPoolWindows(): Promise<{ id: string; name: string }[]> {
    const data = await this.post('/browser/list', { page: 0, pageSize: 100, name: 'x-bot-pool-' });
    if (!Array.isArray(data.list) || (typeof data.totalNum === 'number' && data.totalNum > data.list.length)) throw new Error('无法读取完整的比特浏览器工作池窗口列表');
    return data.list.filter(window => window?.remark === POOL_WINDOW_REMARK && String(window.isDelete) !== '1' && typeof window.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(window.id) &&
      typeof window.name === 'string' && /^x-bot-pool-[a-z0-9-]{1,80}$/.test(window.name)).map(({ id, name }) => ({ id, name }));
  }
  async createIsolatedWindow(name: string): Promise<string> {
    if (!/^x-bot-pool-[a-z0-9-]{1,80}$/.test(name)) throw new Error('工作池窗口名称无效');
    return this.createWindow(name, POOL_WINDOW_REMARK);
  }
  async createLoginTestWindow(name: string): Promise<string> {
    if (!/^x-bot-login-test-[a-f0-9]{12}$/.test(name)) throw new Error('测试窗口名称无效');
    return this.createWindow(name, 'x-bot temporary login test');
  }
  async createAccountWindow(name: string, credentials: BitWindowCredentials): Promise<string> {
    if (!/^x-bot-x-[a-z0-9_]{1,15}-[a-f0-9]{8}$/.test(name)) throw new Error('账号窗口名称无效');
    return this.createWindow(name, 'x-bot X account', credentials);
  }
  async createActivityWindow(name: string): Promise<string> {
    if (!/^x-bot-activity-\d{1,19}-[a-f0-9]{8}$/.test(name)) throw new Error('监听窗口名称无效');
    return this.createWindow(name, 'x-bot temporary activity');
  }
  private async createWindow(name: string, remark: string, credentials?: BitWindowCredentials): Promise<string> {
    const data = await this.post('/browser/update', {
      name, platform: 'https://x.com', platformIcon: 'x.com', url: '', remark,
      userName: credentials?.username ?? '', password: credentials?.password ?? '',
      ...(credentials ? { faSecretKey: credentials.secretKey } : {}),
      proxyMethod: 2, proxyType: 'noproxy', browserFingerPrint: {}, syncCookies: false, syncIndexedDb: false, syncExtensions: false, syncUserExtensions: false, syncLocalStorage: false,
      ...(name.startsWith('x-bot-activity-') ? { workbench: 'disable', syncTabs: false } : {}),
    });
    if (typeof data.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(data.id)) throw new Error('比特浏览器未返回有效的窗口 ID');
    return data.id;
  }
  async verifyWindowCredentials(id: string, credentials: BitWindowCredentials): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('比特浏览器窗口 ID 无效');
    const data = await this.post('/browser/detail', { id });
    return data.userName === credentials.username && data.password === credentials.password && data.faSecretKey === credentials.secretKey;
  }
  async isolated(id: string): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('比特浏览器窗口 ID 无效');
    const data = await this.post('/browser/detail', { id });
    return ['syncCookies', 'syncIndexedDb', 'syncExtensions', 'syncUserExtensions', 'syncLocalStorage'].every(key => data[key] === false);
  }
  async windowExists(id: string): Promise<boolean> {
    try { await this.isolated(id); return true; }
    catch (error) { if (error instanceof BitBrowserWindowMissingError) return false; throw error; }
  }
  async pid(id: string): Promise<number | null> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('比特浏览器窗口 ID 无效');
    const data = await this.post('/browser/pids/alive', { ids: [id] });
    return Number.isInteger(data[id]) && Number(data[id]) > 0 ? Number(data[id]) : null;
  }
  async isOpen(id: string): Promise<boolean> { return (await this.pid(id)) !== null; }
  async waitForClosed(id: string): Promise<boolean> {
    const deadline = Date.now() + 15000;
    while (await this.isOpen(id)) {
      if (Date.now() >= deadline) return false;
      await setTimeout(750);
    }
    return true;
  }
  async open(id: string, extensionPaths: string[] = [], options: { headless?: boolean; loadExtensions?: boolean } = {}): Promise<{ ws: string; coreVersion: string | null }> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('比特浏览器窗口 ID 无效');
    if (extensionPaths.some(path => !path.startsWith('/') || path.includes(',') || /[\r\n\0]/.test(path))) throw new Error('扩展路径无效');
    const args = [...(extensionPaths.length ? [`--load-extension=${extensionPaths.join(',')}`] : []), ...(options.headless ? ['--headless'] : [])];
    // Suppress saved tabs at launch, before Chromium can request their contents.
    const data = await this.post('/browser/open', {
      id, ignoreDefaultUrls: true, newPageUrl: 'about:blank',
      ...(args.length ? { args } : {}),
      ...(options.loadExtensions === undefined ? {} : { loadExtensions: options.loadExtensions }),
    });
    return { ws: localWebSocket(data.ws), coreVersion: typeof data.coreVersion === 'string' ? data.coreVersion : null };
  }
  async close(id: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('比特浏览器窗口 ID 无效');
    await this.post('/browser/close', { id });
  }
  async deleteWindow(id: string): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('比特浏览器窗口 ID 无效');
    return await this.post('/browser/delete', { id }) !== null;
  }
}
