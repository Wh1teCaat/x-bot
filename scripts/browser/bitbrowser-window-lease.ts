import { DatabaseSync } from 'node:sqlite';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireExporterLock } from './exporter-lock.ts';
import { BitBrowserClient, BitBrowserWindowMissingError } from './bitbrowser-client.ts';
import { BIT_POOL_SIZE, loadBitPool, prepareBitPool } from './bitbrowser-pool-state.ts';

/** 跨进程租用窗口，按历史窗口优先，窗口关闭后才能释放。 */
export async function acquireBitWindow(account: string, preferred: string, apiUrl: string, options: {
  root?: string;
  cancelled?: () => boolean;
  onWait?: () => void;
  pollMs?: number;
  isOpen?: (id: string) => Promise<boolean>;
  isIsolated?: (id: string) => Promise<boolean>;
  prepare?: typeof prepareBitPool;
} = {}) {
  const root = options.root ?? resolve('.data');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(resolve(root, 'bitbrowser-window-leases.sqlite'));
  db.exec('PRAGMA busy_timeout=10000; CREATE TABLE IF NOT EXISTS leases (window_id TEXT PRIMARY KEY, pid INTEGER NOT NULL, owner TEXT NOT NULL, account TEXT NOT NULL)');
  const client = new BitBrowserClient(apiUrl), owner = randomUUID();
  let announced = false, triedProvision = false;
  try {
    for (;;) {
      if (options.cancelled?.()) throw new Error('等待比特窗口时已取消');
      let excludedFromProvision: Set<string> | undefined;
      const unlock = await acquireExporterLock({ lockPath: resolve(root, 'bitbrowser-window-leases.lock') });
      try {
        const registry = await loadBitPool(root, apiUrl);
        const ids = registry.slots.filter(slot => slot.verified === true).sort((a, b) => a.number - b.number).map(slot => slot.id);
        ids.sort((a: string, b: string) => Number(b === preferred) - Number(a === preferred));
        const rows = db.prepare('SELECT window_id,pid FROM leases').all() as { window_id: string; pid: number }[];
        for (const row of rows) try { process.kill(row.pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') db.prepare('DELETE FROM leases WHERE window_id=? AND pid=?').run(row.window_id, row.pid); }
        const used = new Set((db.prepare('SELECT window_id FROM leases').all() as { window_id: string }[]).map(row => row.window_id));
        const unavailable = new Set<string>();
        let busy = false, missing = 0;
        for (const id of ids) {
          if (used.has(id) || await (options.isOpen ? options.isOpen(id) : client.isOpen(id))) {
            unavailable.add(id); busy = true; continue;
          }
          try {
            if (!await (options.isIsolated ? options.isIsolated(id) : client.isolated(id))) { unavailable.add(id); continue; }
          } catch (error) {
            if (!(error instanceof BitBrowserWindowMissingError)) throw error;
            missing++;
            continue;
          }
          db.prepare('INSERT INTO leases VALUES (?,?,?,?)').run(id, process.pid, owner, account);
          let released = false;
          return { windowId: id, async release() { if (released) return; released = true; try { db.prepare('DELETE FROM leases WHERE window_id=? AND owner=?').run(id, owner); } finally { db.close(); } } };
        }
        const canProvision = missing > 0 || ids.length < BIT_POOL_SIZE;
        if (canProvision && !triedProvision) excludedFromProvision = unavailable;
        else if (!busy) {
          if (ids.length && missing === ids.length) throw new BitBrowserWindowMissingError();
          throw new Error('工作池没有可用的隔离窗口，请检查比特浏览器的窗口及同步设置');
        }
      } finally { await unlock(); }
      if (excludedFromProvision) {
        if (options.cancelled?.()) throw new Error('等待比特窗口时已取消');
        await (options.prepare ?? prepareBitPool)(root, { apiUrl, unavailable: excludedFromProvision });
        triedProvision = true;
        continue;
      }
      if (!announced) { announced = true; options.onWait?.(); }
      await new Promise(ok => setTimeout(ok, options.pollMs ?? 2000));
      triedProvision = false;
    }
  } catch (error) { db.close(); throw error; }
}
