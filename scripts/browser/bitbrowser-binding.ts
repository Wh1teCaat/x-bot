import { readFile, mkdir, rename, writeFile, cp } from 'node:fs/promises';
import { existsSync, lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { BitBrowserClient, localBitBrowserOrigin } from './bitbrowser-client.ts';
import { acquireExporterLock } from './exporter-lock.ts';
import { DatabaseSync } from 'node:sqlite';
import { findCookieFile } from './cookies.ts';
import { EXPORTER24_EXTENSION_ID } from './exporter24.ts';
import { spawn } from 'node:child_process';
import { requireActiveAccount } from '../account/account-status.ts';
import { loadBitPool, prepareBitPool } from './bitbrowser-pool-state.ts';

export type BitBinding = { windowId: string; apiUrl: string; needsAuthorization?: boolean; migrationPending?: boolean };
function pathPresent(path: string) { try { lstatSync(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; } }
/** 读取固定绑定；每个比特窗口只属于一个账号。 */
export async function getBitBinding(account: string, root = resolve('.data')): Promise<BitBinding | null> {
  let data: any;
  try { data = JSON.parse(await readFile(resolve(root, 'bitbrowser-bindings.json'), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw new Error('比特浏览器账号绑定配置无法读取'); }
  if (data?.version !== 1 || !data.accounts || typeof data.accounts !== 'object' || Array.isArray(data.accounts)) throw new Error('比特浏览器账号绑定配置无效');
  const entry = data.accounts[account];
  if (!entry) return null;
  if (!/^\d{1,19}$/.test(account) || typeof entry.windowId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(entry.windowId) || typeof entry.apiUrl !== 'string') throw new Error('比特浏览器账号绑定无效');
  return { windowId: entry.windowId, apiUrl: localBitBrowserOrigin(entry.apiUrl), ...(entry.needsAuthorization === true ? { needsAuthorization: true } : {}), ...(entry.migrationPending === true ? { migrationPending: true } : {}) };
}

/** 首次使用时原子预留独立窗口；已有账号和窗口永不自动换绑。 */
export async function ensureBitBinding(account: string, root = resolve('.data'), cookiePath?: string): Promise<BitBinding> {
  if (!/^\d{1,19}$/.test(account)) throw new Error('账号 ID 无效');
  const existing = await getBitBinding(account, root);
  if (existing && !existing.migrationPending) return existing;
  if (!await findCookieFile(account, cookiePath)) throw new Error('账号尚未导入 X Cookie，请先导入后启动比特浏览器');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const unlock = await acquireExporterLock({ lockPath: resolve(root, 'bitbrowser-bindings.lock') });
  try {
    if (existsSync(resolve(root, 'accounts.sqlite'))) requireActiveAccount(account, root);
    const prior = await getBitBinding(account, root);
    if (prior?.migrationPending) return await migrateReserved(account, prior, root, cookiePath);
    if (prior) return prior;
    let registry = await loadBitPool(root);
    if (!registry.slots.some(slot => slot.verified === true)) registry = await prepareBitPool(root, { apiUrl: registry.origin });
    const apiUrl = registry.origin;
    let data: any;
    try { data = JSON.parse(await readFile(resolve(root, 'bitbrowser-bindings.json'), 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; data = { version: 1, accounts: {} }; }
    if (data.version !== 1 || !data.accounts || typeof data.accounts !== 'object' || Array.isArray(data.accounts)) throw new Error('比特浏览器账号绑定配置无效');
    const used = new Set(Object.values(data.accounts).map((entry: any) => entry?.windowId));
    const available = registry.slots.slice().sort((a, b) => a.number - b.number).filter(entry => entry.verified === true);
    const slot = available.find(entry => !used.has(entry.id)) || available[0];
    if (!slot) throw new Error('没有已验证的比特浏览器窗口，请检查工作池');
    // 在允许首选窗口重复前，将旧绑定转换为窗口的最后使用者。
    const stateUnlock = await acquireExporterLock({ lockPath: resolve(root, 'bitbrowser-window-state.lock') });
    try {
      const statePath = resolve(root, 'bitbrowser-window-owners.json');
      let state: any;
      try { state = JSON.parse(await readFile(statePath, 'utf8')); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; state = { version: 1, windows: {} }; }
      if (state.version !== 1 || !state.windows || typeof state.windows !== 'object') throw new Error('比特窗口归属记录无效');
      for (const [id, old] of Object.entries(data.accounts) as [string, any][]) {
        if (!/^\d{1,19}$/.test(id) || !old?.windowId) throw new Error('比特浏览器账号绑定无效');
        if (registry.slots.some(slot => slot.id === old.windowId) && !state.windows[old.windowId]) state.windows[old.windowId] = { owner: id };
      }
      const tmp = `${statePath}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 }); await rename(tmp, statePath);
    } finally { await stateUnlock(); }
    // 历史存在时不能悄悄换到空白窗口；须先通过迁移工具校验并导入。
    const historyRoot = resolve(root, 'account-data', account, 'exporter-follow');
    const name = `chrome-extension_${EXPORTER24_EXTENSION_ID}_0.indexeddb`;
    const history = resolve(historyRoot, `${name}.leveldb`);
    if (!existsSync(history)) {
      const legacy = resolve(root, 'browser-profiles', `${account}-follow`);
      const oldDb = resolve(legacy, 'Default', 'IndexedDB');
      if (existsSync(resolve(oldDb, `${name}.leveldb`))) {
        if (['', '-follow'].some(suffix => pathPresent(resolve(root, 'browser-profiles', `${account}${suffix}.lock`))) || pathPresent(resolve(legacy, 'SingletonLock'))) throw new Error('旧版账号浏览器可能正在使用，请关闭后再迁移粉丝历史');
        await mkdir(historyRoot, { recursive: true, mode: 0o700 });
        for (const ext of ['leveldb', 'blob']) {
          const source = resolve(oldDb, `${name}.${ext}`);
          if (existsSync(source)) await cp(source, resolve(historyRoot, `${name}.${ext}`), { recursive: true });
        }
      }
    }
    const entry: BitBinding = { windowId: slot.id, apiUrl, needsAuthorization: true, ...(existsSync(history) ? { migrationPending: true } : {}) };
    data.accounts[account] = entry;
    const path = resolve(root, 'bitbrowser-bindings.json'), tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    await rename(tmp, path);
    console.log(`账号 ${account} 已绑定比特浏览器空位 ${slot.number}。`);
    return entry.migrationPending ? await migrateReserved(account, entry, root, cookiePath) : entry;
  } finally { await unlock(); }
}

async function migrateReserved(account: string, binding: BitBinding, root: string, cookiePath?: string): Promise<BitBinding> {
  if (root !== resolve('.data')) throw new Error('该数据目录不能自动迁移历史');
  if (['', '-follow'].some(suffix => pathPresent(resolve(root, 'browser-profiles', `${account}${suffix}.lock`)))) throw new Error('账号浏览器可能正在使用，请先停止账号并检查锁文件');
  console.log('检测到旧版 exporter 历史，正在提取账号独立快照。');
  const child = spawn(process.execPath, ['scripts/browser/bitbrowser-snapshot-import.ts', account], { cwd: process.cwd(), env: { ...process.env, ...(cookiePath ? { X_COOKIE_FILE: resolve(cookiePath) } : {}) }, stdio: 'inherit' });
  const result = await new Promise<number>(done => { child.once('error', () => done(1)); child.once('exit', code => done(code ?? 1)); });
  if (result) throw new Error('旧历史迁移未完成，窗口已保留给该账号，请检查日志后重试；原历史和断点未改动');
  const path = resolve(root, 'bitbrowser-bindings.json');
  const data = JSON.parse(await readFile(path, 'utf8'));
  if (data.accounts?.[account]?.windowId !== binding.windowId) throw new Error('比特窗口绑定已改变');
  delete data.accounts[account].migrationPending;
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 }); await rename(tmp, path);
  return { windowId: binding.windowId, apiUrl: binding.apiUrl, needsAuthorization: true };
}

export async function markBitAuthorized(account: string, binding: BitBinding, root = resolve('.data')) {
  const unlock = await acquireExporterLock({ lockPath: resolve(root, 'bitbrowser-bindings.lock') });
  try {
    const path = resolve(root, 'bitbrowser-bindings.json');
    const data = JSON.parse(await readFile(path, 'utf8'));
    const entry = data.accounts?.[account];
    if (!entry || entry.windowId !== binding.windowId || localBitBrowserOrigin(entry.apiUrl) !== binding.apiUrl) throw new Error('比特窗口绑定已改变');
    delete entry.needsAuthorization;
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    await rename(tmp, path);
  } finally { await unlock(); }
}

/** 记录最近成功使用的窗口；租约而非首选记录负责互斥。 */
export async function setBitPreferredWindow(account: string, original: BitBinding, windowId: string, authorized: boolean, root = resolve('.data')) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(windowId)) throw new Error('比特窗口 ID 无效');
  const unlock = await acquireExporterLock({ lockPath: resolve(root, 'bitbrowser-bindings.lock') });
  try {
    const path = resolve(root, 'bitbrowser-bindings.json'), data = JSON.parse(await readFile(path, 'utf8'));
    const entry = data.accounts?.[account];
    if (!entry || entry.windowId !== original.windowId || localBitBrowserOrigin(entry.apiUrl) !== original.apiUrl) throw new Error('比特窗口首选记录已改变');
    entry.windowId = windowId;
    if (authorized) delete entry.needsAuthorization; else entry.needsAuthorization = true;
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 }); await rename(tmp, path);
  } finally { await unlock(); }
}

type WindowRegistry = { version: number; origin: string; slots: { id: string }[] };
type WindowOwners = { version: number; windows: Record<string, { owner: string | null }> };
type Bindings = { version: number; accounts: Record<string, BitBinding> };

async function readBitState<T>(root: string, filename: string, fallback: T): Promise<T> {
  try { return JSON.parse(await readFile(resolve(root, filename), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback; throw error; }
}

async function windowRecords(account: string, root: string) {
  const pool = await readBitState<WindowRegistry | null>(root, 'bitbrowser-pool.json', null);
  const owners = await readBitState<WindowOwners>(root, 'bitbrowser-window-owners.json', { version: 1, windows: {} });
  const bindings = await readBitState<Bindings>(root, 'bitbrowser-bindings.json', { version: 1, accounts: {} });
  if (owners.version !== 1 || !owners.windows || Array.isArray(owners.windows) || bindings.version !== 1 || !bindings.accounts || Array.isArray(bindings.accounts) || (pool && (pool.version !== 1 || !Array.isArray(pool.slots)))) throw new Error('比特浏览器窗口记录无效');
  const binding = bindings.accounts[account];
  const ids = new Set(Object.keys(owners.windows).filter(id => owners.windows[id]?.owner === account));
  if (binding && (!pool || pool.slots.some(slot => slot.id === binding.windowId)) && !owners.windows[binding.windowId]?.owner &&
    !Object.entries(bindings.accounts).some(([id, other]) => id !== account && other.windowId === binding.windowId)) {
    ids.add(binding.windowId);
  }
  const apiUrl = pool?.origin ?? binding?.apiUrl;
  if (binding && apiUrl && localBitBrowserOrigin(binding.apiUrl) !== localBitBrowserOrigin(apiUrl)) throw new Error('比特浏览器窗口地址与工作池不一致');
  if (ids.size && (!apiUrl || [...ids].some(id => !/^[A-Za-z0-9_-]{1,128}$/.test(id)))) throw new Error('比特浏览器窗口记录无效');
  return { pool, owners, bindings, binding, ids: [...ids], apiUrl };
}

export async function bitBrowserStatus(account: string, root: string) {
  const { binding, ids, apiUrl } = await windowRecords(account, root);
  const browserReady = Boolean(binding && ids.includes(binding.windowId) && !binding.needsAuthorization && !binding.migrationPending);
  if (!ids.length) return { windowStatus: binding ? 'unassigned' : 'unbound', browserReady };
  const client = new BitBrowserClient(apiUrl!);
  const windows = await Promise.all(ids.map(id => client.isOpen(id))).catch(() => null);
  return { windowStatus: windows ? (windows.some(Boolean) ? 'open' : 'closed') : 'unavailable', browserReady };
}

export class BitWindowInUseError extends Error {}

/** 在持有工作池和租约锁时关闭及删除窗口，防止窗口被其他任务领取。 */
export async function deleteBitAccountWindows(account: string, root: string): Promise<number> {
  const releases: (() => Promise<void>)[] = [];
  try {
    for (const name of ['bindings', 'pool', 'window-leases', 'window-state']) {
      releases.push(await acquireExporterLock({ lockPath: resolve(root, `bitbrowser-${name}.lock`), timeoutMs: 5000 }));
    }
    const { pool, owners, bindings, ids, apiUrl } = await windowRecords(account, root);
    let deletedWindows = 0;
    const path = resolve(root, 'bitbrowser-window-leases.sqlite');
    if (existsSync(path)) {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const leases = db.prepare('SELECT window_id, pid, account FROM leases').all() as { window_id: string; pid: number; account: string }[];
        for (const lease of leases) {
          if (lease.account !== account && !ids.includes(lease.window_id)) continue;
          try { process.kill(lease.pid, 0); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue; throw error; }
          throw new BitWindowInUseError('窗口正由浏览器任务使用，请在任务退出后重试');
        }
      } finally { db.close(); }
    }
    const save = async (filename: string, data: unknown) => {
      const path = resolve(root, filename), tmp = `${path}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      await rename(tmp, path);
    };
    if (ids.length) {
      const client = new BitBrowserClient(apiUrl!);
      for (const id of ids) {
        if (await client.isOpen(id)) {
          await client.close(id);
          if (!await client.waitForClosed(id)) throw new BitWindowInUseError('比特浏览器窗口尚未退出，请重试');
        }
      }
      // 先从工作池撤下窗口。删除失败时，账号与归属记录仍可用于重试。
      if (pool) {
        for (const id of ids) if (!owners.windows[id]?.owner) owners.windows[id] = { owner: account };
        await save('bitbrowser-window-owners.json', owners);
        pool.slots = pool.slots.filter(slot => !ids.includes(slot.id));
        await save('bitbrowser-pool.json', pool);
      }
      for (const id of ids) if (await client.deleteWindow(id)) deletedWindows++;
      for (const id of ids) delete owners.windows[id];
      await save('bitbrowser-window-owners.json', owners);
    }
    if (bindings.accounts[account]) {
      delete bindings.accounts[account];
      await save('bitbrowser-bindings.json', bindings);
    }
    return deletedWindows;
  } finally {
    for (const release of releases.reverse()) await release();
  }
}
