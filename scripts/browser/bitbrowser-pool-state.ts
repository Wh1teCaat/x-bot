import type { Browser } from 'playwright';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { BitBrowserClient, bitBrowserHeadless, localBitBrowserOrigin } from './bitbrowser-client.ts';
import { withExporterLock } from './exporter-lock.ts';
import { downloadExtension } from './download-extension.ts';
import { COMMENTCRATE_EXTENSION_ID, XPORTER_EXTENSION_ID } from './extension-packages.ts';
import { EXPORTER24_EXTENSION_ID } from './exporter24.ts';
import { connectBitBrowserCDP } from './browser-connection.ts';
import { pageAction } from './action-delay.ts';

export const BIT_POOL_SIZE = 6;
export type BitPoolSlot = { number: number; id: string; name?: string; verified?: boolean };
type BitPool = { version: 1; origin: string; slots: BitPoolSlot[] };

export async function loadBitPool(root: string, expectedOrigin?: string): Promise<BitPool> {
  const configured = expectedOrigin || process.env.BITBROWSER_API_URL;
  try {
    const pool = JSON.parse(await readFile(resolve(root, 'bitbrowser-pool.json'), 'utf8')) as BitPool;
    if (pool.version !== 1 || !Array.isArray(pool.slots) || pool.slots.some(slot =>
      !Number.isInteger(slot?.number) || slot.number < 1 || slot.number > BIT_POOL_SIZE || typeof slot.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(slot.id)) ||
      new Set(pool.slots.map(slot => slot.number)).size !== pool.slots.length || new Set(pool.slots.map(slot => slot.id)).size !== pool.slots.length) {
      throw new Error('比特浏览器工作池记录无效');
    }
    pool.origin = localBitBrowserOrigin(pool.origin);
    if (configured && pool.origin !== localBitBrowserOrigin(configured)) throw new Error('比特浏览器 API 地址与已有工作池不一致');
    return pool;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { version: 1, origin: localBitBrowserOrigin(configured || 'http://127.0.0.1:54345'), slots: [] };
  }
}

async function saveBitPool(root: string, pool: BitPool) {
  const path = resolve(root, 'bitbrowser-pool.json'), temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(pool, null, 2), { mode: 0o600 });
  await rename(temporary, path);
}

export async function poolExtensions(root: string) {
  const packages = resolve(root, 'extension-packages');
  const crate = await downloadExtension(COMMENTCRATE_EXTENSION_ID, packages);
  const exporter = await downloadExtension(EXPORTER24_EXTENSION_ID, packages);
  const xporter = await downloadExtension(XPORTER_EXTENSION_ID, packages);
  return [crate, exporter, xporter];
}

async function verifySlot(client: BitBrowserClient, slot: BitPoolSlot, paths: string[]) {
  if (!await client.isolated(slot.id)) throw new Error(`空位 ${slot.number} 的账号数据同步未关闭`);
  if (await client.isOpen(slot.id)) throw new Error(`空位 ${slot.number} 正在使用，请关闭后重试`);
  let opened = false, browser: Browser | undefined;
  try {
    const result = await client.open(slot.id, paths, { headless: bitBrowserHeadless() }); opened = true;
    browser = await connectBitBrowserCDP(result.ws);
    const context = browser.contexts()[0];
    if (!context) throw new Error('缺少浏览器上下文');
    for (const [id, path] of [[COMMENTCRATE_EXTENSION_ID, 'popup/popup.html'], [EXPORTER24_EXTENSION_ID, 'index.html'], [XPORTER_EXTENSION_ID, 'popup/popup.html']]) {
      const page = await pageAction(() => context.newPage());
      try {
        await pageAction(() => page.goto(`chrome-extension://${id}/${path}`, { waitUntil: 'domcontentloaded', timeout: 30000 }), page);
        const loaded = await page.evaluate(() => (globalThis as any).chrome?.runtime?.id);
        if (loaded !== id) throw new Error(`扩展 ${id} 未加载`);
      } finally { await pageAction(() => page.close()).catch(() => {}); }
    }
  } finally {
    if (opened) await closeBitBrowserWindow(client, slot.id, browser);
  }
}

export async function closeBitBrowserWindow(client: BitBrowserClient, id: string, browser?: Browser) {
  let apiError: unknown;
  try { await client.close(id); } catch (error) { apiError = error; }
  // API 返回成功时，内核进程也可能仍在运行。对当前租约已连接的窗口请求正常退出。
  if (browser?.isConnected()) {
    try { await (await browser.newBrowserCDPSession()).send('Browser.close'); } catch { /* 再通过本地 API 核对退出 */ }
  }
  await browser?.close().catch(() => {});
  if (!await client.waitForClosed(id)) throw new Error('比特浏览器窗口仍在运行，请在比特浏览器中检查', { cause: apiError });
}

/** 启动按需补一个空位；手工准备命令可一次补齐工作池。 */
export async function prepareBitPool(root: string, options: {
  apiUrl?: string;
  all?: boolean;
  unavailable?: ReadonlySet<string>;
  client?: BitBrowserClient;
  verify?: (client: BitBrowserClient, slot: BitPoolSlot) => Promise<void>;
} = {}) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  return withExporterLock(async () => {
    const pool = await loadBitPool(root, options.apiUrl);
    const client = options.client ?? new BitBrowserClient(pool.origin);
    await client.health();
    let paths: Promise<string[]> | undefined;
    const verify = options.verify ?? (async (api, slot) => verifySlot(api, slot, await (paths ??= poolExtensions(root))));
    const gaps: { number: number; old?: BitPoolSlot }[] = [];
    for (let number = 1; number <= BIT_POOL_SIZE; number++) {
      const slot = pool.slots.find(item => item.number === number);
      if (!slot) { gaps.push({ number }); continue; }
      if (options.unavailable?.has(slot.id)) continue;
      if (!await client.windowExists(slot.id)) {
        if (await client.isOpen(slot.id)) throw new Error(`空位 ${number} 仍显示为打开，请确认窗口已关闭后重试`);
        gaps.push({ number, old: slot });
        continue;
      }
      if (!slot.verified) {
        if (!options.all && await client.isOpen(slot.id)) continue;
        await verify(client, slot);
        slot.verified = true;
        await saveBitPool(root, pool);
      }
      if (!options.all) return pool;
    }
    const toFill = options.all ? gaps : gaps.slice(0, 1);
    if (!toFill.length) return pool;
    const remote = await client.listPoolWindows();
    for (const { number, old } of toFill) {
      const name = `x-bot-pool-${number}`;
      const matches = remote.filter(window => window.name === name);
      if (matches.length > 1) throw new Error(`比特浏览器有多个同名的工作池窗口 ${name}，请核对后重试`);
      const id = matches[0]?.id ?? await client.createIsolatedWindow(name);
      if (pool.slots.some(slot => slot.id === id)) throw new Error('比特浏览器返回了重复的工作池窗口 ID');
      const slot: BitPoolSlot = { number, id, name };
      if (old) pool.slots[pool.slots.indexOf(old)] = slot;
      else pool.slots.push(slot);
      // 先记录创建结果。加载插件失败时，下次继续验证同一个窗口。
      await saveBitPool(root, pool);
      console.log(`已通过比特浏览器 API ${matches.length ? '恢复' : old ? '补建' : '创建'}空位 ${number}。`);
      await verify(client, slot);
      slot.verified = true;
      await saveBitPool(root, pool);
    }
    return pool;
  }, { lockPath: resolve(root, 'bitbrowser-pool.lock') });
}
