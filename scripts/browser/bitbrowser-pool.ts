import '../../src/runtime-config.ts';
import { resolve } from 'node:path';
import { BitBrowserClient } from './bitbrowser-client.ts';
import { withExporterLock } from './exporter-lock.ts';
import { BIT_POOL_SIZE, loadBitPool, poolExtensions, prepareBitPool } from './bitbrowser-pool-state.ts';

const [command = 'prepare', arg] = process.argv.slice(2);
const root = resolve('.data');
try {
  if (command === 'prepare') {
    await prepareBitPool(root, { all: true });
    console.log(`${BIT_POOL_SIZE} 个独立窗口已准备。请使用本脚本打开，以加载对应插件。`);
  } else if (command === 'open' || command === 'close') {
    await withExporterLock(async () => {
      const pool = await loadBitPool(root);
      const number = Number(arg), slot = pool.slots.find(item => item.number === number);
      if (!slot) throw new Error('无效或未创建的空位');
      const client = new BitBrowserClient(pool.origin);
      await client.health();
      if (command === 'close') {
        await client.close(slot.id);
        if (!await client.waitForClosed(slot.id)) throw new Error(`空位 ${number} 仍在运行，请在比特浏览器中检查`);
        console.log(`空位 ${number} 已关闭。`);
      } else {
        if (!await client.isolated(slot.id)) throw new Error('该窗口的数据同步未关闭');
        if (await client.isOpen(slot.id)) throw new Error('该窗口已经打开');
        await client.open(slot.id, await poolExtensions(root));
        console.log(`空位 ${number} 已打开并加载插件。`);
      }
    }, { lockPath: resolve(root, 'bitbrowser-pool.lock') });
  } else throw new Error('用法：npm run bitbrowser:pool -- prepare|open <1-6>|close <1-6>');
} catch (error) { console.error(`比特浏览器工作池操作失败：${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; }
